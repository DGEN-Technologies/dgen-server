import { beforeEach, describe, expect, it, mock } from "bun:test";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

// In-memory stand-in for Redis.
const store = new Map<string, string>();
const sentLinks: string[] = [];

mock.module("../lib/db", () => {
  const db = {
    async set(k: string, v: string, _opts?: { EX?: number }) {
      store.set(k, v);
      return "OK";
    },
    async del(...keys: string[]) {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    async get(k: string) {
      return store.get(k) ?? null;
    },
  };
  return {
    db,
    default: db,
    safeDb: db,
    archive: db,
    arc2: db,
    ga: async (k: string) => {
      const v = store.get(k);
      if (v === undefined) return null;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    },
    sa: async (k: string, v: unknown) => {
      store.set(k, JSON.stringify(v));
    },
    t: async () => {},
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

mock.module("../lib/mail", () => ({
  templates: { verifyEmail: "verify", passwordReset: "reset" },
  mail: async (_user: unknown, _subject: string, _tpl: string, params: any) => {
    sentLinks.push(params.link);
  },
}));

const { default: users } = await import("./users");

const reply = () => {
  const res: any = {
    statusCode: 200,
    body: undefined,
    code(c: number) {
      res.statusCode = c;
      return res;
    },
    send(b: unknown) {
      res.body = b;
      return res;
    },
  };
  return res;
};

const requestEmail = async (email: string) => {
  const user = JSON.parse(store.get("user:u1")!);
  const res = reply();
  await users.request({ body: { email }, user }, res);
  return res;
};

const openLink = async (link: string) => {
  const code = link.split("/verify/")[1];
  const res = reply();
  await users.verify({ params: { code } }, res);
  return { res, code };
};

beforeEach(() => {
  store.clear();
  sentLinks.length = 0;
  store.set(
    "user:u1",
    JSON.stringify({ id: "u1", username: "alice", email: "old@example.com" }),
  );
  store.set("email:old@example.com", JSON.stringify("u1"));
});

describe("email verification links (security review M4)", () => {
  it("an older unused link cannot revert a newer email change", async () => {
    await requestEmail("first@example.com");
    await requestEmail("second@example.com");
    expect(sentLinks).toHaveLength(2);

    const older = await openLink(sentLinks[0]);
    expect(older.res.statusCode).toBe(500);
    let user = JSON.parse(store.get("user:u1")!);
    expect(user.email).toBe("old@example.com");

    const newer = await openLink(sentLinks[1]);
    expect(newer.res.statusCode).toBe(200);
    user = JSON.parse(store.get("user:u1")!);
    expect(user.email).toBe("second@example.com");
    expect(user.verified).toBe(true);

    // Using the older link after the newer one changed the email fails too.
    const again = await openLink(sentLinks[0]);
    expect(again.res.statusCode).toBe(500);
    user = JSON.parse(store.get("user:u1")!);
    expect(user.email).toBe("second@example.com");
    expect(store.has("email:first@example.com")).toBe(false);
  });

  it("the newest link works once and unlinks the old email", async () => {
    await requestEmail("new@example.com");
    const { res } = await openLink(sentLinks[0]);
    expect(res.statusCode).toBe(200);
    const user = JSON.parse(store.get("user:u1")!);
    expect(user.email).toBe("new@example.com");
    expect(store.has("email:old@example.com")).toBe(false);
    expect(store.has("verifyuser:u1")).toBe(false);

    const twice = await openLink(sentLinks[0]);
    expect(twice.res.statusCode).toBe(500);
  });
});
