import { swapAddressOk } from "./swapAddress";
/**
 * Swap provider client (server side only).
 *
 * Which provider is used, and its key, are private server settings:
 * SWAP_PROVIDER_URL (the provider's API base URL) and SWAP_API_KEY. Neither
 * is in this code, and neither may be sent to the browser or put in a
 * VITE_/PUBLIC_ variable. Partner names are replaced with opaque route ids
 * before anything reaches the wallet. The wallet
 * talks to /swap/* on this server, which adds the key, checks every input, and
 * trims every answer down to what the wallet screen needs.
 *
 * Provider limits: new API keys get a small request allowance, so currency and
 * partner lists are cached for hours and quotes for a few seconds.
 */

import { createHmac } from "node:crypto";

/** Provider API base URL, e.g. https://api.example.com/api/v2/ */
const baseUrl = () => {
  const raw = (process.env.SWAP_PROVIDER_URL || "").trim();
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/[A-Za-z0-9/_.-]*$/i.test(raw)) return "";
  return raw.endsWith("/") ? raw : `${raw}/`;
};
const LIST_TTL_MS = 6 * 60 * 60 * 1000;
const QUOTE_TTL_MS = 15 * 1000;
const TIMEOUT_MS = 15_000;

/** Every status the provider documents. */
export const SWAP_STATUSES = [
  "waiting",
  "confirming",
  "exchanging",
  "sending",
  "finished",
  "failed",
  "refunded",
  "verifying",
  "expired",
] as const;

/**
 * Only finished and refunded never change. Expired and failed can still move
 * (for example to refunded) for 12 hours, so they are polled slowly, not
 * treated as final.
 */
export const FINAL_STATUSES = new Set(["finished", "refunded"]);

export class SwapError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SwapCurrency {
  code: string;
  network: string;
  name: string;
  networkName: string;
  icon: string;
  hasExtraId: boolean;
  extraIdName: string;
  validationRegexp: string;
  deposit: boolean;
  withdrawal: boolean;
  popular: boolean;
  contractAddress: string | null;
  /** "public", and "private" when the coin can be swapped privately. */
  routingTypes: string[];
}

export interface SwapQuote {
  partner: string;
  fixed: boolean;
  fromAmount: number;
  toAmount: number;
  min: number;
  max: number;
  duration: string;
  rateId: string;
  supportRate: number;
  /** The partner insists on a refund address for this rate type. */
  needsRefund: boolean;
  routingType: "public" | "private";
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

let fetchImpl: FetchFn = (url, init) => fetch(url, init);
/** Tests swap in a fake provider. */
export const setSwapFetch = (f: FetchFn) => {
  fetchImpl = f;
};

let currencyCache: { at: number; list: SwapCurrency[] } | null = null;
let partnerCache: { at: number; list: any[] } | null = null;
let currencyInFlight: Promise<SwapCurrency[]> | null = null;
let partnerInFlight: Promise<any[]> | null = null;
const quoteCache = new Map<string, { at: number; quotes: SwapQuote[] }>();

/** Forget cached lists (tests). */
export const clearSwapCache = () => {
  currencyCache = null;
  partnerCache = null;
  currencyInFlight = null;
  partnerInFlight = null;
  quoteCache.clear();
};

const apiKey = () => (process.env.SWAP_API_KEY || "").trim();

export const swapConfigured = () => apiKey().length > 0 && baseUrl().length > 0;

/**
 * Opaque, stable id for a partner, so the wallet (and anyone watching its
 * network traffic) never sees which exchange partner a rate comes from.
 */
export const routeId = (partner: string) =>
  `r${createHmac("sha256", `${apiKey()}:route`).update(partner).digest("hex").slice(0, 12)}`;

async function partnerForRoute(id: string): Promise<string> {
  if (!/^r[0-9a-f]{12}$/.test(id))
    throw new SwapError(400, "Pick a rate first");
  const hit = (await listPartners()).find(
    (p) => typeof p?.path === "string" && routeId(p.path) === id,
  );
  if (!hit)
    throw new SwapError(
      400,
      "That rate is no longer available. Get a new quote.",
    );
  return hit.path;
}

async function call(path: string, init: RequestInit = {}): Promise<any> {
  if (!swapConfigured()) throw new SwapError(503, "Swaps are not set up yet");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(baseUrl() + path, {
      ...init,
      signal: ctrl.signal,
      headers: {
        Authorization: apiKey(),
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(init.headers || {}),
      },
    });
  } catch {
    throw new SwapError(502, "Swap service did not answer. Try again.");
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    if (res.status === 429)
      throw new SwapError(
        503,
        "Swaps are busy right now. Try again in a minute.",
      );
    // Pass on the provider's own message only when it is short plain text, so
    // nothing internal leaks to the wallet.
    const msg =
      typeof body?.message === "string" && body.message.length < 200
        ? body.message
        : "Swap request was refused";
    throw new SwapError(res.status >= 500 ? 502 : 400, msg);
  }
  return body;
}

