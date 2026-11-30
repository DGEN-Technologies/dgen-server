import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import got from "got";

/**
 * Guards for outbound requests to URLs that come from users (LNURL decode,
 * lightning address lookup). Only https to public IP addresses is allowed.
 * Every DNS answer is checked inside the lookup the HTTP client uses to
 * connect, so the address that is checked is the address that is dialled
 * (no DNS rebinding window). Redirects are followed by hand and every hop is
 * checked again.
 */

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_BYTES = 256 * 1024;
export const DEFAULT_MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".private",
  ".onion",
  ".arpa",
];

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "mint",
  "redis",
]);

/** IPv4 ranges that must never be reached: [network, prefix length]. */
const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

const v4ToInt = (ip: string): number =>
  ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;

const inV4Range = (ip: string, net: string, bits: number): boolean => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) >>> 0 === (v4ToInt(net) & mask) >>> 0;
};

const isBlockedV4 = (ip: string): boolean =>
  BLOCKED_V4.some(([net, bits]) => inV4Range(ip, net, bits));

/** Expand an IPv6 address into 8 16-bit groups. Returns null if invalid. */
const expandV6 = (input: string): number[] | null => {
  let ip = input.toLowerCase();
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);

  // Trailing embedded IPv4 (for example ::ffff:127.0.0.1)
  let tail: number[] = [];
  const lastColon = ip.lastIndexOf(":");
  const maybeV4 = ip.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    if (isIP(maybeV4) !== 4) return null;
    const n = v4ToInt(maybeV4);
    tail = [(n >>> 16) & 0xffff, n & 0xffff];
    ip = `${ip.slice(0, lastColon + 1)}0:0`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) =>
    s === "" ? [] : s.split(":").map((h) => Number.parseInt(h, 16));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (fill < 0) return null;
  const groups = [
    ...head,
    ...Array(halves.length === 2 ? fill : 0).fill(0),
    ...rest,
  ];
  if (
    groups.length !== 8 ||
    groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)
  )
    return null;
  if (tail.length) {
    groups[6] = tail[0];
    groups[7] = tail[1];
  }
  return groups;
};

const groupsToV4 = (a: number, b: number) =>
  `${a >>> 8}.${a & 0xff}.${b >>> 8}.${b & 0xff}`;

const isBlockedV6 = (ip: string): boolean => {
  const g = expandV6(ip);
  if (!g) return true; // unparseable: refuse

  const allZeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);

  if (allZeroUntil(8)) return true; // ::
  if (allZeroUntil(7) && g[7] === 1) return true; // ::1
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (allZeroUntil(5) && (g[5] === 0xffff || g[5] === 0))
    return isBlockedV4(groupsToV4(g[6], g[7]));
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;
  // 6to4 2002::/16 embeds an IPv4 address in groups 1 and 2
  if (g[0] === 0x2002) return isBlockedV4(groupsToV4(g[1], g[2]));
  // Teredo 2001:0::/32
  if (g[0] === 0x2001 && g[1] === 0) return true;
  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // Discard-only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
};

/** True when the address is not a routable public unicast address. */
export const isBlockedAddress = (ip: string): boolean => {
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family === 6) return isBlockedV6(ip);
  return true;
};

const isBlockedHostname = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host)) return true;
  if (!host.includes(".") && isIP(host) === 0) return true; // single label
  return BLOCKED_HOSTNAME_SUFFIXES.some((s) => host.endsWith(s));
};

/**
 * Parse and check a URL before any network access. Throws SsrfError.
 * Only https on a public hostname or public IP literal is accepted.
 */
export const assertSafeUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("invalid url");
  }
  if (url.protocol !== "https:") throw new SsrfError("only https is allowed");
  if (url.username || url.password)
    throw new SsrfError("credentials in url are not allowed");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new SsrfError("destination not allowed");
  } else if (isBlockedHostname(host)) {
    throw new SsrfError("destination not allowed");
  }
  return url;
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: any,
  family?: number,
) => void;

/**
 * Drop-in replacement for dns.lookup that refuses non-public answers.
 * If any resolved address is blocked the whole lookup fails, so a hostname
 * that mixes public and private records cannot be used.
 */
export const safeLookup = (
  hostname: string,
  options: any,
  callback?: LookupCallback,
) => {
  let cb = callback as LookupCallback;
  let opts = options;
  if (typeof options === "function") {
    cb = options;
    opts = {};
  }
  if (typeof opts === "number") opts = { family: opts };

  dnsLookup(hostname, { ...opts, all: true }, (err, addresses: any) => {
    if (err) return cb(err);
    const list: Array<{ address: string; family: number }> = addresses || [];
    if (!list.length || list.some((a) => isBlockedAddress(a.address))) {
      const e: NodeJS.ErrnoException = new SsrfError("destination not allowed");
      e.code = "ESSRFBLOCKED";
      return cb(e);
    }
    if (opts?.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
};

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  lookup?: typeof safeLookup;
}

/**
 * GET a JSON document from a user-supplied https URL with SSRF protection,
 * a total timeout, a response size cap and a bounded number of redirects.
 */
export const fetchPublicJson = async (
  raw: string,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    lookup = safeLookup,
  }: SafeFetchOptions = {},
): Promise<unknown> => {
  let current = assertSafeUrl(raw);
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SsrfError("request timed out");

    const request = got(current.toString(), {
      dnsLookup: lookup as any,
      followRedirect: false,
      throwHttpErrors: false,
      retry: { limit: 0 },
      timeout: { request: remaining },
      responseType: "buffer",
      headers: { accept: "application/json", "user-agent": "dgen-server" },
      https: { rejectUnauthorized: true },
    });

    const declared = (r: any) => Number(r?.headers?.["content-length"] || 0);
    request.on("response", (r) => {
      if (declared(r) > maxBytes) request.cancel();
    });
    request.on("downloadProgress", ({ transferred }) => {
      if (transferred > maxBytes) request.cancel();
    });

    let response: any;
    try {
      response = await request;
    } catch (e: any) {
      if (e?.name === "CancelError") throw new SsrfError("response too large");
      if (e?.code === "ESSRFBLOCKED" || e instanceof SsrfError)
        throw new SsrfError("destination not allowed");
      if (e?.name === "TimeoutError") throw new SsrfError("request timed out");
      throw new SsrfError("request failed");
    }

    const status = response.statusCode;
    if (status >= 300 && status < 400 && response.headers.location) {
      let next: URL;
      try {
        next = new URL(response.headers.location, current);
      } catch {
        throw new SsrfError("invalid redirect");
      }
      current = assertSafeUrl(next.toString());
      continue;
    }

    if (status < 200 || status >= 300)
      throw new SsrfError(`upstream returned ${status}`);

    const body: Buffer = response.body;
    if (body.length > maxBytes) throw new SsrfError("response too large");
    try {
      return JSON.parse(body.toString("utf8"));
    } catch {
      throw new SsrfError("upstream did not return json");
    }
  }

  throw new SsrfError("too many redirects");
};
