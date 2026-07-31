import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import he from "he";
import yauzl, { type Entry, type ZipFile } from "yauzl";

const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2_000;
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_CHARACTERS = 16 * 1024 * 1024;
const MAX_PDF_PAGES = 2_000;

export type PublicationMediaType = "application/epub+zip" | "application/fb2+zip" | "application/pdf";

export type PublicationExtractionErrorCode =
  | "UNSUPPORTED_MEDIA_TYPE"
  | "SOURCE_INVALID"
  | "SOURCE_TOO_LARGE"
  | "ARCHIVE_INVALID"
  | "ARCHIVE_LIMIT_EXCEEDED"
  | "ENCRYPTED_PUBLICATION"
  | "CONTENT_INVALID"
  | "EMPTY_PUBLICATION";

export class PublicationExtractionError extends Error {
  constructor(
    public readonly code: PublicationExtractionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PublicationExtractionError";
  }
}

export interface ExtractedPublicationMetadata {
  title?: string;
  authors: string[];
  language?: string;
  identifier?: string;
}

export interface ExtractedChapter {
  position: number;
  title: string;
  text: string;
}

export interface ExtractedPublication {
  metadata: ExtractedPublicationMetadata;
  chapters: ExtractedChapter[];
}

export async function extractPublication(filePath: string, mediaType: string): Promise<ExtractedPublication> {
  await assertSourceFile(filePath);
  let result: ExtractedPublication;
  switch (mediaType.toLowerCase().split(";", 1)[0]?.trim()) {
    case "application/epub+zip":
      result = await extractEpub(filePath);
      break;
    case "application/fb2+zip":
      result = await extractFb2Zip(filePath);
      break;
    case "application/pdf":
      result = await extractPdf(filePath);
      break;
    default:
      throw new PublicationExtractionError("UNSUPPORTED_MEDIA_TYPE", `Unsupported publication media type: ${mediaType}`);
  }
  return assertNonEmpty(result);
}

async function assertSourceFile(filePath: string): Promise<void> {
  const metadata = await lstat(filePath).catch((error: unknown) => {
    throw new PublicationExtractionError("SOURCE_INVALID", "Cannot inspect the publication source", { cause: error });
  });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new PublicationExtractionError("SOURCE_INVALID", "Publication source must be a regular file");
  }
  if (metadata.size > MAX_SOURCE_BYTES) {
    throw new PublicationExtractionError("SOURCE_TOO_LARGE", `Publication exceeds the ${MAX_SOURCE_BYTES} byte limit`);
  }
  if (metadata.size === 0) throw new PublicationExtractionError("EMPTY_PUBLICATION", "Publication source is empty");
}

async function extractEpub(filePath: string): Promise<ExtractedPublication> {
  const archive = await readZip(filePath);
  const containerBytes = archive.get("META-INF/container.xml");
  if (containerBytes === undefined) {
    throw new PublicationExtractionError("CONTENT_INVALID", "EPUB container.xml is missing");
  }
  const container = parseXml(containerBytes, "EPUB container.xml") as Record<string, unknown>;
  const rootfile = first(asRecord(asRecord(container.container).rootfiles).rootfile);
  const opfPath = requiredAttribute(rootfile, "full-path", "EPUB rootfile path");
  const normalizedOpfPath = normalizeArchivePath(opfPath);
  const opfBytes = archive.get(normalizedOpfPath);
  if (opfBytes === undefined) throw new PublicationExtractionError("CONTENT_INVALID", "EPUB package document is missing");
  const parsedPackage = asRecord((parseXml(opfBytes, "EPUB package document") as Record<string, unknown>).package);
  const metadata = asRecord(parsedPackage.metadata);
  const manifestItems = arrayOf(asRecord(parsedPackage.manifest).item).map(asRecord);
  const manifest = new Map<string, Record<string, unknown>>();
  for (const item of manifestItems) {
    const id = attribute(item, "id");
    if (id !== undefined && !manifest.has(id)) manifest.set(id, item);
  }
  const spineItems = arrayOf(asRecord(parsedPackage.spine).itemref).map(asRecord);
  if (spineItems.length === 0) throw new PublicationExtractionError("CONTENT_INVALID", "EPUB spine is empty");
  const chapters: ExtractedChapter[] = [];
  for (const spineItem of spineItems) {
    const idref = requiredAttribute(spineItem, "idref", "EPUB spine idref");
    const item = manifest.get(idref);
    if (item === undefined) throw new PublicationExtractionError("CONTENT_INVALID", `EPUB spine references unknown item ${idref}`);
    const href = requiredAttribute(item, "href", "EPUB manifest href");
    const chapterPath = resolveArchivePath(normalizedOpfPath, href);
    const chapterBytes = archive.get(chapterPath);
    if (chapterBytes === undefined) throw new PublicationExtractionError("CONTENT_INVALID", `EPUB spine document is missing: ${chapterPath}`);
    const markup = decodeUtf8(chapterBytes, `EPUB spine document ${chapterPath}`);
    rejectXmlDeclarations(markup, `EPUB spine document ${chapterPath}`);
    const text = extractMarkupText(markup, `EPUB spine document ${chapterPath}`);
    if (text.length === 0) continue;
    chapters.push({
      position: chapters.length,
      title: extractHeading(markup) ?? `Chapter ${chapters.length + 1}`,
      text,
    });
  }
  return {
    metadata: {
      title: firstText(metadata.title),
      authors: arrayOf(metadata.creator).map(textValue).filter(isString),
      language: firstText(metadata.language),
      identifier: firstText(metadata.identifier),
    },
    chapters,
  };
}

