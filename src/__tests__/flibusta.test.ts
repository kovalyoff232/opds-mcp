import type { FetchedFeed } from "../feed.js";
import { createFlibustaCatalog, FlibustaCatalogError } from "../flibusta.js";
import type { OpdsEntry, OpdsFeed, OpdsLink } from "../types.js";
import { describe, expect, it, vi } from "vitest";

const acquisitionRel = "http://opds-spec.org/acquisition/open-access";

function book(overrides: Partial<OpdsEntry> = {}): OpdsEntry {
  return {
    id: "tag:book:101",
    title: "Математический анализ",
    authors: [{ name: "Г. М. Фихтенгольц" }],
    categories: [],
    language: "ru",
    published: "2003",
    summary: "Учебник по анализу",
    links: [
      { rel: acquisitionRel, href: "https://ru.flibusta.is/b/101/epub", type: "application/epub+zip" },
      { rel: acquisitionRel, href: "https://ru.flibusta.is/b/101/fb2", type: "application/fb2+zip" },
      { rel: acquisitionRel, href: "https://example.com/b/101/pdf", type: "application/pdf" },
    ],
    ...overrides,
  };
}

function loaded(url: string, entries: OpdsEntry[], links: OpdsLink[] = []): FetchedFeed {
  const feed: OpdsFeed = { title: "fixture", links, entries };
  return { feed, finalUrl: url, contentType: "application/atom+xml" };
}

describe("locked Flibusta catalog", () => {
  it("searches titles, hides acquisition URLs and retains supported formats", async () => {
    const feedLoader = vi.fn(async (url: string) => loaded(url, [book()]));
    const catalog = createFlibustaCatalog({
      downloadDir: "/tmp/books",
      feedLoader,
      idGenerator: () => "candidate-1",
    });

    const result = await catalog.search({ title: "математический анализ" });

    expect(new URL(feedLoader.mock.calls[0]![0]).searchParams.get("searchType")).toBe("books");
    expect(result.items).toEqual([
      {
        candidateId: "candidate-1",
        catalogBookId: "101",
        title: "Математический анализ",
        authors: ["Г. М. Фихтенгольц"],
        language: "ru",
        issued: "2003",
        annotation: "Учебник по анализу",
        formats: [
          { format: "epub", mediaType: "application/epub+zip" },
          { format: "fb2", mediaType: "application/fb2+zip" },
        ],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("/b/101/");
  });

  it("resolves an author search through advertised author feeds", async () => {
    const feedLoader = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get("searchType") === "authors") {
        return loaded(url, [
          {
            id: "author:42",
            title: "Фихтенгольц, Г. М.",
            authors: [],
            categories: [],
            links: [{ rel: "related", href: "/opds/author/42", type: "application/atom+xml" }],
          },
        ]);
      }
      return loaded(url, [book()]);
    });
    const catalog = createFlibustaCatalog({ downloadDir: "/tmp/books", feedLoader, idGenerator: () => "candidate-2" });

    const result = await catalog.search({ author: "Фихтенгольц" });

    expect(feedLoader).toHaveBeenCalledTimes(2);
    expect(feedLoader.mock.calls[1]![0]).toBe("https://ru.flibusta.is/opds/author/42");
    expect(result.items[0]?.authors).toEqual(["Г. М. Фихтенгольц"]);
  });

  it("downloads only an advertised retained format", async () => {
    const acquisitionDownloader = vi.fn(async (input) => ({
      status: "downloaded" as const,
      filePath: "/tmp/books/book.epub",
      fileName: "book.epub",
      bytes: 4,
      contentType: input.declaredMediaType,
      sha256: "abcd",
      sourceUrl: input.href,
      catalogBookId: input.catalogBookId,
    }));
    const catalog = createFlibustaCatalog({
      downloadDir: "/tmp/books",
      feedLoader: async (url) => loaded(url, [book()]),
      acquisitionDownloader,
      idGenerator: () => "candidate-3",
    });
    await catalog.search({ title: "математический анализ" });

    await catalog.download({ candidateId: "candidate-3", format: "epub" });

    expect(acquisitionDownloader).toHaveBeenCalledWith(
      expect.objectContaining({
        href: "https://ru.flibusta.is/b/101/epub",
        declaredMediaType: "application/epub+zip",
        catalogBookId: "101",
      }),
    );
    await expect(catalog.download({ candidateId: "candidate-3", format: "pdf" })).rejects.toMatchObject({
      code: "FORMAT_UNAVAILABLE",
    });
  });

  it("expires candidates and never accepts an arbitrary URL", async () => {
    let now = 0;
    const catalog = createFlibustaCatalog({
      downloadDir: "/tmp/books",
      feedLoader: async (url) => loaded(url, [book()]),
      idGenerator: () => "candidate-4",
      candidateTtlMs: 10,
      now: () => now,
    });
    await catalog.search({ title: "математический анализ" });
    now = 10;

    await expect(catalog.download({ candidateId: "candidate-4", format: "epub" })).rejects.toEqual(
      expect.objectContaining<Partial<FlibustaCatalogError>>({ code: "CANDIDATE_EXPIRED" }),
    );
  });

  it("rejects navigation that leaves the locked catalog origin", async () => {
    const catalog = createFlibustaCatalog({
      downloadDir: "/tmp/books",
      feedLoader: async (url) => loaded(url, [book()], [{ rel: "next", href: "https://example.com/opds/page/2" }]),
    });

    await expect(catalog.search({ title: "анализ", maxPages: 2 })).rejects.toMatchObject({
      code: "CATALOG_RESPONSE_INVALID",
    });
  });
});

