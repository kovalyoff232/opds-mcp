import { randomUUID } from "node:crypto";
import path from "node:path";
import { downloadFlibustaAcquisition, type VerifiedDownload } from "./flibusta-download.js";
import type { FetchedFeed } from "./feed.js";
import { createFlibustaFeedLoader } from "./flibusta-feed.js";
import { FlibustaError } from "./flibusta-errors.js";
import type { OpdsEntry, OpdsLink } from "./types.js";

const DEFAULT_BASE_URL = "https://ru.flibusta.is";
const DEFAULT_CANDIDATE_TTL_MS = 15 * 60 * 1_000;
const DEFAULT_MAX_CANDIDATES = 500;
const MAX_AUTHOR_MATCHES = 3;

export const FLIBUSTA_FORMATS = ["epub", "fb2", "pdf"] as const;
export type FlibustaFormat = (typeof FLIBUSTA_FORMATS)[number];

const SUPPORTED_MEDIA_TYPES: Readonly<Record<string, Readonly<{ format: FlibustaFormat; suffix: string }>>> = {
  "application/epub+zip": { format: "epub", suffix: ".epub" },
  "application/fb2+zip": { format: "fb2", suffix: ".fb2.zip" },
  "application/pdf": { format: "pdf", suffix: ".pdf" },
};

export interface FlibustaBookFormat {
  format: FlibustaFormat;
  mediaType: string;
}

export interface FlibustaBookCandidate {
  candidateId: string;
  catalogBookId: string;
  title: string;
  authors: string[];
  language?: string;
  issued?: string;
  annotation?: string;
  formats: FlibustaBookFormat[];
}

export interface FlibustaSearchInput {
  title?: string;
  author?: string;
  limit?: number;
  maxPages?: number;
}

export interface FlibustaSearchResult {
  request: Readonly<{ title?: string; author?: string }>;
  items: FlibustaBookCandidate[];
  truncated: boolean;
}

export interface FlibustaDownloadInput {
  candidateId: string;
  format: FlibustaFormat;
  suggestedName?: string;
}

export interface FlibustaDownloadedBook extends VerifiedDownload {
  title: string;
  authors: string[];
  format: FlibustaFormat;
}

export interface FlibustaCatalog {
  search(input: FlibustaSearchInput): Promise<FlibustaSearchResult>;
  download(input: FlibustaDownloadInput): Promise<FlibustaDownloadedBook>;
}

export { FlibustaError as FlibustaCatalogError } from "./flibusta-errors.js";

interface RetainedFormat extends FlibustaBookFormat {
  href: string;
  suffix: string;
}

interface RetainedCandidate {
  candidate: FlibustaBookCandidate;
  formats: Map<FlibustaFormat, RetainedFormat>;
  expiresAt: number;
}

export interface FlibustaCatalogOptions {
  baseUrl?: string;
  downloadDir: string;
  feedLoader?: (url: string) => Promise<FetchedFeed>;
  acquisitionDownloader?: (input: {
    href: string;
    declaredMediaType: string;
    suffix: string;
    downloadDir: string;
    suggestedName: string;
    catalogBookId: string;
  }) => Promise<VerifiedDownload>;
  now?: () => number;
  idGenerator?: () => string;
  candidateTtlMs?: number;
  maxCandidates?: number;
}