async function extractFb2Zip(filePath: string): Promise<ExtractedPublication> {
  const archive = await readZip(filePath);
  const fb2Entries = [...archive.entries()].filter(([name]) => name.toLowerCase().endsWith(".fb2"));
  if (fb2Entries.length !== 1) {
    throw new PublicationExtractionError("CONTENT_INVALID", "FB2.ZIP must contain exactly one FB2 document");
  }
  const [fb2Path, bytes] = fb2Entries[0] as [string, Buffer];
  const source = decodeUtf8(bytes, `FB2 document ${fb2Path}`);
  rejectXmlDeclarations(source, `FB2 document ${fb2Path}`);
  const fictionBook = asRecord((parseXml(bytes, `FB2 document ${fb2Path}`) as Record<string, unknown>).FictionBook);
  if (Object.keys(fictionBook).length === 0) {
    throw new PublicationExtractionError("CONTENT_INVALID", "FB2 root element is missing");
  }
  const description = asRecord(fictionBook.description);
  const titleInfo = asRecord(description["title-info"]);
  const documentInfo = asRecord(description["document-info"]);
  const authors = arrayOf(titleInfo.author)
    .map(asRecord)
    .map(formatFb2Author)
    .filter(isString);

  const ordered = parseOrderedXml(source, `FB2 document ${fb2Path}`);
  const bodies = findAllElements(ordered, "body");
  const chapterNodes = bodies.flatMap((body) => {
    const sections = directElements(body, "section");
    return sections.length === 0 && normalizeRenderedText(renderNodes(body)).length > 0 ? [body] : sections;
  });
  const chapters: ExtractedChapter[] = [];
  for (const nodes of chapterNodes) {
    const text = normalizeRenderedText(renderNodes(nodes));
    if (text.length === 0) continue;
    const titleNodes = directElements(nodes, "title")[0];
    const title = titleNodes === undefined ? undefined : normalizeRenderedText(renderNodes(titleNodes)) || undefined;
    chapters.push({ position: chapters.length, title: title ?? `Chapter ${chapters.length + 1}`, text });
  }
  return {
    metadata: {
      title: textValue(titleInfo["book-title"]),
      authors,
      language: textValue(titleInfo.lang),
      identifier: textValue(documentInfo.id),
    },
    chapters,
  };
}

