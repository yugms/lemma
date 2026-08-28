import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/** Every call the fake SDK received, in order, so we can assert on the walk. */
const seen: string[] = [];
/** model -> what that model should do when called. */
const behaviour = new Map<string, () => unknown>();

const create = vi.fn(async ({ model }: { model: string }) => {
  seen.push(model);
  const act = behaviour.get(model);
  if (!act) throw new Error(`no behaviour registered for ${model}`);
  return act();
});

vi.mock("groq-sdk", () => ({
  default: class {
    chat = { completions: { create } };
  },
}));
vi.mock("@/lib/env", () => ({ groqApiKey: () => "test-key" }));

const { callStructured, clearModelBlocks } = await import("@/lib/ai/provider");

const schema = z.object({ ok: z.boolean() });
const ask = (models: string[]) =>
  callStructured({ models, system: "s", prompt: "p", schema, budgetMs: 5_000 });

const ok = () => ({
  choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: "stop" }],
});

/**
 * An error in the shape the SDK throws: a status, and real `Headers` — the
 * retry hint is read off those now rather than scraped out of the prose, so a
 * fixture that omits them is not exercising the same code.
 */
const apiError = (status: number, message: string, headers: Record<string, string> = {}) =>
  Object.assign(new Error(message), { status, headers: new Headers(headers) });

/** The 404 a model retired out from under the chain returns. */
const retired = (model: string) =>
  apiError(404, `The model \`${model}\` has been decommissioned and is no longer supported.`);

/** The 429 the free tier returns once a model's daily allowance is spent. */
const dailyQuota = () =>
  apiError(
    429,
    "Rate limit reached for model `x` in organization `org_1` service tier `on_demand` " +
      "on tokens per day (TPD): Limit 100000, Used 100000. Please try again in 39.4s.",
    { "retry-after": "39" }
  );

const overloaded = () => apiError(503, "Service Unavailable: the model is over capacity.");

beforeEach(() => {
  seen.length = 0;
  behaviour.clear();
  create.mockClear();
  clearModelBlocks();
});

describe("model chain walk", () => {
  // The production failure: a retired model sat at the tail of both chains and
  // answered 404. A non-retryable error abandoned the whole chain, so the
  // models behind it were never reached and — worse — the capacity throw never
  // fired, leaving callers a null they read as "the model wrote rubbish".
  it("keeps going when a model has been retired", async () => {
    behaviour.set("dead", () => {
      throw retired("dead");
    });
    behaviour.set("alive", ok);

    await expect(ask(["dead", "alive"])).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["dead", "alive"]);
  });

  it("spends no retries on a model that is out of its daily quota", async () => {
    behaviour.set("spent", () => {
      throw dailyQuota();
    });
    behaviour.set("fresh", ok);

    await expect(ask(["spent", "fresh"])).resolves.toEqual({ ok: true });
    // One attempt, not three: waiting cannot return a daily allowance. This
    // tier meters tokens per day as well as requests, and both spellings have
    // to land here rather than in the retry loop.
    expect(seen).toEqual(["spent", "fresh"]);
  });

  it("still retries a model that is merely busy", async () => {
    let calls = 0;
    behaviour.set("busy", () => {
      calls += 1;
      if (calls === 1) throw overloaded();
      return ok();
    });

    await expect(ask(["busy"])).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("remembers an exhausted model instead of rediscovering it every call", async () => {
    behaviour.set("spent", () => {
      throw dailyQuota();
    });
    behaviour.set("fresh", ok);

    await ask(["spent", "fresh"]);
    await ask(["spent", "fresh"]);

    // The second call skips the spent model entirely — this is most of the
    // minute a failing build used to spend re-proving the same 429.
    expect(seen).toEqual(["spent", "fresh", "fresh"]);
  });

  // Structured-output support varies by model here in a way it did not on the
  // previous provider, so "this model won't take that schema" has to walk on
  // where "this payload is malformed" still stops. Both are 400s.
  it("moves to the next model when one refuses the request shape", async () => {
    behaviour.set("plain", () => {
      throw apiError(400, "response_format `json_schema` is not supported by model `plain`.");
    });
    behaviour.set("capable", ok);

    await expect(ask(["plain", "capable"])).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["plain", "capable"]);
  });

  it("does not retire a model over one schema it would not take", async () => {
    behaviour.set("plain", () => {
      throw apiError(400, "reasoning_effort is not supported by model `plain`.");
    });
    behaviour.set("capable", ok);
    await ask(["plain", "capable"]);

    // A later call carries a different schema, so the refusal says nothing
    // about it. Blocking here would retire a working model over one payload.
    behaviour.set("plain", ok);
    seen.length = 0;
    await expect(ask(["plain", "capable"])).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["plain"]);
  });
});

describe("what reaches the caller", () => {
  it("throws when every model is out of capacity, so the outage is nameable", async () => {
    behaviour.set("a", () => {
      throw dailyQuota();
    });
    behaviour.set("b", () => {
      throw retired("b");
    });

    await expect(ask(["a", "b"])).rejects.toThrow(/rate-limited|overloaded|too slow/);
  });

  it("throws rather than returning null when every model is already blocked", async () => {
    behaviour.set("a", () => {
      throw dailyQuota();
    });
    await expect(ask(["a"])).rejects.toThrow();

    seen.length = 0;
    await expect(ask(["a"])).rejects.toThrow(/out of quota/);
    expect(seen).toEqual([]);
  });

  it("returns null on a bad request without trying the rest of the chain", async () => {
    // Another model would fail an invalid payload identically, so walking on
    // just spends the budget to arrive at the same answer.
    behaviour.set("first", () => {
      throw apiError(400, "Invalid JSON payload received.");
    });
    behaviour.set("second", ok);

    await expect(ask(["first", "second"])).resolves.toBeNull();
    expect(seen).toEqual(["first"]);
  });

  it("returns null when a model answers with unusable text", async () => {
    behaviour.set("sloppy", () => ({
      choices: [{ message: { content: "not json at all" }, finish_reason: "stop" }],
    }));

    await expect(ask(["sloppy"])).resolves.toBeNull();
  });

  it("returns null when a batch is cut off at the output cap", async () => {
    // The failure that otherwise looks like a sulky model: truncated JSON is
    // indistinguishable from garbage without `finish_reason`.
    behaviour.set("truncated", () => ({
      choices: [{ message: { content: "" }, finish_reason: "length" }],
    }));

    await expect(ask(["truncated"])).resolves.toBeNull();
  });
});
