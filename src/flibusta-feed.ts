import { parseAtomFeed } from "./parsers/atom.js";
import type { FetchedFeed } from "./feed.js";
import type { OpdsFeed } from "./types.js";
import { FlibustaError } from "./flibusta-errors.js";
import { readBoundedBody, withFlibustaResponse, type FlibustaRequestOptions } from "./flibusta-network.js";

const MAX_FEED_BYTES = 2 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_MAX_CACHE_ENTRIES = 32;

export function createFlibustaFeedLoader(options: {
  requestOptions?: FlibustaRequestOptions;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
} = {}): (url: string) => Promise<FetchedFeed> {
  const cache = new Map<string, { expiresAt: number; value: FetchedFeed }>();
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
  return async (url) => {
    const cached = cache.get(url);
    if (cached !== undefined && cached.expiresAt > now()) return cached.value;
    if (cached !== undefined) cache.delete(url);
    const value = await withFlibustaResponse(
      url,
      "catalog",
      async (response, finalUrl) => {
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.toLowerCase().includes("xml")) {
          throw new FlibustaError("CONTENT_INVALID", "Flibusta OPDS returned a non-XML response");
        }
        const bytes = await readBoundedBody(response, MAX_FEED_BYTES);
        let xml: string;
        try {
          xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch (error) {
          throw new FlibustaError("CONTENT_INVALID", "Flibusta OPDS returned invalid UTF-8", { cause: error });
        }
        const feed = resolveFeedLinks(parseAtomFeed(xml), finalUrl.toString());
        return { feed, finalUrl: finalUrl.toString(), contentType };
      },
      { ...options.requestOptions, accept: "application/atom+xml,application/xml;q=0.9" },
    );
    if (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(url, { expiresAt: now() + cacheTtlMs, value });
    return value;
  };
}

function resolveFeedLinks(feed: OpdsFeed, baseUrl: string): OpdsFeed {
  const resolve = (href: string): string => new URL(href, baseUrl).toString();
  return {
    ...feed,
    links: feed.links.map((link) => ({ ...link, href: resolve(link.href) })),
    entries: feed.entries.map((entry) => ({
      ...entry,
      links: entry.links.map((link) => ({ ...link, href: resolve(link.href) })),
    })),
  };
}
