import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { extractPublication, type ExtractedPublication } from "./library-extract.js";

const MAX_CHAPTERS = 5_000;
const MAX_TOTAL_CHARACTERS = 20_000_000;
const MAX_READ_CHARACTERS = 20_000;
const MAX_SEARCH_RESULTS = 50;

export type LibraryFormat = "epub" | "fb2" | "pdf";

export type PublicationExtractor = (filePath: string, mediaType: string) => Promise<ExtractedPublication>;

export interface LibraryImportSource {
  filePath: string;
  fileName: string;
  bytes: number;
  sha256: string;
  catalogBookId: string;
  mediaType: string;
  format: LibraryFormat;
  fallbackTitle?: string;
  fallbackAuthors?: string[];
}

export interface LibraryBook {
  bookId: string;
  catalogBookId: string;
  title: string;
  authors: string[];
  format: LibraryFormat;
  mediaType: string;
  fileName: string;
  bytes: number;
  sha256: string;
  chapterCount: number;
  characters: number;
  importedAt: string;
}

export interface LibraryImportResult extends LibraryBook {
  status: "imported" | "already_indexed";
}

export interface LibraryContentsResult {
  bookId: string;
  title: string;
  chapters: Array<{ position: number; title: string; characters: number }>;
}

export interface LibraryReadResult {
  bookId: string;
  title: string;
  chapter: number;
  chapterTitle: string;
  offset: number;
  text: string;
  nextOffset?: number;
}

export interface LibrarySearchResult {
  query: string;
  items: Array<{
    bookId: string;
    bookTitle: string;
    chapter: number;
    title: string;
    snippet: string;
    locator: { bookId: string; chapter: number; offset: number };
  }>;
}

export type LibraryErrorCode =
  | "INVALID_INPUT"
  | "BOOK_NOT_FOUND"
  | "CHAPTER_NOT_FOUND"
  | "EXTRACTION_FAILED"
  | "CONTENT_TOO_LARGE"
  | "LIBRARY_UNAVAILABLE";

export class LibraryError extends Error {
  constructor(
    public readonly code: LibraryErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LibraryError";
  }
}

export interface LocalLibrary {
  import(source: LibraryImportSource): Promise<LibraryImportResult>;
  list(input?: { limit?: number }): LibraryBook[];
  read(input: { bookId: string; chapter?: number; offset?: number; maxChars?: number }): LibraryContentsResult | LibraryReadResult;
  search(input: { query: string; bookId?: string; limit?: number }): LibrarySearchResult;
  close(): void;
}

export interface LocalLibraryOptions {
  databasePath: string;
  extractor?: PublicationExtractor;
  now?: () => Date;
}

interface BookRow {
  id: string;
  catalog_book_id: string;
  title: string;
  authors_json: string;
  format: LibraryFormat;
  media_type: string;
  file_name: string;
  file_path: string;
  bytes: number;
  sha256: string;
  chapter_count: number;
  character_count: number;
  imported_at: string;
}

interface ChapterRow {
  position: number;
  title: string;
  character_count: number;
  text?: string;
}

interface SearchRow {
  book_id: string;
  book_title: string;
  position: number | string;
  chapter_title: string;
  snippet: string;
  chapter_text: string;
}

