import { beforeEach, describe, expect, it, mock } from "bun:test";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

// In-memory stand-in for Redis.
const store = new Map<string, string>();

mock.module("./db", () => {
  const parse = (v: string | undefined) => {
    if (v === undefined) return null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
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
    ga: async (k: string) => parse(store.get(k)),
    sa: async (k: string, v: unknown) => {
      store.set(k, JSON.stringify(v));
    },
    t: async () => {},
    async g(k: string) {
      return parse(store.get(k));
    },
    async s(k: string, v: unknown) {
      store.set(k, JSON.stringify(v));
    },
  };
});

const { completeVerification, saveVerification } = await import("./emailVerify");

const links: string[] = [];

const requestEmail = async (email: string) => {
  const code = crypto.randomUUID();
  await saveVerification("u1", email, code);
  links.push(code);
};

const openLink = async (code: string) => {
  try {
    await completeVerification(code);
    return true;
  } catch {
    return false;
  }
};

const user = () => JSON.parse(store.get("user:u1")!);

beforeEach(() => {
  store.clear();
  links.length = 0;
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
    expect(links).toHaveLength(2);

    expect(await openLink(links[0])).toBe(false);
    expect(user().email).toBe("old@example.com");

    expect(await openLink(links[1])).toBe(true);
    expect(user().email).toBe("second@example.com");
    expect(user().verified).toBe(true);

    // Using the older link after the newer one changed the email fails too.
    expect(await openLink(links[0])).toBe(false);
    expect(user().email).toBe("second@example.com");
    expect(store.has("email:first@example.com")).toBe(false);
  });

  it("the newest link works once and unlinks the old email", async () => {
    await requestEmail("new@example.com");
    expect(await openLink(links[0])).toBe(true);
    expect(user().email).toBe("new@example.com");
    expect(store.has("email:old@example.com")).toBe(false);
    expect(store.has("verifyuser:u1")).toBe(false);

    expect(await openLink(links[0])).toBe(false);
  });
});
