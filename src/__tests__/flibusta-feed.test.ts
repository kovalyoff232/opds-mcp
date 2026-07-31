import { describe, expect, it, vi } from "vitest";
import { createFlibustaFeedLoader } from "../flibusta-feed.js";
import type { HopRequester } from "../flibusta-network.js";

function requesterFor(response: Response): HopRequester {
  return async () => ({ response, close: async () => undefined });
}

describe("Flibusta feed boundary", () => {
  it("rejects a streamed feed larger than 2 MiB", async () => {
    const response = new Response(new Uint8Array(2 * 1024 * 1024 + 1), {
      headers: { "content-type": "application/atom+xml" },
    });
    const load = createFlibustaFeedLoader({ requestOptions: { requester: requesterFor(response) } });

    await expect(load("https://ru.flibusta.is/opds/search")).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
  });

  it("rejects a non-XML catalog response before parsing it", async () => {
    const response = new Response("not xml", { headers: { "content-type": "text/html; charset=utf-8" } });
    const load = createFlibustaFeedLoader({ requestOptions: { requester: requesterFor(response) } });

    await expect(load("https://ru.flibusta.is/opds/search")).rejects.toMatchObject({ code: "CONTENT_INVALID" });
  });

  it("bounds cached feeds and evicts the oldest entry", async () => {
    const requester = vi.fn(async () => ({
      response: new Response("<feed><title>fixture</title></feed>", {
        headers: { "content-type": "application/atom+xml" },
      }),
      close: async () => undefined,
    }));
    const load = createFlibustaFeedLoader({ requestOptions: { requester }, maxCacheEntries: 1 });

    await load("https://ru.flibusta.is/opds/search?q=one");
    await load("https://ru.flibusta.is/opds/search?q=two");
    await load("https://ru.flibusta.is/opds/search?q=one");

    expect(requester).toHaveBeenCalledTimes(3);
  });
});
