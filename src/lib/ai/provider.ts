import Groq from "groq-sdk";
import { z, type ZodType } from "zod";
import { groqApiKey } from "@/lib/env";

/**
 * Model provider.
 *
 * GroqCloud's free tier is the default so lemma costs $0 to run. Everything
 * below is env-overridable, so moving to the paid Developer tier — or a
 * different provider that speaks the same "system prompt + JSON schema in, JSON
 * out" shape — is a config change plus a new `callStructured` body, not a
 * rewrite.
 */

/**
 * Both numbers below fail badly rather than loudly when mistyped: `Number("六")`
 * is NaN, and NaN silently disables the concurrency pool in one case and makes
 * `Math.ceil(wanted / NaN)` produce *zero* authoring calls in the other — an
 * empty set with nothing in the logs to explain it. Fall back to the default.
 */
function positiveInt(env: string | undefined, fallback: number): number {
  const parsed = Number(env);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const modelList = (env: string | undefined, fallback: string[]) =>
  env
    ? env
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
    : fallback;

/**
 * Preference-ordered model chains. Capacity fluctuates on a shared free tier —
 * a busy model answers 503 in bursts — so each role falls through to a sibling
 * rather than failing a student's request outright.
 */

/**
 * Authors problems and repairs them. Needs the most reasoning.
 *
 * The strong model leads and the small one catches what falls through. Both are
 * text-only, which is the whole reason `VISION_MODELS` below exists.
 */
export const GENERATOR_MODELS = modelList(process.env.GROQ_GENERATOR_MODELS, [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
]);
/** Independent solver, answer-equivalence, misconception feedback. Cheap and fast. */
export const CHECKER_MODELS = modelList(process.env.GROQ_CHECKER_MODELS, [
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
]);
/**
 * Reads pictures: a photographed worksheet, an uploaded page of revision notes.
 *
 * Its own chain, and that is the substantive difference from the provider this
 * replaced. Gemini's chains were multimodal end to end, so the two image
 * callers could just name the chain that suited their reasoning needs. Here the
 * models that reason best over maths take no images at all, so asking the
 * generator chain to read a photo does not degrade — it 400s.
 */
export const VISION_MODELS = modelList(process.env.GROQ_VISION_MODELS, ["qwen/qwen3.6-27b"]);

/**
 * Models that accept `strict: true` structured output, and models that take a
 * graded `reasoning_effort`.
 *
 * Two lists rather than one because they are not the same set and neither is
 * inferable from the other. Sending either to a model that does not take it is
 * a 400 — `qwen3.6-27b` accepts only `none`/`default` for effort, where the
 * gpt-oss pair take low/medium/high — so both are matched by prefix and both
 * are overridable, since this is exactly the kind of fact that changes under a
 * deployment without the code moving.
 */
const STRICT_MODELS = modelList(process.env.GROQ_STRICT_MODELS, ["openai/gpt-oss-"]);
const GRADED_EFFORT_MODELS = modelList(process.env.GROQ_EFFORT_MODELS, [
  "openai/gpt-oss-",
  "qwen/qwen3.8-",
]);

const matchesPrefix = (model: string, prefixes: string[]) =>
  prefixes.some((p) => model.startsWith(p));

/**
 * Concurrent model calls allowed inside one set build.
 *
 * The whole build's budget rather than one phase's, because authoring and
 * verification overlap and both fan out — see `createCallPool`. Four rather
 * than the six this ran at on the previous provider: the free tier here meters
 * tokens per minute as well as requests, and a burst of authoring calls is the
 * shape most likely to trip it.
 */
export const AI_CONCURRENCY = positiveInt(process.env.GROQ_CONCURRENCY, 4);

/**
 * Problems solved by one verification call — the other half of the request
 * budget, and the half that used to scale with the set no matter what.
 *
 * Small on purpose, and not for the same reason `PROBLEMS_PER_CALL` is large.
 * The independent solve is the quality gate the whole pipeline rests on: a long
 * shared context is where a solver starts pattern-matching across problems
 * rather than solving each one, and one unusable response should cost a few
 * re-solves rather than a set's whole verification.
 */
export const SOLVES_PER_CALL = positiveInt(process.env.GROQ_SOLVES_PER_CALL, 5);

/**
 * Problems asked for in one authoring call — the other half of the same
 * throughput dial, which is why it lives here rather than next to its caller.
 *
 * Smaller looks like it should be faster, since the calls now run side by side
 * and a model writes a batch one token at a time. Measured, it is not: a call
 * spends thousands of reasoning tokens planning the batch almost regardless of
 * how many problems it holds, so halving the batch roughly doubles that
 * overhead. That argument was first made against a per-request free tier and it
 * survives the move to a per-token one intact — the fixed cost being amortised
 * is the reasoning, and it is charged either way.
 */
export const PROBLEMS_PER_CALL = positiveInt(process.env.GROQ_PROBLEMS_PER_CALL, 6);

/** Attempts per model before falling through to the next one in the chain. */
const ATTEMPTS_PER_MODEL = 3;

/**
 * Wall-clock budget for one logical call, spanning every retry and every model
 * in the chain. Without this a single hung request stalls the whole set build
 * until the serverless function's own limit kills it — delivering nothing. A
 * timeout is treated like a capacity error, so it falls through to the next
 * model rather than failing outright.
 */
const DEFAULT_BUDGET_MS = 60_000;
/**
 * Floor on what one attempt may use. The cap itself is derived from the caller's
 * budget, because a flat ceiling is wrong in the one place it matters: the
 * generator asks for 150s to write a batch, and clamping each attempt to 60s
 * aborted batches that were still being written. An abort is classified
 * retryable, so the call then spent the rest of its budget on retries that were
 * always going to be cut off at exactly the same point — 150s to produce
 * nothing. Half the budget still leaves room for a fallback model to try.
 */
const MIN_ATTEMPT_MS = 60_000;

const attemptCap = (budgetMs: number) => Math.max(MIN_ATTEMPT_MS, Math.floor(budgetMs / 2));

/**
 * One line per model call.
 *
 * Nothing recorded how long a call took, which model answered, or whether a
 * fallback fired, so a slow build and a stalled one looked identical from the
 * outside. This is the only function that talks to the SDK, so it is the only
 * place that has to be instrumented to see all of it.
 *
 * The prefix separates on a slash rather than a colon for a reason that has
 * nothing to do with logging. A bracketed name-colon-value pair is exactly
 * Tailwind's arbitrary-property syntax, and its class scanner reads every file
 * in the project — source, comments, this one. It found the old prefix here and
 * emitted it as a real (invalid) declaration into the stylesheet every visitor
 * downloads. `@source not` is the documented way to exclude a path and had no
 * effect under Turbopack, so the fix is to stop writing something that looks
 * like a utility. Do not spell the old form out anywhere in this repo, comment
 * or not, or it comes straight back.
 */
function trace(fields: Record<string, string | number | undefined>): void {
  const line = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.info(`[lemma/ai] ${line}`);
}

/**
 * Serializes work onto a fixed number of slots.
 *
 * Authoring and verification are no longer separate phases with separate
 * limits — they overlap and both fan out — so they have to draw from one pool.
 * With a limit each they would burst to the sum of the two and spend the
 * difference in 429 backoff, which costs more wall clock than the concurrency
 * bought.
 */
export type CallPool = <T>(fn: () => Promise<T>) => Promise<T>;

export function createCallPool(limit: number): CallPool {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    // Re-check on wake rather than trusting the handoff: releasing a slot and
    // resuming the waiter are two turns of the event loop, and another caller
    // can arrive in between.
    while (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

let client: Groq | null = null;

function getClient(): Groq {
  if (!client) {
    // `maxRetries: 0` because the retry and fallback walk below is the one that
    // knows the budget. The SDK's own retries are invisible to it, so leaving
    // them on multiplies every attempt by three against a deadline that never
    // hears about it.
    client = new Groq({ apiKey: groqApiKey(), maxRetries: 0 });
  }
  return client;
}

/**
 * Structured output only supports `$ref` in some positions and the failure is
 * an opaque 400 at request time, so inline every definition. Cached per zod
 * schema — the JSON Schema conversion is pure and these are module-level
 * constants.
 */
const schemaCache = new WeakMap<ZodType, unknown>();

export function jsonSchemaFor(schema: ZodType): unknown {
  const cached = schemaCache.get(schema);
  if (cached) return cached;
  const json = z.toJSONSchema(schema, {
    target: "draft-07",
    reused: "inline",
    io: "output",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete json.$schema;
  schemaCache.set(schema, json);
  return json;
}

/**
 * Keywords constrained decoding will not accept, dropped rather than fought.
 *
 * Losing them costs nothing, because nothing here ever relied on a model
 * honouring them. `MaterialDigestSchema` deliberately carries no `.max()` at
 * all and `normalizeDigest` truncates afterwards; `CoachReadSchema` bounds its
 * arrays and treats a violation as a discard. The rule that produced both — fix
 * server-side what the server can fix, rather than asking and then validating —
 * is what makes stripping these safe.
 */
const UNSUPPORTED_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "format",
] as const;

const strictCache = new WeakMap<ZodType, unknown>();

/**
 * The same JSON Schema, in the dialect `strict: true` accepts.
 *
 * Strict mode constrains the decoder token by token, so the model *cannot* emit
 * something the schema rejects. That is worth having here more than in most
 * apps: a schema mismatch is a discarded problem, and a discarded problem is a
 * shorter set. The price is two demands — every object must set
 * `additionalProperties: false` and list every property in `required`.
 *
 * Both are free in this codebase because `schemas.ts` contains no `.optional()`
 * at all: every soft field is already `.nullable()` or `.nullish()`, so
 * requiring it asks the model for a key it can answer with `null`, which is
 * exactly what the zod schema on the other side already accepts. Adding a bare
 * `.optional()` to a model-facing schema is what would break this, and it would
 * break it as a 400 rather than as bad data.
 */
export function strictJsonSchema(schema: ZodType): unknown {
  const cached = strictCache.get(schema);
  if (cached) return cached;
  const strict = tightenNode(jsonSchemaFor(schema));
  strictCache.set(schema, strict);
  return strict;
}

function tightenNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(tightenNode);
  if (typeof node !== "object" || node === null) return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if ((UNSUPPORTED_KEYWORDS as readonly string[]).includes(key)) continue;
    out[key] = tightenNode(value);
  }

  const properties = out.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    out.additionalProperties = false;
    out.required = Object.keys(properties as Record<string, unknown>);
  }
  return out;
}

/**
 * `reasoning_effort`, for the models that grade it.
 *
 * Model-dependent for the same reason the thinking config it replaced was: the
 * value is not universal and an unrecognised one is rejected outright rather
 * than ignored. `qwen3.6-27b` takes `none` or `default` only, so the vision
 * calls send nothing and take the model's own default.
 */
function reasoningEffortFor(model: string, level: "low" | "medium") {
  return matchesPrefix(model, GRADED_EFFORT_MODELS) ? level : undefined;
}

/**
 * How long to wait before trying again, as the server asked.
 *
 * Read from the header first and the prose second — both are sent, and a fixed
 * backoff either sleeps through a wait that was over in two seconds or hammers
 * a limit that wanted forty.
 */
function retryAfterMs(err: unknown): number | null {
  const headers = (err as { headers?: { get?: (name: string) => string | null } })?.headers;
  const ms = Number(headers?.get?.("retry-after-ms"));
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  const seconds = Number(headers?.get?.("retry-after"));
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const message = String((err as { message?: string })?.message ?? "");
  const m = message.match(/try again in ([\d.]+)\s*s/i);
  if (!m) return null;
  const parsed = Number(m[1]);
  return Number.isFinite(parsed) ? Math.round(parsed * 1000) : null;
}

/**
 * How a call failed, in the three ways that call for different responses.
 *
 * This used to be a boolean, and the case it collapsed is the one that broke
 * production: a model retired out from under the chain answers 404, which is
 * not retryable, and "not retryable" meant *abandon the whole chain and return
 * null*. So when the models ahead of it were rate-limited and the fallback
 * behind them was dead, the capacity error never reached the throw that says
 * so — every caller saw an ordinary null, and a student was told no problem
 * passed verification when nothing had been written to verify.
 */
type Failure =
  /** Busy. Worth another attempt here, then the next model. */
  | { kind: "capacity"; retryAfterMs: number | null }
  /** This model can't serve it; says nothing about the next one. Skip it. */
  | { kind: "model"; blockForMs: number }
  /** The request is wrong. Every model fails it identically — stop. */
  | { kind: "request" };

/**
 * A daily cap won't clear inside this request, but a server's own retry hint
 * may disagree — it is floored rather than trusted. Long enough that one build
 * stops rediscovering the same exhausted model on all ~100 of its calls, short
 * enough that a sliding window handing capacity back is picked up in the same
 * session.
 */
const MIN_QUOTA_BLOCK_MS = 60_000;
/** A retired model is not coming back; this only bounds a misread 404. */
const MODEL_GONE_MS = 60 * 60_000;
/**
 * Skip this model for *this* call and remember nothing.
 *
 * The case is a model refusing the request shape rather than the request — a
 * schema it will not constrain against, an effort level it does not grade.
 * Another model in the chain may take it, so the walk should continue; but the
 * next call carries a different schema, so recording a lasting block would
 * retire a working model over one incompatible payload. Zero is a block that
 * has already expired, which is precisely the intent.
 */
const SCHEMA_UNSUPPORTED_MS = 0;

function classify(err: unknown): Failure {
  const status = (err as { status?: number })?.status;
  const name = (err as { name?: string })?.name;
  const message = String((err as { message?: string })?.message ?? err);
  const wait = retryAfterMs(err);

  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    name === "APIUserAbortError" ||
    name === "APIConnectionTimeoutError"
  ) {
    return { kind: "capacity", retryAfterMs: null };
  }

  if (status === 404 || /model_not_found|does not exist|decommissioned|deprecated/i.test(message))
    return { kind: "model", blockForMs: MODEL_GONE_MS };

  if (status === 429) {
    // Per-day and per-minute quotas arrive as the same status and read almost
    // the same in prose; the difference is whether waiting is worth anything at
    // all. This tier meters tokens as well as requests, so both spellings of
    // the daily bound have to be caught here.
    if (/per\s*day|\bTPD\b|\bRPD\b/i.test(message))
      return { kind: "model", blockForMs: Math.max(wait ?? 0, MIN_QUOTA_BLOCK_MS) };
    return { kind: "capacity", retryAfterMs: wait };
  }

  // A 400 is usually the request's own fault, and the contract for that is to
  // stop — another model fails an invalid payload identically. Structured
  // output and graded reasoning effort are per-model here, though, so the one
  // 400 that means "not me" has to be told apart from the ones that mean "not
  // anybody". Matched on the refusal rather than on the feature named, because
  // a payload complaint mentions the same words: "Invalid JSON payload" must
  // stay a request error, "does not support response_format" must not.
  if (status === 400 && /\b(?:un|not )supported\b|does not support/i.test(message))
    return { kind: "model", blockForMs: SCHEMA_UNSUPPORTED_MS };

  if (status === 500 || status === 502 || status === 503 || /over capacity|overloaded/i.test(message))
    return { kind: "capacity", retryAfterMs: wait };

  if (name === "APIConnectionError" || /abort|timed? ?out|fetch failed|ECONN/i.test(message))
    return { kind: "capacity", retryAfterMs: null };

  return { kind: "request" };
}