const str = (v: unknown, max = 200) =>
  typeof v === "string" ? v.slice(0, max) : "";

export async function listCurrencies(): Promise<SwapCurrency[]> {
  if (currencyCache && Date.now() - currencyCache.at < LIST_TTL_MS)
    return currencyCache.list;
  if (currencyInFlight) return currencyInFlight;
  currencyInFlight = (async () => {
    try {
      const raw = await call("currencies");
  if (!Array.isArray(raw)) throw new SwapError(502, "Bad currency list");
  const list: SwapCurrency[] = raw
    .filter((c: any) => !c?.fiat && (c?.deposit || c?.withdrawal))
    .map((c: any) => ({
      code: str(c.code, 32).toLowerCase(),
      network: str(c.network, 32).toLowerCase(),
      name: str(c.name, 80),
      networkName: str(c.networkName, 80) || str(c.network, 32),
      icon: /^https:\/\//.test(c.icon) ? str(c.icon, 300) : "",
      hasExtraId: !!c.hasExtraId,
      extraIdName: str(c.extraIdName, 40),
      validationRegexp: str(c.validationRegexp, 500),
      deposit: !!c.deposit,
      withdrawal: !!c.withdrawal,
      popular: !!c.popular,
      contractAddress:
        typeof c.contractAddress === "string" ? c.contractAddress : null,
      routingTypes: Array.isArray(c.routingTypes)
        ? c.routingTypes.filter(
            (r: unknown) => r === "public" || r === "private",
          )
        : ["public"],
    }))
    .filter((c) => c.code && c.network);
      currencyCache = { at: Date.now(), list };
      return list;
    } finally {
      currencyInFlight = null;
    }
  })();
  return currencyInFlight;
}

export async function listPartners(): Promise<any[]> {
  if (partnerCache && Date.now() - partnerCache.at < LIST_TTL_MS)
    return partnerCache.list;
  if (partnerInFlight) return partnerInFlight;
  partnerInFlight = (async () => {
    try {
      const raw = await call("partners");
      const list = Array.isArray(raw) ? raw : [];
      partnerCache = { at: Date.now(), list };
      return list;
    } finally {
      partnerInFlight = null;
    }
  })();
  return partnerInFlight;
}

const CODE_RE = /^[a-z0-9]{1,32}$/;

export async function findCurrency(code: unknown, network: unknown) {
  const c = String(code || "").toLowerCase();
  const n = String(network || "").toLowerCase();
  if (!CODE_RE.test(c) || !CODE_RE.test(n))
    throw new SwapError(400, "Unknown coin or network");
  const found = (await listCurrencies()).find(
    (x) => x.code === c && x.network === n,
  );
  if (!found)
    throw new SwapError(400, `Unsupported coin: ${c.toUpperCase()} (${n})`);
  return found;
}

/**
 * Check an address against the provider's own pattern for that coin. A pattern
 * that does not compile is treated as "no pattern", but the address must still
 * look like an address (no spaces, sane length).
 */
