import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FLIBUSTA_FORMATS, type FlibustaCatalog } from "./flibusta.js";
import { FlibustaError } from "./flibusta-errors.js";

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

const downloadOutputSchema = z.object({
  status: z.enum(["downloaded", "already_present"]),
  filePath: z.string(),
  fileName: z.string(),
  bytes: z.number().int().nonnegative(),
  contentType: z.string(),
  sha256: z.string(),
  catalogBookId: z.string(),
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
  const code = error instanceof FlibustaError ? error.code : "INTERNAL_ERROR";
  const message = error instanceof Error ? error.message : "Unexpected Flibusta profile error";
  const data = { code, message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
    isError: true,
  };
}

export function registerFlibustaTools(server: McpServer, catalog: FlibustaCatalog): void {
  server.registerTool(
    "flibusta_search",
    {
      title: "Search the locked Flibusta catalog",
      description:
        "Search Flibusta by title and/or author. Returns opaque candidate IDs and supported formats. " +
        "Use flibusta_download with a returned candidateId; raw acquisition URLs are intentionally hidden.",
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
    "flibusta_download",
    {
      title: "Download a retained Flibusta candidate",
      description:
        "Download one format advertised by flibusta_search. Accepts no URL, credentials, or output directory. " +
        "The file is verified and stored under the server-configured download root without overwriting existing content.",
      inputSchema: z.object({
        candidateId: z.string().min(1).max(200),
        format: flibustaFormatSchema,
        suggestedName: z.string().trim().min(1).max(120).optional(),
      }),
      outputSchema: z.union([downloadOutputSchema, errorOutputSchema]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const result = await catalog.download(input);
        return success({
          status: result.status,
          filePath: result.filePath,
          fileName: result.fileName,
          bytes: result.bytes,
          contentType: result.contentType,
          sha256: result.sha256,
          catalogBookId: result.catalogBookId,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}
