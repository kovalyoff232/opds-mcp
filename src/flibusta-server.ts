import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FLIBUSTA_FORMATS, type FlibustaCatalog } from "./flibusta.js";
import { FlibustaError } from "./flibusta-errors.js";
import { LibraryError, type LocalLibrary } from "./local-library.js";

const flibustaFormatSchema = z.enum(FLIBUSTA_FORMATS);

const searchOutputSchema = z.object({
  request: z.object({
    title: z.string().optional(),
    author: z.string().optional(),
  }),
  items: z.array(
    z.object({
      candidateId: z.string(),
      catalogBookId: z.string(),
      title: z.string(),
      authors: z.array(z.string()),
      language: z.string().optional(),
      issued: z.string().optional(),
      annotation: z.string().optional(),
      formats: z.array(
        z.object({
          format: flibustaFormatSchema,
          mediaType: z.string(),
        }),
      ),
    }),
  ),
  truncated: z.boolean(),
});

const libraryBookSchema = z.object({
  bookId: z.string(),
  catalogBookId: z.string(),
  title: z.string(),
  authors: z.array(z.string()),
  format: flibustaFormatSchema,
  mediaType: z.string(),
  fileName: z.string(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
  chapterCount: z.number().int().positive(),
  characters: z.number().int().positive(),
  importedAt: z.string(),
});

const importOutputSchema = libraryBookSchema.extend({ status: z.enum(["imported", "already_indexed"]) });

const contentsOutputSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  chapters: z.array(z.object({ position: z.number().int().nonnegative(), title: z.string(), characters: z.number().int().positive() })),
});

const readOutputSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  chapter: z.number().int().nonnegative(),
  chapterTitle: z.string(),
  offset: z.number().int().nonnegative(),
  text: z.string(),
  nextOffset: z.number().int().positive().optional(),
});

const librarySearchOutputSchema = z.object({
  query: z.string(),
  items: z.array(
    z.object({
      bookId: z.string(),
      bookTitle: z.string(),
      chapter: z.number().int().nonnegative(),
      title: z.string(),
      snippet: z.string(),
      locator: z.object({ bookId: z.string(), chapter: z.number().int().nonnegative(), offset: z.number().int().nonnegative() }),
    }),
  ),
});

const errorOutputSchema = z.object({
  code: z.string(),
  message: z.string(),
});

function success(data: object) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function failure(error: unknown) {
  const code = error instanceof FlibustaError || error instanceof LibraryError ? error.code : "INTERNAL_ERROR";
  const message = error instanceof Error ? error.message : "Unexpected Flibusta profile error";
  const data = { code, message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
    isError: true,
  };
}

export function registerFlibustaTools(server: McpServer, catalog: FlibustaCatalog, library: LocalLibrary): void {
  server.registerTool(
    "flibusta_search",
    {
      title: "Search the locked Flibusta catalog",
      description:
        "Search Flibusta by title and/or author. Returns opaque candidate IDs and supported formats. " +
        "Use library_import with a returned candidateId; raw acquisition URLs are intentionally hidden.",
      inputSchema: z.object({
        title: z.string().trim().min(2).max(300).optional(),
        author: z.string().trim().min(2).max(200).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        maxPages: z.number().int().min(1).max(2).optional(),
      }),
      outputSchema: z.union([searchOutputSchema, errorOutputSchema]),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input) => {
      try {
        return success(await catalog.search(input));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "library_import",
    {
      title: "Import a retained Flibusta candidate into the local library",
      description:
        "Download, verify, extract and index one format advertised by flibusta_search. Accepts no URL, credentials, " +
        "source file path or output directory. Returns a persistent local bookId for reading and full-text search.",
      inputSchema: z.object({
        candidateId: z.string().min(1).max(200),
        format: flibustaFormatSchema,
        suggestedName: z.string().trim().min(1).max(120).optional(),
      }),
      outputSchema: z.union([importOutputSchema, errorOutputSchema]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const result = await catalog.download(input);
        return success(await library.import({
          filePath: result.filePath,
          fileName: result.fileName,
          bytes: result.bytes,
          sha256: result.sha256,
          catalogBookId: result.catalogBookId,
          mediaType: result.contentType,
          format: result.format,
          fallbackTitle: input.suggestedName ?? result.title,
          fallbackAuthors: result.authors,
        }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "library_list",
    {
      title: "List books in the local library",
      description: "List locally imported books with persistent IDs, authors, formats and chapter counts.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }),
      outputSchema: z.union([z.object({ items: z.array(libraryBookSchema) }), errorOutputSchema]),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        return success({ items: library.list(input) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "library_read",
    {
      title: "Read a local book by chapter and character offset",
      description:
        "With only bookId, returns the table of contents. With chapter, returns a bounded text slice and nextOffset.",
      inputSchema: z.object({
        bookId: z.string().min(1).max(200),
        chapter: z.number().int().min(0).max(4_999).optional(),
        offset: z.number().int().min(0).optional(),
        maxChars: z.number().int().min(1).max(20_000).optional(),
      }),
      outputSchema: z.union([contentsOutputSchema, readOutputSchema, errorOutputSchema]),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        return success(library.read(input));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "library_search",
    {
      title: "Search text in the local library",
      description: "Full-text search across all imported books or within one book. Returns snippets and stable locators.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(500),
        bookId: z.string().min(1).max(200).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      outputSchema: z.union([librarySearchOutputSchema, errorOutputSchema]),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        return success(library.search(input));
      } catch (error) {
        return failure(error);
      }
    },
  );
}
