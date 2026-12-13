import { request as httpsRequest } from "node:https";

/**
 * Lightning addresses on DGEN's own domain (name@dgentech.io).
 *
 * Breez runs the LNURL server; this forwards the three LNURL paths to it the
 * way Breez's "reverse proxy" option asks:
 * - paths forwarded unchanged, responses never cached,
 * - Host set to our domain (lowercase), not breez.tips,
 * - X-Breez-Reverse-Proxy-Shared-Secret set to the secret Breez issued,
 * - X-Forwarded-For replaced with the visitor's IP only.
 *
 * dgentech.io sends /.well-known/lnurlp/*, /lnurlp/* and /lnurlpay/* here as
 * /ln-proxy/... (Netlify proxy rule in dgen-ui's netlify.toml).
 *
 * Env: LNURL_PUBLIC_DOMAIN (e.g. dgentech.io), BREEZ_LNURL_PROXY_SECRET.
 * Without both, every request answers 503 and nothing is forwarded.
 */

const UPSTREAM_HOST = "breez.tips";
const TIMEOUT_MS = 10_000;
const MAX_BODY = 64 * 1024;

/** Only the three LNURL path families, with plain URL characters. */
const ALLOWED = /^\/(\.well-known\/lnurlp|lnurlp|lnurlpay)\/[A-Za-z0-9._~\-/]{1,300}$/;
const QUERY_OK = /^[A-Za-z0-9._~\-=&%+]*$/;

export function upstreamPath(rawUrl: string): string | null {
  const after = rawUrl.replace(/^\/ln-proxy/, "");
  const [path, query = ""] = after.split("?", 2);
  if (!ALLOWED.test(path) || path.includes("..")) return null;
  if (query.length > 2000 || !QUERY_OK.test(query)) return null;
  return query ? `${path}?${query}` : path;
}

/** Visitor IP as Netlify reports it; the first X-Forwarded-For hop otherwise. */
export function visitorIp(headers: Record<string, unknown>, fallback = ""): string {
  const nf = headers["x-nf-client-connection-ip"];
  const xff = headers["x-forwarded-for"];
  const raw =
    (typeof nf === "string" && nf) ||
    (typeof xff === "string" && xff.split(",")[0]) ||
    fallback;
  const ip = String(raw).trim();
  return /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : "";
}

type Forward = (opts: {
  path: string;
  headers: Record<string, string>;
}) => Promise<{ status: number; contentType: string; body: Buffer }>;

const forwardHttps: Forward = ({ path, headers }) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: UPSTREAM_HOST,
        servername: UPSTREAM_HOST,
        port: 443,
        method: "GET",
        path,
        headers,
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) {
            req.destroy(new Error("upstream body too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode || 502,
            contentType: String(res.headers["content-type"] || "application/json"),
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("upstream timeout")));
    req.on("error", reject);
    req.end();
  });

let forward: Forward = forwardHttps;
/** Tests swap in a fake upstream. */
export const setLnProxyForward = (f: Forward) => {
  forward = f;
};

export async function lnProxy(req: any, res: any) {
  const domain = (process.env.LNURL_PUBLIC_DOMAIN || "").trim().toLowerCase();
  const secret = (process.env.BREEZ_LNURL_PROXY_SECRET || "").trim();
  res.header("Cache-Control", "no-store");
  res.header("Access-Control-Allow-Origin", "*");
  if (!domain || !secret)
    return res.code(503).send({ status: "ERROR", reason: "Lightning address service not set up" });

  const path = upstreamPath(String(req.url || ""));
  if (!path) return res.code(404).send({ status: "ERROR", reason: "Not found" });

  const ip = visitorIp(req.headers || {}, req.ip);
  const headers: Record<string, string> = {
    Host: domain,
    "X-Breez-Reverse-Proxy-Shared-Secret": secret,
    Accept: "application/json",
    "User-Agent": "dgen-lnurl-proxy",
  };
  if (ip) headers["X-Forwarded-For"] = ip;

  try {
    const up = await forward({ path, headers });
    return res
      .code(up.status)
      .header("Content-Type", up.contentType.slice(0, 100))
      .send(up.body);
  } catch {
    return res.code(502).send({ status: "ERROR", reason: "Lightning address service unavailable" });
  }
}