/**
 * Models known to be out of quota, and when they are worth trying again.
 *
 * Module scope so it outlives one build on a warm lambda, keyed by model
 * because the quotas are per-model. Without it, every one of the ~100 calls a
 * set build makes rediscovers the same exhausted model — three attempts and two
 * backoffs each — which is most of the minute a failing build spent spinning.
 */
const modelBlockedUntil = new Map<string, number>();

const modelIsBlocked = (model: string) => (modelBlockedUntil.get(model) ?? 0) > Date.now();

/** Exported for tests; a process restart clears it anyway. */
export function clearModelBlocks() {
  modelBlockedUntil.clear();
}

/** Models occasionally wrap JSON in a code fence even under a response schema. */
function stripFence(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (fenced ? fenced[1] : text).trim();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Base64 image data.
 *
 * Kept mime-agnostic and free of any one vendor's wire shape, which is what
 * lets a caller hand over a photo or a rendered page without knowing how the
 * request is built. The provider turns it into a data URL at the call.
 */
export type ImagePart = {
  /** e.g. "image/jpeg", "image/png", "image/webp" */
  mimeType: string;
  /** Base64, without a data: URL prefix. */
  data: string;
};

export type StructuredCall<T> = {
  /** Preference-ordered model chain; later entries are tried only on 429/503. */
  models: string[];
  /** Names this call in the trace log — "author:mcq", "solve", "coach". */
  label?: string;
  system: string;
  prompt: string;
  schema: ZodType<T>;
  /**
   * Images the model should read alongside the prompt — photographed
   * worksheets, rendered pages of an upload. Only `VISION_MODELS` can take
   * these; the reasoning chains are text-only and answer a 400.
   */
  images?: ImagePart[];
  maxOutputTokens?: number;
  thinking?: "low" | "medium";
  /** Total wall clock allowed across all retries and fallback models. */
  budgetMs?: number;
};

/**
 * One structured-output call, retried across a model chain.
 *
 * Returns null when a model answers with something unusable — every caller has
 * a discard path, and a short set beats a failed request. Throws only when the
 * whole chain is rate-limited or overloaded, which is worth surfacing to the
 * student as "try again in a minute" rather than an empty result.
 */
export async function callStructured<T>({
  models,
  label = "call",
  system,
  prompt,
  schema,
  images,
  maxOutputTokens = 8000,
  thinking = "low",
  budgetMs = DEFAULT_BUDGET_MS,
}: StructuredCall<T>): Promise<T | null> {
  const ai = getClient();
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const perAttemptMs = attemptCap(budgetMs);
  const elapsed = () => Date.now() - startedAt;
  let lastError: unknown;
  let calls = 0;

  // Images lead so the instruction that follows can refer back to them ("the
  // pages above"). A bare string stays a bare string — the text-only callers
  // are the hot path and their request shape must not shift.
  const content = images?.length
    ? [
        ...images.map((image) => ({
          type: "image_url" as const,
          image_url: { url: `data:${image.mimeType};base64,${image.data}` },
        })),
        { type: "text" as const, text: prompt },
      ]
    : prompt;

  /** Models skipped outright because they are already known to be out. */
  const skipped: string[] = [];

  for (const model of models) {
    if (modelIsBlocked(model)) {
      skipped.push(model);
      continue;
    }
    // Set when this model turns out to be unusable, so the remaining attempts
    // against it are abandoned without abandoning the models behind it.
    let modelIsDone = false;
    for (let attempt = 1; attempt <= ATTEMPTS_PER_MODEL && !modelIsDone; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      calls++;
      const strict = matchesPrefix(model, STRICT_MODELS);
      try {
        const response = await ai.chat.completions.create(
          {
            model,
            messages: [
              { role: "system", content: system },
              { role: "user", content },
            ],
            response_format: {
              type: "json_schema",
              json_schema: {
                name: label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
                schema: (strict ? strictJsonSchema(schema) : jsonSchemaFor(schema)) as Record<
                  string,
                  unknown
                >,
                strict,
              },
            },
            max_completion_tokens: maxOutputTokens,
            reasoning_effort: reasoningEffortFor(model, thinking),
            // Keep the chain of thought out of `content`, which is parsed as
            // JSON. Without this a reasoning model may prepend it and every
            // response reads as a schema mismatch.
            reasoning_format: "hidden",
          },
          { signal: AbortSignal.timeout(Math.min(remaining, perAttemptMs)) }
        );

        const usage = response.usage;
        const choice = response.choices?.[0];
        // `finish_reason` is the tell for the failure that otherwise looks like
        // a sulky model: a batch cut off at the output cap returns text that
        // cannot parse, which is indistinguishable from garbage without it.
        const finish = String(choice?.finish_reason ?? "stop");
        const outcome = (result: string) =>
          trace({
            label,
            model,
            calls,
            ms: elapsed(),
            result,
            finish: finish === "stop" ? undefined : finish,
            in: usage?.prompt_tokens,
            out: usage?.completion_tokens,
            think: usage?.completion_tokens_details?.reasoning_tokens,
          });

        const text = choice?.message?.content;
        if (!text) {
          // A refusal and a sulk both arrive as no text. The contract is the
          // same either way — unusable output returns null — but the two are
          // traced apart, because the one call whose input somebody else chose
          // is the one you cannot afford to be unable to debug.
          outcome(finish === "stop" ? "empty" : "cut-off");
          return null;
        }
        const parsed = schema.safeParse(JSON.parse(stripFence(text)));
        outcome(parsed.success ? "ok" : "schema-mismatch");
        return parsed.success ? parsed.data : null;
      } catch (err) {
        const failure = classify(err);
        // A malformed request or unparseable response is the request's own
        // problem — another model fails it identically, so stop here.
        if (failure.kind === "request") {
          trace({ label, model, calls, ms: elapsed(), result: "rejected", error: errorText(err) });
          return null;
        }
        lastError = err;
        if (failure.kind === "model") {
          modelBlockedUntil.set(model, Date.now() + failure.blockForMs);
          trace({ label, model, calls, ms: elapsed(), result: "unusable", error: errorText(err) });
          modelIsDone = true;
          continue;
        }
        trace({ label, model, calls, ms: elapsed(), result: "retryable", error: errorText(err) });
        if (attempt < ATTEMPTS_PER_MODEL) {
          const room = Math.max(0, deadline - Date.now());
          const wait = failure.retryAfterMs ?? attempt * 1500;
          // Sleeping past our own deadline helps nobody — hand what is left of
          // the budget to the next model instead.
          if (wait > room) break;
          await sleep(wait);
        }
      }
    }
  }

  trace({
    label,
    calls,
    ms: elapsed(),
    result: "exhausted",
    error: lastError ? errorText(lastError) : undefined,
    skipped: skipped.length ? skipped.join(",") : undefined,
  });
  // Reaching here means capacity, not correctness — every path that blames the
  // request returns null above. Callers distinguish the two, and a student is
  // told the writer is busy rather than that their settings were unusable.
  throw new Error(
    `Every model was rate-limited, overloaded, or too slow within ${Math.round(budgetMs / 1000)}s ` +
      `(${models.join(", ")}). ` +
      (lastError instanceof Error
        ? `Last error: ${lastError.message}`
        : skipped.length === models.length
          ? "All models are out of quota for now."
          : `Last error: ${String(lastError)}`)
  );
}

/** One-line error text for the trace — the full stack is noise at this volume. */
function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return JSON.stringify(message.slice(0, 120));
}