async function extractPdf(filePath: string): Promise<ExtractedPublication> {
  const bytes = await readFile(filePath).catch((error: unknown) => {
    throw new PublicationExtractionError("SOURCE_INVALID", "Cannot read PDF source", { cause: error });
  });
  if (bytes.byteLength > MAX_SOURCE_BYTES) {
    throw new PublicationExtractionError("SOURCE_TOO_LARGE", `Publication exceeds the ${MAX_SOURCE_BYTES} byte limit`);
  }
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = getDocument({
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    disableFontFace: true,
    isEvalSupported: false,
    stopAtErrors: true,
    useSystemFonts: false,
  });
  let document: Awaited<typeof loadingTask.promise> | undefined;
  try {
    document = await loadingTask.promise;
    if (document.numPages > MAX_PDF_PAGES) {
      throw new PublicationExtractionError("CONTENT_INVALID", `PDF exceeds the ${MAX_PDF_PAGES} page limit`);
    }
    const pdfMetadata = await document.getMetadata().catch(() => undefined);
    const info = asRecord(pdfMetadata?.info);
    const xmp = pdfMetadata?.metadata;
    const title = textValue(info.Title) ?? xmpText(xmp, "dc:title");
    const authorValue = textValue(info.Author) ?? xmpText(xmp, "dc:creator");
    const language = textValue(info.Language) ?? xmpText(xmp, "dc:language");
    const identifier = xmpText(xmp, "dc:identifier");
    const chapters: ExtractedChapter[] = [];
    let totalCharacters = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent({ disableNormalization: false });
        let rawText = "";
        for (const item of content.items) {
          if (!("str" in item)) continue;
          rawText += item.str;
          rawText += item.hasEOL ? "\n" : " ";
        }
        const text = normalizeRenderedText(rawText);
        if (text.length === 0) continue;
        totalCharacters += text.length;
        if (totalCharacters > MAX_TEXT_CHARACTERS) {
          throw new PublicationExtractionError("CONTENT_INVALID", `Extracted text exceeds the ${MAX_TEXT_CHARACTERS} character limit`);
        }
        chapters.push({ position: chapters.length, title: `Page ${pageNumber}`, text });
      } finally {
        page.cleanup();
      }
    }
    return {
      metadata: {
        title,
        authors: authorValue === undefined ? [] : [authorValue],
        language,
        identifier,
      },
      chapters,
    };
  } catch (error) {
    if (error instanceof PublicationExtractionError) throw error;
    if (isNamedError(error, "PasswordException")) {
      throw new PublicationExtractionError("ENCRYPTED_PUBLICATION", "Password-protected PDFs are not supported", { cause: error });
    }
    throw new PublicationExtractionError("CONTENT_INVALID", "Cannot parse PDF publication", { cause: error });
  } finally {
    if (document !== undefined) await document.destroy().catch(() => undefined);
    else await loadingTask.destroy().catch(() => undefined);
  }
}

async function readZip(filePath: string): Promise<Map<string, Buffer>> {
  const zipFile = await openZip(filePath);
  const files = new Map<string, Buffer>();
  let entries = 0;
  let totalBytes = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: unknown): void => reject(asExtractionError(error, "Invalid ZIP archive"));
      zipFile.once("error", fail);
      zipFile.once("end", resolve);
      zipFile.on("entry", (entry: Entry) => {
        void (async () => {
          entries += 1;
          if (entries > MAX_ZIP_ENTRIES) {
            throw new PublicationExtractionError("ARCHIVE_LIMIT_EXCEEDED", `ZIP archive exceeds ${MAX_ZIP_ENTRIES} entries`);
          }
          if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
            throw new PublicationExtractionError("ENCRYPTED_PUBLICATION", "Encrypted ZIP entries are not supported");
          }
          if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
            throw new PublicationExtractionError("ARCHIVE_LIMIT_EXCEEDED", `ZIP entry exceeds the ${MAX_ZIP_ENTRY_BYTES} byte limit`);
          }
          totalBytes += entry.uncompressedSize;
          if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
            throw new PublicationExtractionError("ARCHIVE_LIMIT_EXCEEDED", `ZIP contents exceed the ${MAX_ZIP_TOTAL_BYTES} byte limit`);
          }
          const name = normalizeArchivePath(entry.fileName);
          if (entry.fileName.endsWith("/")) {
            zipFile.readEntry();
            return;
          }
          if (files.has(name)) throw new PublicationExtractionError("ARCHIVE_INVALID", `Duplicate ZIP entry: ${name}`);
          files.set(name, await readZipEntry(zipFile, entry));
          zipFile.readEntry();
        })().catch(reject);
      });
      zipFile.readEntry();
    });
  } catch (error) {
    throw asExtractionError(error, "Invalid ZIP archive");
  } finally {
    zipFile.close();
  }
  return files;
}