export function addressLooksValid(
  address: string,
  pattern: string,
  coin?: { code?: string; network?: string },
): boolean {
  if (coin)
    return swapAddressOk(address, { ...coin, validationRegexp: pattern });
  if (!address || address.length > 600 || /\s/.test(address)) return false;
  if (!pattern) return true;
  try {
    return new RegExp(pattern).test(address);
  } catch {
    return true;
  }
}

const parseAmount = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isFinite(n) || n <= 0 || n > 1e12)
    throw new SwapError(400, "Enter a valid amount");
  return n;
};

export async function getQuotes(
  q: Record<string, unknown>,
): Promise<SwapQuote[]> {
  const from = await findCurrency(q.fromCurrency, q.fromNetwork);
  const to = await findCurrency(q.toCurrency, q.toNetwork);
  if (!from.deposit)
    throw new SwapError(400, `${from.code.toUpperCase()} cannot be sent in`);
  if (!to.withdrawal)
    throw new SwapError(400, `${to.code.toUpperCase()} cannot be received`);
  if (from.code === to.code && from.network === to.network)
    throw new SwapError(400, "Pick two different coins");
  const amount = parseAmount(q.amount);
  const routingType = q.routingType === "private" ? "private" : "public";

  const key = `${from.code}:${from.network}:${to.code}:${to.network}:${amount}:${routingType}`;
  const hit = quoteCache.get(key);
  if (hit && Date.now() - hit.at < QUOTE_TTL_MS) return hit.quotes;

  const params = new URLSearchParams({
    fromCurrency: from.code,
    fromNetwork: from.network,
    toCurrency: to.code,
    toNetwork: to.network,
    amount: String(amount),
    routingType,
  });
  const [raw, partners] = await Promise.all([
    call(`amounts?${params}`),
    listPartners().catch(() => [] as any[]),
  ]);
  const needsRefund = (name: string, fixed: boolean) => {
    const p = partners.find((x) => x?.path === name || x?.name === name);
    return !!(fixed ? p?.reqFixedRefund : p?.reqFloatRefund);
  };
  const quotes: SwapQuote[] = (Array.isArray(raw) ? raw : [])
    .filter((a: any) => Number(a?.toAmount) > 0)
    .map((a: any) => ({
      partner: routeId(str(a.partner, 40)),
      fixed: !!a.fixed,
      fromAmount: Number(a.fromAmount) || amount,
      toAmount: Number(a.toAmount),
      min: Number(a.min) || 0,
      max: Number(a.max) || 0,
      duration: str(a.duration, 20),
      rateId: str(a.id, 200),
      supportRate: Number(a.supportRate) || 0,
      needsRefund: needsRefund(str(a.partner, 40), !!a.fixed),
      routingType: a.routingType === "private" ? "private" : "public",
    }))
    .sort((a, b) => b.toAmount - a.toAmount);

  quoteCache.set(key, { at: Date.now(), quotes });
  if (quoteCache.size > 500) {
    const oldest = quoteCache.keys().next().value;
    if (oldest) quoteCache.delete(oldest);
  }
  return quotes;
}

export interface CreateExchangeInput {
  partner: unknown;
  fromCurrency: unknown;
  fromNetwork: unknown;
  toCurrency: unknown;
  toNetwork: unknown;
  amount: unknown;
  fixed: unknown;
  rateId: unknown;
  address: unknown;
  extraId?: unknown;
  refund?: unknown;
  refundExtraId?: unknown;
  routingType?: unknown;
}

/** Details of the person's own browser session, which unverified affiliate
 * accounts must send with every new exchange. */
export interface EndUser {
  ip: string;
  userAgent?: unknown;
  timezone?: unknown;
  acceptLanguage?: unknown;
}

