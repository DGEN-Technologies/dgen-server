/**
 * Resolve Access-Control-Allow-Origin for public static asset endpoints.
 * Fails closed in production when CORS_ALLOWED_ORIGINS is unset, matching lib/app.ts.
 */
export function resolvePublicCorsOrigin(
  origin: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const configured = (env.CORS_ALLOWED_ORIGINS || "").trim();
  if (!configured) {
    return env.NODE_ENV === "production" ? null : "*";
  }
  if (configured === "*") {
    return "*";
  }
  if (!origin) return null;
  const allowedList = configured
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return allowedList.includes(origin) ? origin : null;
}
