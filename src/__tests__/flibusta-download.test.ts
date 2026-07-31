import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadFlibustaAcquisition } from "../flibusta-download.js";
import type { HopRequester } from "../flibusta-network.js";

const encoder = new TextEncoder();

function requesterFor(response: Response): HopRequester {
  return async () => ({ response, close: async () => undefined });
}

describe("Flibusta download boundary", () => {
  let downloadDir: string;

  beforeEach(async () => {
    downloadDir = await mkdtemp(path.join(tmpdir(), "opds-mcp-flibusta-"));
  });

  afterEach(async () => {
    await rm(downloadDir, { recursive: true, force: true });
  });

  it("rejects an incompatible response MIME type without creating a file", async () => {
    const response = new Response(encoder.encode("%PDF-1.7\n"), {
      headers: { "content-type": "text/html" },
    });

    await expect(
      downloadFlibustaAcquisition(
        {
          href: "https://ru.flibusta.is/b/101/pdf",
          declaredMediaType: "application/pdf",
          suffix: ".pdf",
          downloadDir,
          suggestedName: "Analysis",
          catalogBookId: "101",
        },
        { requester: requesterFor(response) },
      ),
    ).rejects.toMatchObject({ code: "CONTENT_INVALID" });
    expect(await readdir(downloadDir)).toEqual([]);
  });

  it("removes the partial file when the downloaded signature is invalid", async () => {
    const response = new Response(encoder.encode("definitely not a PDF"), {
      headers: { "content-type": "application/pdf" },
    });

    await expect(
      downloadFlibustaAcquisition(
        {
          href: "https://ru.flibusta.is/b/102/pdf",
          declaredMediaType: "application/pdf",
          suffix: ".pdf",
          downloadDir,
          suggestedName: "Invalid",
          catalogBookId: "102",
        },
        { requester: requesterFor(response) },
      ),
    ).rejects.toMatchObject({ code: "CONTENT_INVALID" });
    expect(await readdir(downloadDir)).toEqual([]);
  });

  it("rejects a streamed book larger than 50 MiB and removes the partial file", async () => {
    let chunkIndex = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        if (chunkIndex === 0) chunk.set(encoder.encode("%PDF-"));
        controller.enqueue(chunk);
        chunkIndex += 1;
        if (chunkIndex === 51) controller.close();
      },
    });
    const response = new Response(body, { headers: { "content-type": "application/pdf" } });

    await expect(
      downloadFlibustaAcquisition(
        {
          href: "https://ru.flibusta.is/b/103/pdf",
          declaredMediaType: "application/pdf",
          suffix: ".pdf",
          downloadDir,
          suggestedName: "Oversized",
          catalogBookId: "103",
        },
        { requester: requesterFor(response) },
      ),
    ).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
    expect(await readdir(downloadDir)).toEqual([]);
  }, 15_000);

  it("reports already_present when the destination has the same hash", async () => {
    const bytes = encoder.encode("%PDF-1.7\nsame book");
    const fileName = "Analysis-104.pdf";
    await writeFile(path.join(downloadDir, fileName), bytes);
    const response = new Response(bytes, { headers: { "content-type": "application/pdf" } });

    const result = await downloadFlibustaAcquisition(
      {
        href: "https://ru.flibusta.is/b/104/pdf",
        declaredMediaType: "application/pdf",
        suffix: ".pdf",
        downloadDir,
        suggestedName: "Analysis",
        catalogBookId: "104",
      },
      { requester: requesterFor(response) },
    );

    expect(result.status).toBe("already_present");
    expect(await readdir(downloadDir)).toEqual([fileName]);
    expect(await readFile(path.join(downloadDir, fileName))).toEqual(Buffer.from(bytes));
  });

  it("preserves an existing destination when downloaded bytes collide", async () => {
    const fileName = "Analysis-105.pdf";
    const existing = encoder.encode("%PDF-1.7\nexisting book");
    await writeFile(path.join(downloadDir, fileName), existing);
    const response = new Response(encoder.encode("%PDF-1.7\ndifferent book"), {
      headers: { "content-type": "application/pdf" },
    });

    await expect(
      downloadFlibustaAcquisition(
        {
          href: "https://ru.flibusta.is/b/105/pdf",
          declaredMediaType: "application/pdf",
          suffix: ".pdf",
          downloadDir,
          suggestedName: "Analysis",
          catalogBookId: "105",
        },
        { requester: requesterFor(response) },
      ),
    ).rejects.toMatchObject({ code: "DESTINATION_COLLISION" });
    expect(await readdir(downloadDir)).toEqual([fileName]);
    expect(await readFile(path.join(downloadDir, fileName))).toEqual(Buffer.from(existing));
  });

  it("rejects an existing destination larger than 50 MiB without hashing it into memory", async () => {
    const fileName = "Analysis-106.pdf";
    const finalPath = path.join(downloadDir, fileName);
    await writeFile(finalPath, encoder.encode("%PDF-1.7\n"));
    await truncate(finalPath, 50 * 1024 * 1024 + 1);
    const response = new Response(encoder.encode("%PDF-1.7\nnew book"), {
      headers: { "content-type": "application/pdf" },
    });

    await expect(
      downloadFlibustaAcquisition(
        {
          href: "https://ru.flibusta.is/b/106/pdf",
          declaredMediaType: "application/pdf",
          suffix: ".pdf",
          downloadDir,
          suggestedName: "Analysis",
          catalogBookId: "106",
        },
        { requester: requesterFor(response) },
      ),
    ).rejects.toMatchObject({
      code: "DESTINATION_COLLISION",
      message: "Existing destination exceeds the 52428800 byte limit",
    });
    expect(await readdir(downloadDir)).toEqual([fileName]);
  }, 15_000);
});