export function createFlibustaCatalog(options: FlibustaCatalogOptions): FlibustaCatalog {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const loadFeed = options.feedLoader ?? createFlibustaFeedLoader();
  const acquire = options.acquisitionDownloader ?? downloadFlibustaAcquisition;
  const now = options.now ?? Date.now;
  const idGenerator = options.idGenerator ?? randomUUID;
  const candidateTtlMs = options.candidateTtlMs ?? DEFAULT_CANDIDATE_TTL_MS;
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const retained = new Map<string, RetainedCandidate>();

  async function collectPages(initialUrl: string, maxPages: number): Promise<Readonly<{ entries: OpdsEntry[]; truncated: boolean }>> {
    const entries: OpdsEntry[] = [];
    let url: string | undefined = initialUrl;
    let pages = 0;
    while (url !== undefined && pages < maxPages) {
      assertCatalogUrl(url, baseUrl);
      const loaded = await loadFeed(url);
      assertCatalogUrl(loaded.finalUrl, baseUrl);
      entries.push(...loaded.feed.entries);
      pages += 1;
      const next = loaded.feed.links.find((link) => link.rel === "next")?.href;
      url = next === undefined ? undefined : new URL(next, loaded.finalUrl).toString();
    }
    return { entries, truncated: url !== undefined };
  }

  async function titleEntries(title: string, maxPages: number) {
    return collectPages(searchUrl(baseUrl, "books", title), maxPages);
  }

  async function authorEntries(author: string, maxPages: number) {
    const authorSearch = await collectPages(searchUrl(baseUrl, "authors", author), 1);
    const authorLinks = authorSearch.entries
      .flatMap((entry) => entry.links)
      .filter(isAuthorCatalogLink)
      .filter((link, index, links) => links.findIndex((other) => other.href === link.href) === index)
      .slice(0, MAX_AUTHOR_MATCHES);
    const books: OpdsEntry[] = [];
    let truncated = authorSearch.truncated || authorLinks.length === MAX_AUTHOR_MATCHES;
    for (const link of authorLinks) {
      const result = await collectPages(new URL(link.href, baseUrl).toString(), maxPages);
      books.push(...result.entries);
      truncated ||= result.truncated;
    }
    return { entries: books, truncated };
  }

  function remember(entries: OpdsEntry[], limit: number): FlibustaBookCandidate[] {
    pruneExpired(retained, now());
    const candidates: FlibustaBookCandidate[] = [];
    const seenBooks = new Set<string>();
    for (const entry of entries) {
      const formats = supportedFormats(entry.links, baseUrl);
      if (formats.size === 0) continue;
      const catalogBookId = bookId(entry, formats);
      if (seenBooks.has(catalogBookId)) continue;
      seenBooks.add(catalogBookId);
      const candidateId = idGenerator();
      const candidate: FlibustaBookCandidate = {
        candidateId,
        catalogBookId,
        title: boundedText(entry.title, 2_000) || "Untitled",
        authors: entry.authors.map((author) => boundedText(author.name, 500)).filter(Boolean).slice(0, 30),
        ...(entry.language === undefined ? {} : { language: boundedText(entry.language, 50) }),
        ...(entry.published === undefined && entry.updated === undefined
          ? {}
          : { issued: boundedText(entry.published ?? entry.updated ?? "", 100) }),
        ...((entry.summary ?? entry.content) === undefined
          ? {}
          : { annotation: boundedText(stripMarkup(entry.summary ?? entry.content ?? ""), 12_000) }),
        formats: [...formats.values()].map(({ format, mediaType }) => ({ format, mediaType })),
      };
      retained.set(candidateId, { candidate, formats, expiresAt: now() + candidateTtlMs });
      candidates.push(candidate);
      if (candidates.length >= limit) break;
    }
    evictOverflow(retained, maxCandidates);
    return candidates;
  }

  return {
    async search(input) {
      const title = normalizeQuery(input.title, "title", 300);
      const author = normalizeQuery(input.author, "author", 200);
      if (title === undefined && author === undefined) {
        throw new FlibustaError("INVALID_INPUT", "Provide at least one of title or author");
      }
      const limit = boundedInteger(input.limit, 10, 1, 20, "limit");
      const maxPages = boundedInteger(input.maxPages, 1, 1, 2, "maxPages");
      let entries: OpdsEntry[];
      let truncated: boolean;
      if (title !== undefined) {
        const byTitle = await titleEntries(title, maxPages);
        entries = author === undefined ? byTitle.entries : byTitle.entries.filter((entry) => matchesAuthor(entry, author));
        truncated = byTitle.truncated;
        if (author !== undefined && entries.length === 0) {
          const byAuthor = await authorEntries(author, maxPages);
          entries = byAuthor.entries.filter((entry) => matchesTitle(entry, title));
          truncated ||= byAuthor.truncated;
        }
      } else {
        const byAuthor = await authorEntries(author!, maxPages);
        entries = byAuthor.entries;
        truncated = byAuthor.truncated;
      }
      const items = remember(entries, limit);
      return {
        request: { ...(title === undefined ? {} : { title }), ...(author === undefined ? {} : { author }) },
        items,
        truncated: truncated || entries.length > items.length,
      };
    },

    async download(input) {
      pruneExpired(retained, now());
      const retainedCandidate = retained.get(input.candidateId);
      if (retainedCandidate === undefined) {
        throw new FlibustaError("CANDIDATE_EXPIRED", "Candidate expired or is unknown; run flibusta_search again");
      }
      const selected = retainedCandidate.formats.get(input.format);
      if (selected === undefined) {
        throw new FlibustaError("FORMAT_UNAVAILABLE", `Format ${input.format} was not advertised for this candidate`);
      }
      const downloaded = await acquire({
        href: selected.href,
        declaredMediaType: selected.mediaType,
        suffix: selected.suffix,
        downloadDir: options.downloadDir,
        suggestedName: input.suggestedName ?? retainedCandidate.candidate.title,
        catalogBookId: retainedCandidate.candidate.catalogBookId,
      });
      return {
        ...downloaded,
        title: retainedCandidate.candidate.title,
        authors: retainedCandidate.candidate.authors,
        format: input.format,
      };
    },
  };
}

function normalizeBaseUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || (url.port !== "" && url.port !== "443")) {
    throw new FlibustaError("INVALID_INPUT", "Flibusta base URL must use HTTPS on port 443 without credentials");
  }
  if (url.hostname !== "ru.flibusta.is" && url.hostname !== "flibusta.is") {
    throw new FlibustaError("INVALID_INPUT", "Flibusta base URL host is not allowlisted");
  }
  return url;
}

function searchUrl(baseUrl: URL, searchType: "books" | "authors", term: string): string {
  const url = new URL("/opds/search", baseUrl);
  url.searchParams.set("searchType", searchType);
  url.searchParams.set("searchTerm", term);
  return url.toString();
}

function assertCatalogUrl(raw: string, baseUrl: URL): void {
  const url = new URL(raw, baseUrl);
  if (url.protocol !== "https:" || url.hostname !== baseUrl.hostname || (url.port !== "" && url.port !== "443")) {
    throw new FlibustaError("CATALOG_RESPONSE_INVALID", "Catalog navigation escaped the locked Flibusta origin");
  }
  if (!url.pathname.startsWith("/opds/")) {
    throw new FlibustaError("CATALOG_RESPONSE_INVALID", "Catalog navigation left the OPDS path");
  }
}

function isAuthorCatalogLink(link: OpdsLink): boolean {
  if (link.rel !== "related" && link.rel !== "subsection" && link.rel !== "alternate") return false;
  try {
    return /^\/opds\/author\/\d+\/?$/u.test(new URL(link.href, DEFAULT_BASE_URL).pathname);
  } catch {
    return false;
  }
}

function supportedFormats(links: OpdsLink[], baseUrl: URL): Map<FlibustaFormat, RetainedFormat> {
  const formats = new Map<FlibustaFormat, RetainedFormat>();
  for (const link of links) {
    if (!link.rel.startsWith("http://opds-spec.org/acquisition")) continue;
    const mediaType = link.type?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType === undefined) continue;
    const supported = SUPPORTED_MEDIA_TYPES[mediaType];
    if (supported === undefined) continue;
    let url: URL;
    try {
      url = new URL(link.href, baseUrl);
    } catch {
      continue;
    }
    if (!isAllowedAcquisitionUrl(url)) continue;
    formats.set(supported.format, { ...supported, mediaType, href: url.toString() });
  }
  return formats;
}

function isAllowedAcquisitionUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    (url.port === "" || url.port === "443") &&
    (url.hostname === "ru.flibusta.is" || url.hostname === "flibusta.is" || url.hostname === "staticru.flibusta.is") &&
    /^\/b\/\d+\//u.test(url.pathname)
  );
}

function bookId(entry: OpdsEntry, formats: Map<FlibustaFormat, RetainedFormat>): string {
  for (const format of formats.values()) {
    const match = /^\/b\/(\d+)\//u.exec(new URL(format.href).pathname);
    if (match?.[1]) return match[1];
  }
  const id = boundedText(entry.id, 500);
  if (id !== "") return id;
  throw new FlibustaError("CATALOG_RESPONSE_INVALID", "Book entry has no usable identity");
}

function normalizeQuery(value: string | undefined, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (normalized.length < 2 || normalized.length > max) {
    throw new FlibustaError("INVALID_INPUT", `${name} must contain between 2 and ${max} characters`);
  }
  return normalized;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new FlibustaError("INVALID_INPUT", `${name} must be an integer between ${min} and ${max}`);
  }
  return resolved;
}

function searchable(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function matchesAuthor(entry: OpdsEntry, author: string): boolean {
  const expected = searchable(author);
  return entry.authors.some((candidate) => searchable(candidate.name).includes(expected));
}

function matchesTitle(entry: OpdsEntry, title: string): boolean {
  const expectedTokens = searchable(title).split(" ").filter(Boolean);
  const actual = searchable(entry.title);
  return expectedTokens.every((token) => actual.includes(token));
}

function stripMarkup(value: string): string {
  return value.replace(/<[^>]*>/gu, " ").replace(/&nbsp;|&#160;/gu, " ").replace(/\s+/gu, " ").trim();
}

function boundedText(value: string, max: number): string {
  return value.trim().slice(0, max);
}

function pruneExpired(candidates: Map<string, RetainedCandidate>, at: number): void {
  for (const [id, candidate] of candidates) {
    if (candidate.expiresAt <= at) candidates.delete(id);
  }
}

function evictOverflow(candidates: Map<string, RetainedCandidate>, max: number): void {
  if (candidates.size <= max) return;
  const ordered = [...candidates.entries()].sort((left, right) => left[1].expiresAt - right[1].expiresAt);
  for (const [id] of ordered.slice(0, candidates.size - max)) candidates.delete(id);
}
