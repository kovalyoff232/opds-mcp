import { describe, expect, it, vi } from "vitest";
import { createPublicAddressResolver, pinnedLookupResult, withFlibustaResponse } from "../flibusta-network.js";

describe("Flibusta network boundary", () => {
  it("returns an address array when Undici requests lookup with all=true", () => {
    const pinned = { address: "93.184.216.34", family: 4 as const };

    expect(pinnedLookupResult(pinned, true)).toEqual([pinned]);
    expect(pinnedLookupResult(pinned, false)).toEqual(pinned);
  });

  it("rejects a DNS answer set when any address is private", async () => {
    const resolve = createPublicAddressResolver(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);

    await expect(resolve("ru.flibusta.is")).rejects.toMatchObject({ code: "REDIRECT_REJECTED" });
  });

  it("rejects IPv4-mapped private addresses returned by DNS", async () => {
    const resolve = createPublicAddressResolver(async () => [{ address: "::ffff:127.0.0.1", family: 6 }]);

    await expect(resolve("ru.flibusta.is")).rejects.toMatchObject({ code: "REDIRECT_REJECTED" });
  });

  it("stops before following a redirect outside the locked origin", async () => {
    const close = vi.fn(async () => undefined);
    const requester = vi.fn(async () => ({
      response: new Response(null, {
        status: 302,
        headers: { location: "https://example.com/opds/escaped" },
      }),
      close,
    }));

    await expect(
      withFlibustaResponse(
        "https://ru.flibusta.is/opds/search",
        "catalog",
        async () => "unreachable",
        { requester },
      ),
    ).rejects.toMatchObject({ code: "REDIRECT_REJECTED" });
    expect(requester).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reports a malformed redirect location with a stable code", async () => {
    const requester = vi.fn(async () => ({
      response: new Response(null, { status: 302, headers: { location: "https://[invalid" } }),
      close: async () => undefined,
    }));

    await expect(
      withFlibustaResponse("https://ru.flibusta.is/opds/search", "catalog", async () => "unreachable", { requester }),
    ).rejects.toMatchObject({ code: "REDIRECT_REJECTED" });
  });
});
