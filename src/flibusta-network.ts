import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch } from "undici";
import { FlibustaError } from "./flibusta-errors.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 3;

export type FlibustaRequestPurpose = "catalog" | "acquisition";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface HopResponse {
  response: Response;
  close(): Promise<void>;
}

export interface HopRequestInit {
  redirect: "manual";
  signal: AbortSignal;
  headers?: Readonly<Record<string, string>>;
}

export type HopRequester = (url: URL, init: HopRequestInit) => Promise<HopResponse>;

export interface FlibustaRequestOptions {
  requester?: HopRequester;
  maxRedirects?: number;
  timeoutMs?: number;
  accept?: string;
}

export async function withFlibustaResponse<T>(
  rawUrl: string,
  purpose: FlibustaRequestPurpose,
  consume: (response: Response, finalUrl: URL) => Promise<T>,
  options: FlibustaRequestOptions = {},
): Promise<T> {
  const requester = options.requester ?? createPinnedHopRequester();
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let url = new URL(rawUrl);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    assertFlibustaUrl(url, purpose, redirectCount === 0);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
    let hop: HopResponse;
    try {
      hop = await requester(url, {
        redirect: "manual",
        signal: controller.signal,
        headers: options.accept === undefined ? undefined : { accept: options.accept },
      });
    } catch (error) {
      clearTimeout(timeout);
      throw new FlibustaError("CATALOG_UNAVAILABLE", `Request to ${url.hostname} failed`, { cause: error });
    }

    try {
      const response = hop.response;
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (location === null || redirectCount === maxRedirects) {
          throw new FlibustaError("REDIRECT_REJECTED", "Flibusta returned an invalid or excessive redirect chain");
        }
        await response.body?.cancel();
        try {
          url = new URL(location, url);
        } catch (error) {
          throw new FlibustaError("REDIRECT_REJECTED", "Flibusta returned an invalid redirect location", { cause: error });
        }
        continue;
      }
      if (!response.ok) {
        throw new FlibustaError("CATALOG_UNAVAILABLE", `Flibusta request failed with HTTP ${response.status}`);
      }
      return await consume(response, url);
    } finally {
      clearTimeout(timeout);
      await hop.close();
    }
  }

  throw new FlibustaError("REDIRECT_REJECTED", "Flibusta redirect limit was exceeded");
}

export function createPinnedHopRequester(resolver: AddressResolver = resolvePublicAddresses): HopRequester {
  return async (url, init) => {
    const addresses = await resolver(url.hostname);
    if (addresses.length === 0) {
      throw new FlibustaError("CATALOG_UNAVAILABLE", `No public address resolved for ${url.hostname}`);
    }
    const pinned = addresses[0]!;
    const dispatcher = new Agent({
      connect: {
        lookup: (_hostname, lookupOptions, callback) => {
          const result = pinnedLookupResult(pinned, lookupOptions.all === true);
          if (Array.isArray(result)) {
            callback(null, result);
            return;
          }
          callback(null, result.address, result.family);
        },
      },
    });
    try {
      const response = await undiciFetch(url, {
        redirect: init.redirect,
        signal: init.signal,
        headers: init.headers,
        dispatcher,
      });
      return {
        response: response as unknown as Response,
        close: () => dispatcher.close(),
      };
    } catch (error) {
      await dispatcher.close();
      throw error;
    }
  };
}

export function pinnedLookupResult(pinned: ResolvedAddress, all: boolean): ResolvedAddress | ResolvedAddress[] {
  return all ? [pinned] : pinned;
}

export function createPublicAddressResolver(resolveAddresses: AddressResolver): AddressResolver {
  return async (hostname) => {
    const literalFamily = isIP(hostname);
    if (literalFamily !== 0) {
      return isPublicAddress(hostname) ? [{ address: hostname, family: literalFamily as 4 | 6 }] : [];
    }
    const addresses = await resolveAddresses(hostname);
    if (addresses.some((address) => !isPublicAddress(address.address))) {
      throw new FlibustaError("REDIRECT_REJECTED", `Host ${hostname} resolved to a non-public address`);
    }
    return addresses;
  };
}

export const resolvePublicAddresses = createPublicAddressResolver(async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((result) => ({ address: result.address, family: result.family as 4 | 6 }));
});

export function isPublicAddress(rawAddress: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(rawAddress);
  } catch {
    return false;
  }
  if (parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
    parsed = parsed.toIPv4Address();
  }
  return parsed.range() === "unicast";
}

export function assertFlibustaUrl(url: URL, purpose: FlibustaRequestPurpose, initial: boolean): void {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || (url.port !== "" && url.port !== "443")) {
    throw new FlibustaError("REDIRECT_REJECTED", "Flibusta requests require HTTPS on port 443 without credentials");
  }
  const allowedCatalogHost = url.hostname === "ru.flibusta.is" || url.hostname === "flibusta.is";
  const allowedAcquisitionHost = allowedCatalogHost || url.hostname === "staticru.flibusta.is";
  if (purpose === "catalog") {
    if (!allowedCatalogHost || !url.pathname.startsWith("/opds/")) {
      throw new FlibustaError("REDIRECT_REJECTED", "Catalog request escaped the locked Flibusta OPDS origins");
    }
    return;
  }
  if (!allowedAcquisitionHost || (initial && !/^\/b\/\d+\//u.test(url.pathname))) {
    throw new FlibustaError("REDIRECT_REJECTED", "Acquisition request escaped the locked Flibusta origins");
  }
}

export async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new FlibustaError("BODY_TOO_LARGE", `Response exceeds the ${maxBytes} byte limit`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new FlibustaError("BODY_TOO_LARGE", `Response exceeds the ${maxBytes} byte limit`);
    }
    chunks.push(part.value);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