export function createLocalLibrary(options: LocalLibraryOptions): LocalLibrary {
  const databasePath = path.resolve(options.databasePath);
  mkdirSync(path.dirname(databasePath), { recursive: true });
  let database: Database.Database;
  try {
    database = new Database(databasePath);
    database.pragma("journal_mode = WAL");
    database.pragma("foreign_keys = ON");
    migrate(database);
  } catch (error) {
    throw new LibraryError("LIBRARY_UNAVAILABLE", "Cannot open the local library database", { cause: error });
  }
  const now = options.now ?? (() => new Date());
  const extractor: PublicationExtractor = options.extractor ?? extractPublication;

  const bookById = database.prepare<[string], BookRow>("SELECT * FROM books WHERE id = ?");
  const listBooks = database.prepare<[{ limit: number }], BookRow>(
    "SELECT * FROM books ORDER BY imported_at DESC, title COLLATE NOCASE LIMIT @limit",
  );
  const chapterList = database.prepare<[string], ChapterRow>(
    "SELECT position, title, character_count FROM chapters WHERE book_id = ? ORDER BY position",
  );
  const chapterByPosition = database.prepare<[string, number], ChapterRow>(
    "SELECT position, title, character_count, text FROM chapters WHERE book_id = ? AND position = ?",
  );
  const insertBook = database.prepare<{
    id: string;
    catalogBookId: string;
    title: string;
    authorsJson: string;
    format: LibraryFormat;
    mediaType: string;
    fileName: string;
    filePath: string;
    bytes: number;
    sha256: string;
    chapterCount: number;
    characterCount: number;
    importedAt: string;
  }>(`
    INSERT INTO books (
      id, catalog_book_id, title, authors_json, format, media_type,
      file_name, file_path, bytes, sha256, chapter_count, character_count, imported_at
    ) VALUES (
      @id, @catalogBookId, @title, @authorsJson, @format, @mediaType,
      @fileName, @filePath, @bytes, @sha256, @chapterCount, @characterCount, @importedAt
    )
  `);
  const insertChapter = database.prepare<{
    bookId: string;
    position: number;
    title: string;
    text: string;
    characterCount: number;
  }>(`
    INSERT INTO chapters (book_id, position, title, text, character_count)
    VALUES (@bookId, @position, @title, @text, @characterCount)
  `);
  const insertSearch = database.prepare<{ bookId: string; position: number; title: string; text: string }>(`
    INSERT INTO chapter_search (book_id, position, title, text)
    VALUES (@bookId, @position, @title, @text)
  `);

  function rowToBook(row: BookRow): LibraryBook {
    return {
      bookId: row.id,
      catalogBookId: row.catalog_book_id,
      title: row.title,
      authors: parseAuthors(row.authors_json),
      format: row.format,
      mediaType: row.media_type,
      fileName: row.file_name,
      bytes: row.bytes,
      sha256: row.sha256,
      chapterCount: row.chapter_count,
      characters: row.character_count,
      importedAt: row.imported_at,
    };
  }

  const storePublication = database.transaction((source: LibraryImportSource, publication: ExtractedPublication): LibraryBook => {
    const chapters = normalizeChapters(publication.chapters);
    const characters = chapters.reduce((total, chapter) => total + chapter.text.length, 0);
    const title = boundedText(publication.metadata.title ?? source.fallbackTitle ?? source.fileName, 1_000) || source.fileName;
    const authors = (publication.metadata.authors.length > 0 ? publication.metadata.authors : source.fallbackAuthors ?? [])
      .map((author) => boundedText(author, 500))
      .filter(Boolean)
      .slice(0, 50);
    const bookId = source.sha256.toLowerCase();
    insertBook.run({
      id: bookId,
      catalogBookId: source.catalogBookId,
      title,
      authorsJson: JSON.stringify(authors),
      format: source.format,
      mediaType: source.mediaType,
      fileName: source.fileName,
      filePath: path.resolve(source.filePath),
      bytes: source.bytes,
      sha256: bookId,
      chapterCount: chapters.length,
      characterCount: characters,
      importedAt: now().toISOString(),
    });
    for (const chapter of chapters) {
      insertChapter.run({
        bookId,
        position: chapter.position,
        title: chapter.title,
        text: chapter.text,
        characterCount: chapter.text.length,
      });
      insertSearch.run({ bookId, position: chapter.position, title: chapter.title, text: chapter.text });
    }
    const stored = bookById.get(bookId);
    if (stored === undefined) throw new LibraryError("LIBRARY_UNAVAILABLE", "Imported book was not persisted");
    return rowToBook(stored);
  });

  return {
    async import(source) {
      assertImportSource(source);
      const bookId = source.sha256.toLowerCase();
      const existing = bookById.get(bookId);
      if (existing !== undefined) return { status: "already_indexed", ...rowToBook(existing) };
      let publication: ExtractedPublication;
      try {
        publication = await extractor(source.filePath, source.mediaType);
      } catch (error) {
        if (error instanceof LibraryError) throw error;
        throw new LibraryError("EXTRACTION_FAILED", "Cannot extract readable text from the publication", { cause: error });
      }
      try {
        return { status: "imported", ...storePublication(source, publication) };
      } catch (error) {
        if (error instanceof LibraryError) throw error;
        throw new LibraryError("LIBRARY_UNAVAILABLE", "Cannot store the extracted publication", { cause: error });
      }
    },

    list(input = {}) {
      const limit = boundedInteger(input.limit, 100, 1, 500, "limit");
      return listBooks.all({ limit }).map(rowToBook);
    },

    read(input) {
      const book = bookById.get(input.bookId);
      if (book === undefined) throw new LibraryError("BOOK_NOT_FOUND", "Book is not present in the local library");
      if (input.chapter === undefined) {
        return {
          bookId: book.id,
          title: book.title,
          chapters: chapterList.all(book.id).map((chapter) => ({
            position: chapter.position,
            title: chapter.title,
            characters: chapter.character_count,
          })),
        };
      }
      const chapterPosition = boundedInteger(input.chapter, 0, 0, MAX_CHAPTERS - 1, "chapter");
      const chapter = chapterByPosition.get(book.id, chapterPosition);
      if (chapter?.text === undefined) throw new LibraryError("CHAPTER_NOT_FOUND", "Chapter is not present in this book");
      const offset = boundedInteger(input.offset, 0, 0, chapter.text.length, "offset");
      const maxChars = boundedInteger(input.maxChars, 8_000, 1, MAX_READ_CHARACTERS, "maxChars");
      const text = chapter.text.slice(offset, offset + maxChars);
      const end = offset + text.length;
      return {
        bookId: book.id,
        title: book.title,
        chapter: chapter.position,
        chapterTitle: chapter.title,
        offset,
        text,
        ...(end < chapter.text.length ? { nextOffset: end } : {}),
      };
    },

    search(input) {
      const query = ftsQuery(input.query);
      const limit = boundedInteger(input.limit, 10, 1, MAX_SEARCH_RESULTS, "limit");
      if (input.bookId !== undefined && bookById.get(input.bookId) === undefined) {
        throw new LibraryError("BOOK_NOT_FOUND", "Book is not present in the local library");
      }
      const rows = input.bookId === undefined ? searchAll(database, query, limit) : searchBook(database, input.bookId, query, limit);
      return {
        query: input.query.trim(),
        items: rows.map((row) => ({
          bookId: row.book_id,
          bookTitle: row.book_title,
          chapter: Number(row.position),
          title: row.chapter_title,
          snippet: row.snippet,
          locator: { bookId: row.book_id, chapter: Number(row.position), offset: findMatchOffset(row.chapter_text, input.query) },
        })),
      };
    },

    close() {
      database.close();
    },
  };
}

