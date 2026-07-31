import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { FlibustaError } from "./flibusta-errors.js";
import { withFlibustaResponse, type FlibustaRequestOptions } from "./flibusta-network.js";

const MAX_BOOK_BYTES = 50 * 1024 * 1024;

export interface VerifiedDownload {
  status: "downloaded" | "already_present";
  filePath: string;
  fileName: string;
  bytes: number;
  contentType: string;
  sha256: string;
  sourceUrl: string;
  catalogBookId: string;
}

export async function downloadFlibustaAcquisition(input: {
  href: string;
  declaredMediaType: string;
  suffix: string;
  downloadDir: string;
  suggestedName: string;
  catalogBookId: string;
}, requestOptions: FlibustaRequestOptions = {}): Promise<VerifiedDownload> {
  return withFlibustaResponse(
    input.href,
    "acquisition",
    async (response, finalUrl) => {
      validateResponseType(response, input.declaredMediaType);
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BOOK_BYTES) {
        throw new FlibustaError("BODY_TOO_LARGE", `Book exceeds the ${MAX_BOOK_BYTES} byte limit`);
      }
      const root = path.resolve(input.downloadDir);
      await mkdir(root, { recursive: true });
      const basename = sanitizeBasename(input.suggestedName) || `book-${input.catalogBookId}`;
      const fileName = `${basename}-${input.catalogBookId}${input.suffix}`;
      const finalPath = path.join(root, fileName);
      assertContained(root, finalPath);
      const partPath = path.join(root, `.${fileName}.${randomUUID()}.part`);
      const handle = await open(partPath, "wx", 0o600).catch((error: unknown) => {
        throw new FlibustaError("FILESYSTEM_DENIED", "Cannot create a temporary download file", { cause: error });
      });
      const hash = createHash("sha256");
      const signature = new Uint8Array(8);
      let signatureLength = 0;
      let bytes = 0;
      try {
        const reader = response.body?.getReader();
        if (reader === undefined) throw new FlibustaError("CONTENT_INVALID", "Flibusta returned an empty body");
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > MAX_BOOK_BYTES) {
            await reader.cancel();
            throw new FlibustaError("BODY_TOO_LARGE", `Book exceeds the ${MAX_BOOK_BYTES} byte limit`);
          }
          if (signatureLength < signature.byteLength) {
            const count = Math.min(signature.byteLength - signatureLength, part.value.byteLength);
            signature.set(part.value.subarray(0, count), signatureLength);
            signatureLength += count;
          }
          hash.update(part.value);
          await writeAll(handle, part.value);
        }
        if (bytes === 0) throw new FlibustaError("CONTENT_INVALID", "Flibusta returned an empty book");
        validateSignature(signature.subarray(0, signatureLength), input.declaredMediaType);
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(partPath, { force: true }).catch(() => undefined);
        throw error;
      }
      await handle.close();
      const sha256 = hash.digest("hex");
      const status = await finalizeWithoutClobber(partPath, finalPath, sha256);
      return {
        status,
        filePath: finalPath,
        fileName,
        bytes,
        contentType: input.declaredMediaType,
        sha256,
        sourceUrl: finalUrl.toString(),
        catalogBookId: input.catalogBookId,
      };
    },
    { ...requestOptions, timeoutMs: requestOptions.timeoutMs ?? 60_000, accept: input.declaredMediaType },
  );
}

function sanitizeBasename(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/_{2,}/gu, "_")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 100);
}

function assertContained(root: string, target: string): void {
  if (path.dirname(target) !== root) {
    throw new FlibustaError("FILESYSTEM_DENIED", "Download path escaped the configured root");
  }
}

function validateResponseType(response: Response, declaredMediaType: string): void {
  const received = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const compatible =
    received === "" ||
    received === "application/octet-stream" ||
    received === declaredMediaType ||
    (declaredMediaType === "application/fb2+zip" && received === "application/zip");
  if (!compatible) throw new FlibustaError("CONTENT_INVALID", `Unexpected response content type ${received || "unknown"}`);
}

function validateSignature(bytes: Uint8Array, mediaType: string): void {
  const zip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  const pdf =
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d;
  if ((mediaType === "application/pdf" && !pdf) || (mediaType !== "application/pdf" && !zip)) {
    throw new FlibustaError("CONTENT_INVALID", "Downloaded bytes do not match the advertised format");
  }
}

async function finalizeWithoutClobber(partPath: string, finalPath: string, sha256: string): Promise<"downloaded" | "already_present"> {
  try {
    await link(partPath, finalPath);
    await rm(partPath, { force: true });
    return "downloaded";
  } catch (error) {
    if (!isCode(error, "EEXIST") && !isCode(error, "EPERM") && !isCode(error, "ENOTSUP")) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw new FlibustaError("FILESYSTEM_DENIED", "Cannot finalize the downloaded book", { cause: error });
    }
    if (isCode(error, "EPERM") || isCode(error, "ENOTSUP")) {
      try {
        await copyFile(partPath, finalPath, fsConstants.COPYFILE_EXCL);
        await rm(partPath, { force: true });
        return "downloaded";
      } catch (copyError) {
        if (!isCode(copyError, "EEXIST")) {
          await rm(partPath, { force: true }).catch(() => undefined);
          throw new FlibustaError("FILESYSTEM_DENIED", "Cannot finalize the downloaded book", { cause: copyError });
        }
      }
    }
    let existingHash: string;
    try {
      existingHash = await hashExistingFile(finalPath);
    } finally {
      await rm(partPath, { force: true });
    }
    if (existingHash === sha256) return "already_present";
    throw new FlibustaError("DESTINATION_COLLISION", "A different file already exists at the destination");
  }
}

async function hashExistingFile(filePath: string): Promise<string> {
  const pathMetadata = await lstat(filePath).catch((error: unknown) => {
    throw new FlibustaError("FILESYSTEM_DENIED", "Cannot inspect the existing destination", { cause: error });
  });
  if (!pathMetadata.isFile()) {
    throw new FlibustaError("DESTINATION_COLLISION", "Existing destination is not a regular file");
  }
  const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
    throw new FlibustaError("FILESYSTEM_DENIED", "Cannot open the existing destination safely", { cause: error });
  });
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new FlibustaError("DESTINATION_COLLISION", "Existing destination is not a regular file");
    }
    if (metadata.size > MAX_BOOK_BYTES) {
      throw new FlibustaError("DESTINATION_COLLISION", `Existing destination exceeds the ${MAX_BOOK_BYTES} byte limit`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < metadata.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.byteLength, metadata.size - position), position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten === 0) {
      throw new FlibustaError("FILESYSTEM_DENIED", "Writing the temporary download file made no progress");
    }
    offset += bytesWritten;
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}