function openZip(filePath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filePath,
      { autoClose: false, decodeStrings: true, lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (error, zipFile) => {
        if (error !== null || zipFile === undefined) {
          reject(new PublicationExtractionError("ARCHIVE_INVALID", "Cannot open ZIP archive", { cause: error ?? undefined }));
          return;
        }
        resolve(zipFile);
      },
    );
  });
}

function readZipEntry(zipFile: ZipFile, entry: Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error !== null || stream === undefined) {
        reject(new PublicationExtractionError("ARCHIVE_INVALID", `Cannot read ZIP entry ${entry.fileName}`, { cause: error ?? undefined }));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > MAX_ZIP_ENTRY_BYTES) stream.destroy(new Error("ZIP entry expanded past its declared limit"));
        else chunks.push(Buffer.from(chunk));
      });
      stream.once("error", (streamError) => reject(new PublicationExtractionError("ARCHIVE_INVALID", `Cannot inflate ZIP entry ${entry.fileName}`, { cause: streamError })));
      stream.once("end", () => resolve(Buffer.concat(chunks, bytes)));
    });
  });
}

function parseXml(bytes: Uint8Array, label: string): unknown {
  const source = decodeUtf8(bytes, label);
  rejectXmlDeclarations(source, label);
  validateXml(source, label);
  try {
    return new XMLParser({
      attributeNamePrefix: "@",
      ignoreAttributes: false,
      parseAttributeValue: false,
      parseTagValue: false,
      processEntities: true,
      removeNSPrefix: true,
      trimValues: true,
    }).parse(source) as unknown;
  } catch (error) {
    throw new PublicationExtractionError("CONTENT_INVALID", `${label} is not valid XML`, { cause: error });
  }
}

function extractMarkupText(source: string, label: string): string {
  const nodes = parseOrderedXml(source, label);
  const bodies = findAllElements(nodes, "body");
  return normalizeRenderedText(renderNodes(bodies.length === 0 ? nodes : bodies.flat()));
}

function extractHeading(source: string): string | undefined {
  const nodes = parseOrderedXml(source, "EPUB chapter heading");
  const bodies = findAllElements(nodes, "body");
  const found = findFirstElement(bodies.length === 0 ? nodes : bodies.flat(), new Set(["h1", "h2", "h3", "h4", "h5", "h6"]));
  return found === null ? undefined : normalizeRenderedText(renderNodes(found)) || undefined;
}

function parseOrderedXml(source: string, label: string): unknown[] {
  validateXml(source, label);
  try {
    const value = new XMLParser({
      attributeNamePrefix: "@",
      ignoreAttributes: false,
      parseTagValue: false,
      preserveOrder: true,
      processEntities: false,
      removeNSPrefix: true,
      trimValues: false,
    }).parse(source) as unknown;
    return Array.isArray(value) ? value : [];
  } catch (error) {
    throw new PublicationExtractionError("CONTENT_INVALID", `${label} is not valid XML`, { cause: error });
  }
}