function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY,
      catalog_book_id TEXT NOT NULL,
      title TEXT NOT NULL,
      authors_json TEXT NOT NULL,
      format TEXT NOT NULL,
      media_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      sha256 TEXT NOT NULL UNIQUE,
      chapter_count INTEGER NOT NULL CHECK (chapter_count > 0),
      character_count INTEGER NOT NULL CHECK (character_count > 0),
      imported_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chapters (
      book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      character_count INTEGER NOT NULL CHECK (character_count > 0),
      PRIMARY KEY (book_id, position)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chapter_search USING fts5(
      book_id UNINDEXED,
      position UNINDEXED,
      title,
      text,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
}

function normalizeChapters(chapters: ExtractedPublication["chapters"]): ExtractedPublication["chapters"] {
  if (chapters.length === 0) throw new LibraryError("EXTRACTION_FAILED", "Publication contains no readable chapters");
  if (chapters.length > MAX_CHAPTERS) throw new LibraryError("CONTENT_TOO_LARGE", `Publication exceeds ${MAX_CHAPTERS} chapters`);
  let total = 0;
  const normalized = chapters
    .map((chapter, index) => ({
      position: index,
      title: boundedText(chapter.title, 1_000) || `Chapter ${index + 1}`,
      text: normalizeText(chapter.text),
    }))
    .filter((chapter) => chapter.text.length > 0);
  for (const chapter of normalized) {
    total += chapter.text.length;
    if (total > MAX_TOTAL_CHARACTERS) {
      throw new LibraryError("CONTENT_TOO_LARGE", `Extracted text exceeds ${MAX_TOTAL_CHARACTERS} characters`);
    }
  }
  if (normalized.length === 0) throw new LibraryError("EXTRACTION_FAILED", "Publication contains no readable text");
  return normalized;
}

function assertImportSource(source: LibraryImportSource): void {
  if (!/^[a-f0-9]{64}$/iu.test(source.sha256)) throw new LibraryError("INVALID_INPUT", "sha256 must contain 64 hexadecimal characters");
  if (!Number.isInteger(source.bytes) || source.bytes <= 0) throw new LibraryError("INVALID_INPUT", "bytes must be a positive integer");
  if (source.catalogBookId.trim() === "") throw new LibraryError("INVALID_INPUT", "catalogBookId is required");
}

function parseAuthors(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new LibraryError("INVALID_INPUT", `${name} must be an integer between ${min} and ${max}`);
  }
  return resolved;
}

