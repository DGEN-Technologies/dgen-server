import { beforeEach, describe, expect, it, mock } from "bun:test";

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.BREEZ_WEBHOOK_SECRET = "z".repeat(64);

// In-memory stand-in for Redis.
const store = new Map<string, string>();
const emitted: Array<{ userId: string; event: string; data: any }> = [];

mock.module("../lib/db", () => {
  const db = {
    async set(k: string, v: string, opts?: { NX?: boolean }) {
      if (opts?.NX && store.has(k)) return null;
      store.set(k, v);
      return "OK";
    },
    async expire() {
      return 1;
    },
  };
  return {
    db,
    default: db,
    // bun keeps module mocks for later test files, so anything they import
    // from lib/db must exist here too (EsploraService uses safeDb).
    safeDb: {
      get: async (k: string) => store.get(k) ?? null,
      setEx: async (k: string, _ttl: number, v: string) => {
        store.set(k, v);
        return "OK";
      },
    },
    async g(k: string) {
      const v = store.get(k);
      if (v === undefined) return null;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    },
    async s(k: string, v: unknown) {
      store.set(k, JSON.stringify(v));
    },
  };
});

mock.module("../lib/sockets", () => ({
  emit(userId: string, event: string, data: any) {
    emitted.push({ userId, event, data });
    // The browser answers straight away.
    store.set(
      `webhook:${data.requestId}:response`,
      JSON.stringify({ pr: "lnbc1" }),
    );
  },
}));

const { default: webhook } = await import("./webhook");
const { createWebhookToken } = await import("../lib/security/webhookAuth");

const reply = () => {
  const r: any = {
    statusCode: 200,
    payload: undefined,
    code(c: number) {
      this.statusCode = c;
      return this;
    },
    send(p: unknown) {
      this.payload = p;
      return this;
    },
  };
  return r;
};

const token = createWebhookToken(
  process.env.BREEZ_WEBHOOK_SECRET as string,
  "victim",
);
const body = (reply_url = "https://breez.fun/respond/1") => ({
  template: "lnurlpay_invoice",
  data: { reply_url, amount: 5000 },
});

beforeEach(() => {
  store.clear();
  emitted.length = 0;
});

describe("POST /api/v1/notify", () => {
  it("rejects a call without a token and does not reach the browser", async () => {
    const res = reply();
    await webhook.notify({ query: { user: "victim" }, body: body() }, res);
    expect(res.statusCode).toBe(401);
    expect(emitted.length).toBe(0);
  });

  it("rejects a forged token", async () => {
    const res = reply();
    await webhook.notify(
      { query: { user: "victim", token: "A".repeat(43) }, body: body() },
      res,
    );
    expect(res.statusCode).toBe(401);
    expect(emitted.length).toBe(0);
  });

  it("rejects an invalid payload", async () => {
    const res = reply();
    await webhook.notify(
      { query: { user: "victim", token }, body: { template: "x", data: {} } },
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(emitted.length).toBe(0);
  });

  it("forwards a valid call and returns the browser answer", async () => {
    const res = reply();
    await webhook.notify(
      { query: { user: "victim", token }, body: body() },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({ pr: "lnbc1" });
    expect(emitted[0].userId).toBe("victim");
    expect(emitted[0].data.payload.data).toEqual({
      reply_url: "https://breez.fun/respond/1",
      amount: 5000,
    });
  });

  it("rejects a replayed request", async () => {
    await webhook.notify(
      { query: { user: "victim", token }, body: body() },
      reply(),
    );
    const res = reply();
    await webhook.notify(
      { query: { user: "victim", token }, body: body() },
      res,
    );
    expect(res.statusCode).toBe(409);
    expect(emitted.length).toBe(1);
  });
});

describe("POST /api/webhook/respond", () => {
  const requestId = "11111111-2222-4333-8444-555555555555";

  beforeEach(() => {
    store.set(`webhook:${requestId}`, JSON.stringify({ userId: "victim" }));
  });

  it("rejects another user answering", async () => {
    const res = reply();
    await webhook.respond(
      {
        user: { id: "attacker" },
        body: { requestId, response: { pr: "lnbc-evil" } },
      },
      res,
    );
    expect(res.statusCode).toBe(404);
    expect(store.has(`webhook:${requestId}:response`)).toBe(false);
  });

  it("rejects an unknown request id", async () => {
    const res = reply();
    await webhook.respond(
      {
        user: { id: "victim" },
        body: {
          requestId: "99999999-2222-4333-8444-555555555555",
          response: { pr: "x" },
        },
      },
      res,
    );
    expect(res.statusCode).toBe(404);
  });

  it("accepts the owner once and strips unknown fields", async () => {
    const res = reply();
    await webhook.respond(
      {
        user: { id: "victim" },
        body: { requestId, response: { pr: "lnbc1", evil: 1 } },
      },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(
      JSON.parse(store.get(`webhook:${requestId}:response`) as string),
    ).toEqual({
      pr: "lnbc1",
    });

    const again = reply();
    await webhook.respond(
      {
        user: { id: "victim" },
        body: { requestId, response: { pr: "lnbc2" } },
      },
      again,
    );
    expect(again.statusCode).toBe(409);
  });
});