export async function createExchange(
  input: CreateExchangeInput,
  user: EndUser,
) {
  const from = await findCurrency(input.fromCurrency, input.fromNetwork);
  const to = await findCurrency(input.toCurrency, input.toNetwork);
  const amount = parseAmount(input.amount);
  const partner = await partnerForRoute(String(input.partner || ""));
  const address = String(input.address || "").trim();
  if (!addressLooksValid(address, to.validationRegexp, to))
    throw new SwapError(
      400,
      `That is not a valid ${to.code.toUpperCase()} (${to.networkName}) address`,
    );
  const extraId = String(input.extraId ?? "")
    .trim()
    .slice(0, 100);
  if (extraId && !to.hasExtraId)
    throw new SwapError(400, "This coin does not use a memo");
  const refundExtraId = String(input.refundExtraId ?? "")
    .trim()
    .slice(0, 100);
  if (refundExtraId && !from.hasExtraId)
    throw new SwapError(400, "This coin does not use a memo");
  const routingType = input.routingType === "private" ? "private" : "public";
  if (
    routingType === "private" &&
    !(
      from.routingTypes.includes("private") &&
      to.routingTypes.includes("private")
    )
  )
    throw new SwapError(400, "Private routing is not available for this pair");
  const refund = String(input.refund ?? "").trim();
  if (refund && !addressLooksValid(refund, from.validationRegexp, from))
    throw new SwapError(400, "Refund address is not valid");
  const fixed = input.fixed === true;
  const rateId = fixed ? String(input.rateId || "").slice(0, 200) : "";

  const tz = String(user.timezone ?? "");
  const body: Record<string, unknown> = {
    partner,
    fromCurrency: from.code,
    fromNetwork: from.network,
    toCurrency: to.code,
    toNetwork: to.network,
    address,
    amount: String(amount),
    fixed,
    routingType,
    userIp: /^[0-9a-fA-F:.]{3,45}$/.test(user.ip) ? user.ip : "127.0.0.1",
    userAgent: String(user.userAgent ?? "").slice(0, 400) || "Mozilla/5.0",
    userTimezone: /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz) ? tz : "UTC",
    userAcceptLanguage:
      String(user.acceptLanguage ?? "")
        .replace(/[^A-Za-z0-9,;=.\- ]/g, "")
        .slice(0, 200) || "en",
  };
  if (extraId) body.extraId = extraId;
  if (rateId) body.rateId = rateId;
  if (refund) body.refund = refund;
  if (refundExtraId) body.refundExtraId = refundExtraId;
  const raw = await call("exchange", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return trimExchange(raw);
}

export async function getExchange(id: string) {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(id))
    throw new SwapError(400, "Bad swap id");
  return trimExchange(await call(`exchange/${encodeURIComponent(id)}`));
}

/** Only what the wallet needs. Provider and partner branding stay here. */
export function trimExchange(raw: any) {
  if (!raw || typeof raw.id !== "string")
    throw new SwapError(502, "Bad swap answer");
  const side = (s: any) => ({
    code: str(s?.code, 32),
    network: str(s?.network, 32),
    amount: Number(s?.amount) || 0,
    preciseAmount: /^[0-9]+(\.[0-9]+)?$/.test(String(s?.preciseAmount ?? ""))
      ? String(s.preciseAmount)
      : String(Number(s?.amount) || 0),
    address: str(s?.address, 700),
    extraId: str(s?.extraId, 100),
    transactionHash: str(s?.transactionHash, 200),
  });
  const status = SWAP_STATUSES.includes(raw.status) ? raw.status : "waiting";
  return {
    id: raw.id,
    status,
    final: FINAL_STATUSES.has(status),
    fixed: !!raw.fixed,
    routingType: raw.routingType === "private" ? "private" : "public",
    rate: Number(raw.rate) || 0,
    from: side(raw.from),
    to: side(raw.to),
    createdAt: str(raw.timestamps?.createdAt, 40),
    expiresAt: str(raw.timestamps?.expiresAt, 40),
    warnings: {
      from: str(raw.warnings?.from, 300),
      to: str(raw.warnings?.to, 300),
    },
    explorer: {
      fromTx: /^https:\/\//.test(raw.blockExplorerTransactionUrl?.from)
        ? raw.blockExplorerTransactionUrl.from
        : "",
      toTx: /^https:\/\//.test(raw.blockExplorerTransactionUrl?.to)
        ? raw.blockExplorerTransactionUrl.to
        : "",
    },
  };
}
