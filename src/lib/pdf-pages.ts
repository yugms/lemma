import { createRequire } from "node:module";
import path from "node:path";
import type { ImagePart } from "@/lib/ai/provider";

/**
 * PDF pages, rendered to images the model can actually read.
 *
 * The provider's vision models take images and nothing else, so a PDF has to
 * become one picture per page before it reaches a call. The previous provider
 * accepted the file itself, which is why `ImagePart` used to carry a PDF mime
 * type straight through — nothing else about the upload path has changed.
 *
 * Everything here runs on bytes somebody chose to upload, so it is written to
 * fail small: a page that will not render is skipped, a document that will not
 * open yields nothing, and the caller treats an empty result exactly as it
 * already treats a file whose format it did not recognise.
 */

/**
 * Rendered width, in pixels, before the scale clamp.
 *
 * Chosen for legibility rather than fidelity: the model is reading worked
 * examples and exercise numbering off the page, and a 1600px-wide render of an
 * A4 sheet puts body text at a size that survives JPEG. Larger buys nothing a
 * reader can use and costs base64 bytes against a request-size limit.
 */
const TARGET_WIDTH = 1600;

/**
 * Scale bounds, because the width above is a target and a page is any size.
 *
 * The floor stops a poster-sized page rendering so small the text dissolves;
 * the ceiling stops a business-card-sized one being blown up into a render
 * that costs megabytes to say nothing.
 */
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

/** Quality for the JPEG encode. Photographic enough to matter, small enough to send. */
const JPEG_QUALITY = 80;

const clamp = (n: number, low: number, high: number) => Math.min(Math.max(n, low), high);

/**
 * Where the substitutes for the fourteen standard PDF fonts live.
 *
 * A PDF that names Helvetica does not carry it — the reader is expected to
 * have it — so without this pdfjs draws such a page with the text missing and
 * warns rather than failing. A page of exercises rendered with no exercises on
 * it is the worst available outcome here: it reads to the model as a blank
 * sheet, and a blank sheet is a digest that describes nothing.
 *
 * Resolved through the package rather than written as a relative path, because
 * the bundler moves this file and does not move `node_modules` with it. Both
 * PDF packages are in `serverExternalPackages` for the same reason.
 *
 * It is a *url*, as the name says, and pdfjs rejects one that does not end in a
 * forward slash. Joining with the platform separator produces a backslash on
 * Windows and throws before a single page is read — a failure that never
 * appears on the Linux this deploys to, which is the direction that gets found
 * late. Normalize the separators and append the slash literally.
 */
const standardFontDataUrl = (() => {
  try {
    const pkg = createRequire(import.meta.url).resolve("pdfjs-dist/package.json");
    return `${path.dirname(pkg).replaceAll(path.sep, "/")}/standard_fonts/`;
  } catch {
    return undefined;
  }
})();

/**
 * Render up to `maxPages` pages of a PDF as JPEG parts.
 *
 * The cap is passed in rather than read here because it is a budget shared with
 * the rest of the upload — several files may each contribute pages, and the
 * limit that matters is how many images one request may carry in total.
 */
export async function renderPdfPages(bytes: Buffer, maxPages: number): Promise<ImagePart[]> {
  if (maxPages <= 0) return [];

  // Imported at the call rather than at module load. This is the only path that
  // needs a PDF engine, and it is a large one against a serverless cold start
  // that every other route would otherwise pay for.
  const [{ getDocument }, { createCanvas }] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("@napi-rs/canvas"),
  ]);

  // `getDocument` hands back a loading task, not the document — and the task is
  // what owns the teardown. Calling `destroy` on the document is a TypeError,
  // which lands in the `finally` and masks whatever the body was really doing.
  const task = getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl,
    // The file came from whoever is holding the browser, so the bound that
    // matters is on what one document can make this process do. `maxImageSize`
    // is that bound: unset, a page may declare an embedded image of any pixel
    // count and the decode is attempted before anything here gets a say. The
    // cap is generous against a scanned page and far below what it takes to
    // exhaust a serverless function.
    maxImageSize: 64 * 1024 * 1024,
    // Rasterizing needs no web fonts, and installing them is work done on
    // instructions from the file.
    disableFontFace: true,
  });
  // A file can start with `%PDF-` and still not open — truncated by a dropped
  // upload, or simply damaged. The sniff upstream proves the first five bytes
  // and nothing else, so this is the ordinary case rather than the exotic one,
  // and it has to degrade the way the rest of the upload path does: this file
  // contributes nothing and the ones beside it are unaffected. Letting it throw
  // would fail the whole analysis over one bad page.
  let doc;
  try {
    doc = await task.promise;
  } catch {
    await task.destroy();
    return [];
  }

  const parts: ImagePart[] = [];
  try {
    const pageCount = Math.min(doc.numPages, maxPages);
    for (let n = 1; n <= pageCount; n++) {
      const page = await doc.getPage(n);
      try {
        const unscaled = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({
          scale: clamp(TARGET_WIDTH / unscaled.width, MIN_SCALE, MAX_SCALE),
        });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        const context = canvas.getContext("2d");
        // A PDF page has no background of its own — it is transparent where
        // nothing was drawn. Encoded to JPEG, which has no alpha channel, that
        // becomes black, and black-on-black is a page the model reports as
        // blank rather than as unreadable. Paint the sheet first.
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvasContext: context as unknown as CanvasRenderingContext2D,
          canvas: canvas as unknown as HTMLCanvasElement,
          viewport,
        }).promise;

        parts.push({
          mimeType: "image/jpeg",
          data: canvas.encodeSync("jpeg", JPEG_QUALITY).toString("base64"),
        });
      } catch {
        // One page that will not draw should not cost the pages around it —
        // same reasoning as skipping one unreadable file in an upload.
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await task.destroy();
  }
  return parts;
}
