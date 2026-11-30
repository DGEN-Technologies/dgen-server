import { describe, expect, it } from "bun:test";
import {
  WebhookAuthError,
  authenticateNotify,
  createWebhookToken,
  parseNotifyPayload,
  sanitizeRespondBody,
  verifyWebhookToken,
} from "./webhookAuth";

const SECRET = "x".repeat(64);
const env = { BREEZ_WEBHOOK_SECRET: SECRET };

const statusOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof WebhookAuthError) return e.status;
    throw e;
  }
  return 200;
};

describe("webhook token", () => {
  it("verifies a token minted for the same user", () => {
    const token = createWebhookToken(SECRET, "user-1");
    expect(verifyWebhookToken(SECRET, "user-1", token)).toBe(true);
  });

  it("rejects a token minted for another user", () => {
    const token = createWebhookToken(SECRET, "user-2");
    expect(verifyWebhookToken(SECRET, "user-1", token)).toBe(false);
  });

  it("rejects a token minted with another secret", () => {
    const token = createWebhookToken("y".repeat(64), "user-1");
    expect(verifyWebhookToken(SECRET, "user-1", token)).toBe(false);
  });

  it("rejects missing or malformed tokens", () => {
    expect(verifyWebhookToken(SECRET, "user-1", undefined)).toBe(false);
    expect(verifyWebhookToken(SECRET, "user-1", "")).toBe(false);
    expect(verifyWebhookToken(SECRET, "user-1", ["a"])).toBe(false);
  });
});

describe("authenticateNotify", () => {
  const token = createWebhookToken(SECRET, "user-1");

  it("fails closed when the secret is missing", () => {
    expect(
      statusOf(() => authenticateNotify({ user: "user-1", token }, {})),
    ).toBe(503);
  });

  it("fails closed when the secret is too short", () => {
    expect(
      statusOf(() =>
        authenticateNotify(
          { user: "user-1", token },
          { BREEZ_WEBHOOK_SECRET: "short" },
        ),
      ),
    ).toBe(503);
  });

  it("rejects an unsigned call", () => {
    expect(statusOf(() => authenticateNotify({ user: "user-1" }, env))).toBe(
      401,
    );
  });

  it("rejects a call for another user", () => {
    expect(
      statusOf(() => authenticateNotify({ user: "user-2", token }, env)),
    ).toBe(401);
  });

  it("rejects a malformed user id", () => {
    expect(
      statusOf(() => authenticateNotify({ user: "../x", token }, env)),
    ).toBe(401);
  });

  it("accepts a valid token", () => {
    expect(authenticateNotify({ user: "user-1", token }, env)).toBe("user-1");
  });
});

describe("parseNotifyPayload", () => {
  const reply_url = "https://breez.fun/respond/abc";

  it("accepts lnurlpay_info and drops unknown fields", () => {
    const p = parseNotifyPayload({
      template: "lnurlpay_info",
      data: { reply_url, callback_url: "https://breez.fun/cb", extra: "x" },
      evil: true,
    });
    expect(p).toEqual({
      template: "lnurlpay_info",
      data: { reply_url, callback_url: "https://breez.fun/cb" },
    });
  });

  it("accepts lnurlpay_invoice with amount, comment and verify_url", () => {
    const p = parseNotifyPayload({
      template: "lnurlpay_invoice",
      data: {
        reply_url,
        amount: 21000,
        comment: "hi",
        verify_url: "https://breez.fun/verify/{payment_hash}",
      },
    });
    expect(p.data.amount).toBe(21000);
    expect(p.data.comment).toBe("hi");
  });

  const bad: Array<[string, unknown]> = [
    ["no body", undefined],
    ["unknown template", { template: "other", data: { reply_url } }],
    ["no data", { template: "lnurlpay_info" }],
    [
      "http reply_url",
      {
        template: "lnurlpay_info",
        data: { reply_url: "http://x.com", callback_url: "https://x.com" },
      },
    ],
    [
      "missing callback_url",
      { template: "lnurlpay_info", data: { reply_url } },
    ],
    [
      "zero amount",
      { template: "lnurlpay_invoice", data: { reply_url, amount: 0 } },
    ],
    [
      "fractional amount",
      { template: "lnurlpay_invoice", data: { reply_url, amount: 1000.5 } },
    ],
    [
      "huge amount",
      { template: "lnurlpay_invoice", data: { reply_url, amount: 1e15 } },
    ],
    [
      "string amount",
      { template: "lnurlpay_invoice", data: { reply_url, amount: "1000" } },
    ],
    [
      "long comment",
      {
        template: "lnurlpay_invoice",
        data: { reply_url, amount: 1000, comment: "a".repeat(513) },
      },
    ],
  ];
  for (const [name, body] of bad)
    it(`rejects ${name}`, () =>
      expect(statusOf(() => parseNotifyPayload(body))).toBe(400));
});

describe("sanitizeRespondBody", () => {
  it("keeps only LNURL reply fields", () => {
    expect(
      sanitizeRespondBody({
        pr: "lnbc1",
        routes: [],
        verify: "https://v",
        x: 1,
      }),
    ).toEqual({
      pr: "lnbc1",
      routes: [],
      verify: "https://v",
    });
  });

  it("rejects non objects and oversized replies", () => {
    expect(statusOf(() => sanitizeRespondBody("x"))).toBe(400);
    expect(
      statusOf(() => sanitizeRespondBody({ reason: "a".repeat(20000) })),
    ).toBe(400);
  });
});
