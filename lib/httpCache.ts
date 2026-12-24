import { createHash } from "crypto";

/**
 * Compute a quoted weak ETag from a serialized payload string.
 */
export function computeEtag(serialized: string): string {
  const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 24);
  return `W/"${hash}"`;
}

/**
 * Check whether an If-None-Match header matches the given ETag.
 * Handles comma-separated lists, wildcard "*", and weak/strong comparison.
 */
export function etagMatches(
  ifNoneMatch: string | string[] | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  return raw.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || stripWeak(trimmed) === target;
  });
}

/**
 * Send JSON with Cache-Control and ETag support, returning 304 on match.
 */
export function sendCachedJson(
  req: any,
  res: any,
  payload: unknown,
  cacheControl: string,
  precomputed?: { serialized: string; etag: string },
) {
  const serialized = precomputed ? precomputed.serialized : JSON.stringify(payload);
  const etag = precomputed ? precomputed.etag : computeEtag(serialized);
  res.header("Cache-Control", cacheControl);
  res.header("ETag", etag);
  res.header("Vary", "Accept-Encoding");
  if (etagMatches(req?.headers?.["if-none-match"], etag)) {
    return res.code(304).send();
  }
  return res.type("application/json; charset=utf-8").send(serialized);
}