const BLOCK_ELEMENTS = new Set(["address", "article", "aside", "blockquote", "body", "div", "figcaption", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "nav", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul"]);

function renderNodes(value: unknown): string {
  if (!Array.isArray(value)) return "";
  let rendered = "";
  for (const rawNode of value) {
    const node = asRecord(rawNode);
    for (const [name, children] of Object.entries(node)) {
      if (name === ":@") continue;
      if (name === "#text") {
        rendered += he.decode(String(children));
      } else if (name === "br") {
        rendered += "\n";
      } else {
        rendered += renderNodes(children);
        if (BLOCK_ELEMENTS.has(name.toLowerCase())) rendered += "\n";
      }
    }
  }
  return rendered;
}

function findFirstElement(nodes: unknown[], names: ReadonlySet<string>): unknown[] | null {
  for (const rawNode of nodes) {
    const node = asRecord(rawNode);
    for (const [name, children] of Object.entries(node)) {
      if (name === ":@" || name === "#text" || !Array.isArray(children)) continue;
      if (names.has(name.toLowerCase())) return children;
      const nested = findFirstElement(children, names);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function findAllElements(nodes: unknown[], wantedName: string): unknown[][] {
  const found: unknown[][] = [];
  for (const rawNode of nodes) {
    const node = asRecord(rawNode);
    for (const [name, children] of Object.entries(node)) {
      if (name === ":@" || name === "#text" || !Array.isArray(children)) continue;
      if (name.toLowerCase() === wantedName.toLowerCase()) found.push(children);
      found.push(...findAllElements(children, wantedName));
    }
  }
  return found;
}

function directElements(nodes: unknown[], wantedName: string): unknown[][] {
  const found: unknown[][] = [];
  for (const rawNode of nodes) {
    const node = asRecord(rawNode);
    for (const [name, children] of Object.entries(node)) {
      if (name.toLowerCase() === wantedName.toLowerCase() && Array.isArray(children)) found.push(children);
    }
  }
  return found;
}

function normalizeRenderedText(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[\t\f\v ]+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

function rejectXmlDeclarations(source: string, label: string): void {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(source)) {
    throw new PublicationExtractionError("CONTENT_INVALID", `${label} contains a forbidden DTD or entity declaration`);
  }
}

function validateXml(source: string, label: string): void {
  const validation = XMLValidator.validate(source, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new PublicationExtractionError("CONTENT_INVALID", `${label} is not valid XML: ${validation.err.msg}`);
  }
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new PublicationExtractionError("CONTENT_INVALID", `${label} is not valid UTF-8`, { cause: error });
  }
}

function normalizeArchivePath(value: string): string {
  if (value.includes("\\") || value.includes("\0") || value.startsWith("/")) {
    throw new PublicationExtractionError("ARCHIVE_INVALID", `Unsafe ZIP entry path: ${value}`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new PublicationExtractionError("ARCHIVE_INVALID", `Unsafe ZIP entry path: ${value}`);
  }
  return normalized;
}

function resolveArchivePath(basePath: string, href: string): string {
  const encodedPath = href.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(encodedPath);
  } catch (error) {
    throw new PublicationExtractionError("CONTENT_INVALID", `Invalid EPUB manifest href: ${href}`, { cause: error });
  }
  return normalizeArchivePath(path.posix.join(path.posix.dirname(basePath), decodedPath));
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function first(value: unknown): Record<string, unknown> {
  return asRecord(Array.isArray(value) ? value[0] : value);
}

function attribute(value: Record<string, unknown>, name: string): string | undefined {
  const raw = value[`@${name}`];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function requiredAttribute(value: Record<string, unknown>, name: string, label: string): string {
  const result = attribute(value, name);
  if (result === undefined) throw new PublicationExtractionError("CONTENT_INVALID", `${label} is missing`);
  return result;
}

function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number") return String(value);
  const text = asRecord(value)["#text"];
  return typeof text === "string" ? text.trim() || undefined : undefined;
}

function firstText(value: unknown): string | undefined {
  return textValue(Array.isArray(value) ? value[0] : value);
}

function formatFb2Author(author: Record<string, unknown>): string | undefined {
  const nickname = textValue(author.nickname);
  const parts = [textValue(author["first-name"]), textValue(author["middle-name"]), textValue(author["last-name"])].filter(isString);
  return parts.length > 0 ? parts.join(" ") : nickname;
}

function xmpText(metadata: { get(name: string): unknown } | null | undefined, name: string): string | undefined {
  if (metadata === null || metadata === undefined) return undefined;
  const value = metadata.get(name);
  if (Array.isArray(value)) return value.map(textValue).filter(isString).join(", ") || undefined;
  return textValue(value);
}

function isNamedError(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === name;
}

function isString(value: string | undefined): value is string {
  return value !== undefined;
}

function assertNonEmpty(publication: ExtractedPublication): ExtractedPublication {
  let characters = 0;
  for (const chapter of publication.chapters) {
    characters += chapter.text.length;
    if (characters > MAX_TEXT_CHARACTERS) {
      throw new PublicationExtractionError("CONTENT_INVALID", `Extracted text exceeds the ${MAX_TEXT_CHARACTERS} character limit`);
    }
  }
  if (publication.chapters.length === 0 || characters === 0) {
    throw new PublicationExtractionError("EMPTY_PUBLICATION", "Publication contains no extractable text");
  }
  return publication;
}

function asExtractionError(error: unknown, message: string): PublicationExtractionError {
  return error instanceof PublicationExtractionError
    ? error
    : new PublicationExtractionError("ARCHIVE_INVALID", message, { cause: error });
}
