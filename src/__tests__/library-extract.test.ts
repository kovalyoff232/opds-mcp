import { mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { extractPublication, PublicationExtractionError } from "../library-extract.js";

const temporaryPaths: string[] = [];
const PASSWORD_PROTECTED_PDF = "JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvUGFnZXMKL0NvdW50IDEKL0tpZHMgWyAzIDAgUiBdCj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9Qcm9kdWNlciA8MDU4MmIwYzAxZTE4PgovTmVlZEFwcGVhcmFuY2VzIHRydWUKL1RpdGxlIDwwNjllODNmNjNkNWU+Cj4+CmVuZG9iagozIDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9QYXJlbnQgMSAwIFIKL1Jlc291cmNlcyA8PAo+PgovTWVkaWFCb3ggWyAwIDAgMTAwIDEwMCBdCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL1N0YW5kYXJkCi9WIDIKL0xlbmd0aCAxMjgKL1IgMwovTyA8NDA4YjM3YmNmMTJkYTg3M2Q3ZjI4NDBmM2MxYjkxN2EwMjM5NjFkZWQ0YzgxNjRkMzhlNDZlOTY1NWU2Njc3NT4KL1UgPDA4NmEwM2VkN2JlMjU0MmZkNmY2NGViM2ZiNzRjNzEyMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA+Ci9QIC0xCj4+CmVuZG9iago1IDAgb2JqCjw8Ci9UeXBlIC9DYXRhbG9nCi9QYWdlcyAxIDAgUgovQWNyb0Zvcm0gMiAwIFIKPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDc0IDAwMDAwIG4gCjAwMDAwMDAxNjQgMDAwMDAgbiAKMDAwMDAwMDI1NCAwMDAwMCBuIAowMDAwMDAwNDYxIDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgNgovUm9vdCA1IDAgUgovSW5mbyAyIDAgUgovSUQgWyA8OGZiOTljN2QxNDFkNmJhYTUzODBkMzcwYmZhNmIyNTk+IDxjNzUzMjZhMmNiNTdjODFhNWNiMjBjMTkyZGJjNTczYT4gXQovRW5jcnlwdCA0IDAgUgo+PgpzdGFydHhyZWYKNTI2CiUlRU9GCg==";

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((value) => rm(value, { recursive: true, force: true })));
});

async function temporaryFile(name: string, bytes: Uint8Array): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opds-mcp-extract-"));
  temporaryPaths.push(directory);
  const filePath = path.join(directory, name);
  await writeFile(filePath, bytes);
  return filePath;
}