function boundedText(value: string, max: number): string {
  return value.normalize("NFKC").trim().slice(0, max);
}

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\r\n?/gu, "\n")
    .replace(/[\t ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function ftsQuery(raw: string): string {
  const tokens = queryTokens(raw);
  if (tokens.length === 0) throw new LibraryError("INVALID_INPUT", "query must contain letters or numbers");
  return tokens.map((token) => `"${token.replace(/"/gu, '""')}"*`).join(" AND ");
}

function queryTokens(raw: string): string[] {
  return raw.normalize("NFKC").match(/[\p{L}\p{N}]+/gu)?.slice(0, 16) ?? [];
}

function findMatchOffset(text: string, query: string): number {
  const searchable = text.toLocaleLowerCase();
  let best = Number.POSITIVE_INFINITY;
  for (const token of queryTokens(query)) {
    const offset = searchable.indexOf(token.toLocaleLowerCase());
    if (offset >= 0 && offset < best) best = offset;
  }
  return Number.isFinite(best) ? best : 0;
}

function searchAll(database: Database.Database, query: string, limit: number): SearchRow[] {
  return database
    .prepare<[string, number], SearchRow>(`
      SELECT chapter_search.book_id, books.title AS book_title, chapter_search.position,
             chapter_search.title AS chapter_title,
             snippet(chapter_search, 3, '[', ']', ' … ', 24) AS snippet,
             chapters.text AS chapter_text
      FROM chapter_search
      JOIN books ON books.id = chapter_search.book_id
      JOIN chapters ON chapters.book_id = chapter_search.book_id AND chapters.position = chapter_search.position
      WHERE chapter_search MATCH ?
      ORDER BY bm25(chapter_search), books.title
      LIMIT ?
    `)
    .all(query, limit);
}

function searchBook(database: Database.Database, bookId: string, query: string, limit: number): SearchRow[] {
  return database
    .prepare<[string, string, number], SearchRow>(`
      SELECT chapter_search.book_id, books.title AS book_title, chapter_search.position,
             chapter_search.title AS chapter_title,
             snippet(chapter_search, 3, '[', ']', ' … ', 24) AS snippet,
             chapters.text AS chapter_text
      FROM chapter_search
      JOIN books ON books.id = chapter_search.book_id
      JOIN chapters ON chapters.book_id = chapter_search.book_id AND chapters.position = chapter_search.position
      WHERE chapter_search MATCH ? AND chapter_search.book_id = ?
      ORDER BY bm25(chapter_search)
      LIMIT ?
    `)
    .all(query, bookId, limit);
}
