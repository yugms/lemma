import { describe, expect, it } from "vitest";
import { renderPdfPages } from "../pdf-pages";

/**
 * A PDF only has to become *pictures of its pages* — but every way this goes
 * wrong produces pictures anyway.
 *
 * A page rendered without its text is a white rectangle; a page rendered
 * without a background is a black one. Both encode, both are the right size,
 * both reach the model, and both come back as a digest describing nothing. So
 * the assertions here are about the pixels rather than the part count: that
 * ink was laid down, and that it was laid down on white.
 *
 * The fixture is built here rather than committed because the failure worth
 * catching is in the rendering, and a checked-in binary would make it easy to
 * assume the file was the problem.
 */

/** A PDF with one line of Helvetica per page, and a correct xref table. */
function samplePdf(pages: string[]): Buffer {
  const objects: Buffer[] = [];
  const kids = pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ");
  const fontRef = 3 + 2 * pages.length;

  objects.push(Buffer.from("<</Type/Catalog/Pages 2 0 R>>"));
  objects.push(Buffer.from(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>`));
  pages.forEach((text, i) => {
    const stream = Buffer.from(`BT /F1 28 Tf 60 700 Td (${text}) Tj ET`);
    objects.push(
      Buffer.from(
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]` +
          `/Resources<</Font<</F1 ${fontRef} 0 R>>>>/Contents ${4 + 2 * i} 0 R>>`
      )
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`<</Length ${stream.length}>>stream\n`),
        stream,
        Buffer.from("\nendstream"),
      ])
    );
  });
  objects.push(Buffer.from("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"));

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let at = chunks[0].length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj`), body, Buffer.from("endobj\n")]);
    chunks.push(obj);
    at += obj.length;
  });

  const xref = at;
  const table = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n"]
    .concat(offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`))
    .join("");
  chunks.push(
    Buffer.from(
      `${table}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
    )
  );
  return Buffer.concat(chunks);
}

/** JPEG dimensions, read off the start-of-frame marker. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  for (let i = 2; i + 9 < buf.length; ) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    // SOF0/1/2 carry the dimensions; skip every other segment by its length.
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error("no JPEG frame header");
}

describe("rendering a PDF for the model", () => {
  it("returns one JPEG per page", async () => {
    const parts = await renderPdfPages(samplePdf(["Solve 2x + 5 = 13", "Factorise x^2 - 9"]), 5);

    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(part.mimeType).toBe("image/jpeg");
      const bytes = Buffer.from(part.data, "base64");
      expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      // Upscaled from the 612pt page toward the target width, not left at
      // whatever the document declared.
      expect(jpegSize(bytes).width).toBeGreaterThan(1000);
    }
  });

  // The budget is shared across the whole upload, so a long document must stop
  // at what is left rather than at its own page count.
  it("stops at the page budget it was given", async () => {
    const parts = await renderPdfPages(samplePdf(["a", "b", "c", "d", "e", "f"]), 3);
    expect(parts).toHaveLength(3);

    expect(await renderPdfPages(samplePdf(["a"]), 0)).toEqual([]);
  });

  /**
   * The two silent failures, asserted as pixels.
   *
   * A page drawn without a background encodes as black, because JPEG has no
   * alpha and the transparent sheet flattens to zero. A page drawn without its
   * standard-font data encodes as uniform white, because pdfjs warns about the
   * missing fonts and lays down no glyphs. Both produce a plausible image, so
   * neither is caught by anything above.
   */
  it("draws dark text on a white sheet", async () => {
    const [part] = await renderPdfPages(samplePdf(["Solve 2x + 5 = 13"]), 1);
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(Buffer.from(part.data, "base64"));
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    const { data } = canvas.getContext("2d").getImageData(0, 0, image.width, image.height);

    let light = 0;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luma = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (luma > 200) light++;
      else if (luma < 80) dark++;
    }

    // Overwhelmingly a white page: anything else means the background was not
    // painted before the page was drawn onto it.
    expect(light / (data.length / 4)).toBeGreaterThan(0.9);
    // And carrying actual glyphs: a line of 28pt text is a small fraction of an
    // A4 sheet, but it is emphatically not zero.
    expect(dark).toBeGreaterThan(500);
  });

  // The sniff upstream proves the first five bytes and nothing else, so a
  // truncated or damaged file reaching here is ordinary. It has to degrade the
  // way an unrecognised file does — this one contributes nothing, the ones
  // beside it are unaffected — rather than failing the whole analysis.
  it("yields nothing for a file that will not open", async () => {
    await expect(renderPdfPages(Buffer.from("this is not a pdf"), 5)).resolves.toEqual([]);

    const truncated = samplePdf(["Solve 2x + 5 = 13"]).subarray(0, 40);
    await expect(renderPdfPages(truncated, 5)).resolves.toEqual([]);
  });
});
