import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalLibrary, LibraryError, type PublicationExtractor } from "../local-library.js";

describe("local library interface", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("imports once, persists, lists, reads and searches chapters", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opds-mcp-library-"));
    roots.push(root);
    const databasePath = path.join(root, "library.sqlite");
    const extractor: PublicationExtractor = async () => ({
      metadata: { title: "Calculus", authors: ["A. Author"] },
      chapters: [
        { position: 0, title: "Limits", text: "A limit describes how a function behaves near a point." },
        { position: 1, title: "Derivatives", text: "The derivative measures instantaneous rate of change." },
      ],
    });
    const source = {
      filePath: path.join(root, "calculus.epub"),
      fileName: "calculus.epub",
      bytes: 123,
      sha256: "a".repeat(64),
      catalogBookId: "101",
      mediaType: "application/epub+zip",
      format: "epub" as const,
    };
    const library = createLocalLibrary({ databasePath, extractor });

    const imported = await library.import(source);
    const duplicate = await library.import(source);

    expect(imported).toMatchObject({ status: "imported", bookId: source.sha256, title: "Calculus", chapterCount: 2 });
    expect(duplicate.status).toBe("already_indexed");
    expect(library.list()).toEqual([
      expect.objectContaining({ bookId: source.sha256, title: "Calculus", authors: ["A. Author"], chapterCount: 2 }),
    ]);
    expect(library.read({ bookId: source.sha256 })).toMatchObject({
      bookId: source.sha256,
      chapters: [
        { position: 0, title: "Limits", characters: 54 },
        { position: 1, title: "Derivatives", characters: 53 },
      ],
    });
    expect(library.read({ bookId: source.sha256, chapter: 1, offset: 4, maxChars: 10 })).toMatchObject({
      chapter: 1,
      offset: 4,
      text: "derivative",
      nextOffset: 14,
    });
    expect(library.search({ query: "derivative", bookId: source.sha256 })).toMatchObject({
      items: [
        expect.objectContaining({
          bookId: source.sha256,
          chapter: 1,
          title: "Derivatives",
          locator: { bookId: source.sha256, chapter: 1, offset: 4 },
        }),
      ],
    });
    library.close();

    const reopened = createLocalLibrary({ databasePath, extractor });
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.search({ query: "instantaneous" }).items).toHaveLength(1);
    reopened.close();
  });

  it("returns stable errors for unknown books and invalid queries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opds-mcp-library-"));
    roots.push(root);
    const library = createLocalLibrary({
      databasePath: path.join(root, "library.sqlite"),
      extractor: async () => ({
        metadata: { title: "x", authors: [] },
        chapters: [{ position: 0, title: "x", text: "x" }],
      }),
    });

    expect(() => library.read({ bookId: "missing" })).toThrow(expect.objectContaining<Partial<LibraryError>>({ code: "BOOK_NOT_FOUND" }));
    expect(() => library.search({ query: " !!! " })).toThrow(expect.objectContaining<Partial<LibraryError>>({ code: "INVALID_INPUT" }));
    library.close();
  });
});
