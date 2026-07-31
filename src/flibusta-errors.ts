export type FlibustaErrorCode =
  | "INVALID_INPUT"
  | "CANDIDATE_EXPIRED"
  | "FORMAT_UNAVAILABLE"
  | "CATALOG_RESPONSE_INVALID"
  | "CATALOG_UNAVAILABLE"
  | "REDIRECT_REJECTED"
  | "BODY_TOO_LARGE"
  | "CONTENT_INVALID"
  | "DESTINATION_COLLISION"
  | "FILESYSTEM_DENIED";

export class FlibustaError extends Error {
  constructor(
    public readonly code: FlibustaErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FlibustaError";
  }
}

