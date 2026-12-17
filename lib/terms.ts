/**
 * Terms and Conditions acceptance tracking.
 *
 * The wallet sends the version of the Terms the user accepted (a date such as
 * "2026-12-17"). The server stores that version and the time of acceptance on
 * the user record, and returns both from /me so the wallet can ask existing
 * users to accept an updated version.
 *
 * Accounts created before this existed have no saved version. /me returns an
 * empty string for them, which the wallet treats as "not yet accepted".
 */

export const TERMS_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Returns the version if it is a valid YYYY-MM-DD string, otherwise null. */
export function normalizeTermsVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!TERMS_VERSION_PATTERN.test(v)) return null;
  const [y, m, d] = v.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  )
    return null;
  return v;
}

/**
 * Records acceptance on a user object. The time is always set by the server.
 * Returns false and changes nothing if the version is not valid.
 */
export function recordTermsAcceptance(
  user: Record<string, any>,
  version: unknown,
  now: Date = new Date(),
): boolean {
  const v = normalizeTermsVersion(version);
  if (!v) return false;
  user.termsVersion = v;
  user.termsAcceptedAt = now.toISOString();
  return true;
}

/** Fields added to /me so the key is always present on an updated server. */
export function termsFieldsForResponse(user: Record<string, any>) {
  return {
    termsVersion:
      typeof user?.termsVersion === "string" ? user.termsVersion : "",
    termsAcceptedAt:
      typeof user?.termsAcceptedAt === "string" ? user.termsAcceptedAt : "",
  };
}
