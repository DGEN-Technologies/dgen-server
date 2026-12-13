import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Authentication and validation for the Breez LNURL-pay webhook
 * (POST /api/v1/notify) and the browser reply (POST /api/webhook/respond).
 *
 * The Breez LNURL service (breez-lnurl, used by the breez.fun Lightning
 * address flow) does not sign its webhook calls. The only thing it sends back
 * verbatim is the webhook URL we registered, so the URL carries a per-user
 * token: HMAC-SHA256(BREEZ_WEBHOOK_SECRET, "breez-notify:v1:<userId>").
 * Without the server secret nobody can mint a token for another user, even
 * if they know that user's internal id.
 */

export const WEBHOOK_SECRET_ENV = "BREEZ_WEBHOOK_SECRET";
export const MIN_SECRET_LENGTH = 32;
const TOKEN_CONTEXT = "breez-notify:v1:";

export const TEMPLATES = ["lnurlpay_info", "lnurlpay_invoice"] as const;
export type Template = (typeof TEMPLATES)[number];

export const MAX_URL_LENGTH = 2048;
export const MAX_COMMENT_LENGTH = 512;
export const MIN_AMOUNT_MSAT = 1000;
export const MAX_AMOUNT_MSAT = 100_000_000_000; // 1 BTC, the maxSendable the wallet advertises
export const MAX_RESPONSE_BYTES = 16 * 1024;

const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class WebhookAuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "WebhookAuthError";
  }
}

/** The configured secret, or null when missing or too short. */
export const getWebhookSecret = (
  env: Record<string, string | undefined> = process.env,
): string | null => {
  const secret = env[WEBHOOK_SECRET_ENV];
  if (!secret || secret.length < MIN_SECRET_LENGTH) return null;
  return secret;
};

export const isValidUserId = (userId: unknown): userId is string =>
  typeof userId === "string" && USER_ID_RE.test(userId);

export const isValidRequestId = (id: unknown): id is string =>
  typeof id === "string" && REQUEST_ID_RE.test(id);

export const createWebhookToken = (secret: string, userId: string) =>
  createHmac("sha256", secret)
    .update(`${TOKEN_CONTEXT}${userId}`)
    .digest("base64url");

/** Constant-time check of a webhook token for a user. */
export const verifyWebhookToken = (
  secret: string,
  userId: string,
  token: unknown,
): boolean => {
  if (typeof token !== "string" || token.length > 128) return false;
  const expected = Buffer.from(createWebhookToken(secret, userId));
  const given = Buffer.from(token);
  if (expected.length !== given.length) return false;
  return timingSafeEqual(new Uint8Array(expected), new Uint8Array(given));
};

/**
 * Authenticate an incoming notify call. Fails closed: no secret configured
 * means every call is rejected.
 */
export const authenticateNotify = (
  query: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> = process.env,
): string => {
  const secret = getWebhookSecret(env);
  if (!secret) throw new WebhookAuthError(503, "webhook not configured");
  const userId = query?.user;
  const token = query?.token;
  if (!isValidUserId(userId)) throw new WebhookAuthError(401, "unauthorized");
  // During a rotation, links made with the previous secret still work.
  const previous = env[`${WEBHOOK_SECRET_ENV}_PREVIOUS`];
  const ok =
    verifyWebhookToken(secret, userId, token) ||
    (!!previous &&
      previous.length >= MIN_SECRET_LENGTH &&
      verifyWebhookToken(previous, userId, token));
  if (!ok) throw new WebhookAuthError(401, "unauthorized");
  return userId;
};

const isHttpsUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
};

export interface NotifyPayload {
  template: Template;
  data: {
    reply_url: string;
    callback_url?: string;
    amount?: number;
    comment?: string;
    verify_url?: string;
  };
}

/**
 * Validate the Breez payload and return a copy holding only the fields the
 * browser uses. Throws WebhookAuthError(400) on anything unexpected.
 */
export const parseNotifyPayload = (body: unknown): NotifyPayload => {
  const bad = (m: string) => new WebhookAuthError(400, m);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw bad("invalid payload");
  const { template, data } = body as Record<string, any>;
  if (!TEMPLATES.includes(template)) throw bad("unsupported template");
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw bad("invalid payload");
  if (!isHttpsUrl(data.reply_url)) throw bad("invalid reply_url");

  if (template === "lnurlpay_info") {
    if (!isHttpsUrl(data.callback_url)) throw bad("invalid callback_url");
    return {
      template,
      data: { reply_url: data.reply_url, callback_url: data.callback_url },
    };
  }

  const amount = data.amount;
  if (
    !Number.isSafeInteger(amount) ||
    amount < MIN_AMOUNT_MSAT ||
    amount > MAX_AMOUNT_MSAT
  )
    throw bad("invalid amount");
  const out: NotifyPayload = {
    template,
    data: { reply_url: data.reply_url, amount },
  };
  if (data.comment !== undefined && data.comment !== null) {
    if (
      typeof data.comment !== "string" ||
      data.comment.length > MAX_COMMENT_LENGTH
    )
      throw bad("invalid comment");
    out.data.comment = data.comment;
  }
  if (data.verify_url !== undefined && data.verify_url !== null) {
    if (!isHttpsUrl(data.verify_url)) throw bad("invalid verify_url");
    out.data.verify_url = data.verify_url;
  }
  return out;
};

const RESPONSE_FIELDS = [
  "callback",
  "maxSendable",
  "minSendable",
  "metadata",
  "tag",
  "commentAllowed",
  "pr",
  "routes",
  "verify",
  "status",
  "reason",
];

/** Keep only LNURL-pay reply fields and cap the size. */
export const sanitizeRespondBody = (response: unknown) => {
  if (!response || typeof response !== "object" || Array.isArray(response))
    throw new WebhookAuthError(400, "invalid response");
  const out: Record<string, unknown> = {};
  for (const key of RESPONSE_FIELDS) {
    const v = (response as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  if (JSON.stringify(out).length > MAX_RESPONSE_BYTES)
    throw new WebhookAuthError(400, "response too large");
  return out;
};
