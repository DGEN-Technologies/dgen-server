/** Hide secret query parameters (webhook tokens) before a URL is logged. */
const SECRET_PARAMS = /([?&](?:token|access_token|secret)=)[^&#]*/gi;

export const redactUrl = (url: string | undefined | null): string =>
  (url || "").replace(SECRET_PARAMS, "$1<redacted>");

export const redactQuery = (query: unknown) => {
  if (!query || typeof query !== "object") return query;
  const out: Record<string, unknown> = {
    ...(query as Record<string, unknown>),
  };
  for (const key of ["token", "access_token", "secret"])
    if (key in out) out[key] = "<redacted>";
  return out;
};