async function zip(entries: ReadonlyArray<readonly [string, string]>): Promise<Buffer> {
  const archive = new ZipFile();
  for (const [name, contents] of entries) archive.addBuffer(Buffer.from(contents), name);
  archive.end();
  const chunks: Buffer[] = [];
  for await (const chunk of archive.outputStream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function markZipEncrypted(bytes: Buffer): Buffer {
  const result = Buffer.from(bytes);
  for (let offset = 0; offset <= result.length - 4; offset += 1) {
    const signature = result.readUInt32LE(offset);
    if (signature === 0x04034b50) result.writeUInt16LE(result.readUInt16LE(offset + 6) | 0x1, offset + 6);
    if (signature === 0x02014b50) result.writeUInt16LE(result.readUInt16LE(offset + 8) | 0x1, offset + 8);
  }
  return result;
}

function pdf(pages: string[], title: string, author: string): Buffer {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${5 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Title (${title}) /Author (${author}) >>`,
  ];
  for (let index = 0; index < pages.length; index += 1) {
    const pageObject = 5 + index * 2;
    const contentObject = pageObject + 1;
    const stream = `BT /F1 12 Tf 72 720 Td (${pages[index]}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  let document = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(document));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(document);
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  document += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(document);
}

describe("publication extraction boundary", () => {
  it("extracts EPUB metadata and chapters in OPF spine order", async () => {
    const filePath = await temporaryFile(
      "book.epub",
      await zip([
        ["META-INF/container.xml", `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OPS/book.opf"/><rootfile full-path="OPS/unused.opf"/></rootfiles></container>`],
        ["OPS/second.xhtml", `<html><head><title>Navigation label</title></head><body><h1>Second</h1><p>Beta &amp; gamma.</p></body></html>`],
        ["OPS/first.xhtml", `<html><head><title>Hidden document title</title></head><body><h1>First</h1><p>Alpha.</p></body></html>`],
        ["OPS/book.opf", `<?xml version="1.0"?><package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Calculus &amp; Analysis</dc:title><dc:creator>Ada Lovelace</dc:creator><dc:language>en</dc:language><dc:identifier>urn:test:1</dc:identifier></metadata><manifest><item id="first" href="first.xhtml" media-type="application/xhtml+xml"/><item id="second" href="second.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="first"/><itemref idref="second"/></spine></package>`],
      ]),
    );

    const result = await extractPublication(filePath, "application/epub+zip");

    expect(result.metadata).toEqual({
      title: "Calculus & Analysis",
      authors: ["Ada Lovelace"],
      language: "en",
      identifier: "urn:test:1",
    });
    expect(result.chapters).toEqual([
      { position: 0, title: "First", text: "First\nAlpha." },
      { position: 1, title: "Second", text: "Second\nBeta & gamma." },
    ]);
  });

  it("extracts FB2 metadata and body sections in reading order", async () => {
    const filePath = await temporaryFile(
      "book.fb2.zip",
      await zip([
        ["book.fb2", `<?xml version="1.0"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>Математический анализ</book-title><author><first-name>Григорий</first-name><middle-name>Михайлович</middle-name><last-name>Фихтенгольц</last-name></author><lang>ru</lang></title-info><document-info><id>fb2-test-1</id></document-info></description><body><section><title><p>Пределы</p></title><p>Определение предела.</p></section><section><title><p>Производные</p></title><p>Определение производной.</p></section></body></FictionBook>`],
      ]),
    );

    const result = await extractPublication(filePath, "application/fb2+zip");

    expect(result.metadata).toEqual({
      title: "Математический анализ",
      authors: ["Григорий Михайлович Фихтенгольц"],
      language: "ru",
      identifier: "fb2-test-1",
    });
    expect(result.chapters).toEqual([
      { position: 0, title: "Пределы", text: "Пределы\nОпределение предела." },
      { position: 1, title: "Производные", text: "Производные\nОпределение производной." },
    ]);
  });

  it("extracts PDF metadata and non-empty pages in page order", async () => {
    const filePath = await temporaryFile("book.pdf", pdf(["Limits and continuity.", "Derivatives."], "Calculus", "Ada Lovelace"));

    const result = await extractPublication(filePath, "application/pdf");

    expect(result.metadata).toEqual({ title: "Calculus", authors: ["Ada Lovelace"] });
    expect(result.chapters).toEqual([
      { position: 0, title: "Page 1", text: "Limits and continuity." },
      { position: 1, title: "Page 2", text: "Derivatives." },
    ]);
  });

  it("rejects a source larger than 50 MiB before parsing it", async () => {
    const filePath = await temporaryFile("large.pdf", Buffer.from("%PDF-1.4\n"));
    await truncate(filePath, 50 * 1024 * 1024 + 1);

    await expect(extractPublication(filePath, "application/pdf")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "SOURCE_TOO_LARGE",
    });
  });

  it("rejects ZIP archives with more than 2000 entries", async () => {
    const entries = Array.from({ length: 2_001 }, (_, index) => [`files/${index}.txt`, ""] as const);
    const filePath = await temporaryFile("many.epub", await zip(entries));

    await expect(extractPublication(filePath, "application/epub+zip")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "ARCHIVE_LIMIT_EXCEEDED",
    });
  }, 15_000);

  it("rejects a ZIP entry larger than 16 MiB", async () => {
    const filePath = await temporaryFile("large.fb2.zip", await zip([["book.fb2", "x".repeat(16 * 1024 * 1024 + 1)]]));

    await expect(extractPublication(filePath, "application/fb2+zip")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "ARCHIVE_LIMIT_EXCEEDED",
    });
  }, 15_000);

  it("rejects encrypted ZIP entries", async () => {
    const encrypted = markZipEncrypted(await zip([["book.fb2", "<FictionBook/>"]]));
    const filePath = await temporaryFile("encrypted.fb2.zip", encrypted);

    await expect(extractPublication(filePath, "application/fb2+zip")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "ENCRYPTED_PUBLICATION",
    });
  });

  it("rejects password-protected PDFs", async () => {
    const filePath = await temporaryFile("encrypted.pdf", Buffer.from(PASSWORD_PROTECTED_PDF, "base64"));

    await expect(extractPublication(filePath, "application/pdf")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "ENCRYPTED_PUBLICATION",
    });
  });

  it("rejects DTD and custom entity declarations", async () => {
    const filePath = await temporaryFile(
      "entity.fb2.zip",
      await zip([["book.fb2", `<?xml version="1.0"?><!DOCTYPE FictionBook [<!ENTITY injected "not allowed">]><FictionBook><body><section><p>&injected;</p></section></body></FictionBook>`]]),
    );

    await expect(extractPublication(filePath, "application/fb2+zip")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "CONTENT_INVALID",
    });
  });

  it("rejects image-only EPUBs without writing extracted files", async () => {
    const filePath = await temporaryFile(
      "image-only.epub",
      await zip([
        ["META-INF/container.xml", `<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>`],
        ["book.opf", `<package><metadata/><manifest><item id="page" href="page.xhtml" media-type="application/xhtml+xml"/><item id="image" href="cover.jpg" media-type="image/jpeg"/></manifest><spine><itemref idref="page"/></spine></package>`],
        ["page.xhtml", `<html><body><img src="cover.jpg"/></body></html>`],
        ["cover.jpg", "not-an-image-but-never-read-as-text"],
      ]),
    );

    await expect(extractPublication(filePath, "application/epub+zip")).rejects.toMatchObject<Partial<PublicationExtractionError>>({
      code: "EMPTY_PUBLICATION",
    });
    expect(await readdir(path.dirname(filePath))).toEqual([path.basename(filePath)]);
  });
});
