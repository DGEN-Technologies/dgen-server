import { beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

// In-memory stand-in for Redis with expiry, using the (fakeable) clock.
const store = new Map<string, { v: string; exp: number | null }>();
const now = () => Date.now();
const live = (k: string) => {
  const e = store.get(k);
  if (!e) return null;
  if (e.exp !== null && e.exp <= now()) {
    store.delete(k);
    return null;
  }
  return e;
};
const saved: Record<string, any> = {};

mock.module("../db", () => {
  const db = {
    async get(k: string) {
      return live(k)?.v ?? null;
    },
    async set(k: string, v: string, o: { NX?: boolean; EX?: number } = {}) {
      if (o.NX && live(k)) return null;
      store.set(k, { v, exp: o.EX ? now() + o.EX * 1000 : null });
      return "OK";
    },
    async incr(k: string) {
      const e = live(k);
      const n = Number(e?.v || 0) + 1;
      store.set(k, { v: String(n), exp: e?.exp ?? null });
      return n;
    },
    async decr(k: string) {
      const e = live(k);
      const n = Number(e?.v || 0) - 1;
      store.set(k, { v: String(n), exp: e?.exp ?? null });
      return n;
    },
    async expire(k: string, s: number) {
      const e = live(k);
      if (e) e.exp = now() + s * 1000;
      return 1;
    },
    async ttl(k: string) {
      const e = live(k);
      if (!e) return -2;
      if (e.exp === null) return -1;
      return Math.ceil((e.exp - now()) / 1000);
    },
    async del(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
      return 1;
    },
  };
  return {
    db,
    default: db,
    // Later test files keep this mock; EsploraService imports safeDb.
    safeDb: {
      get: (k: string) => db.get(k),
      setEx: (k: string, ttl: number, v: string) => db.set(k, v, { EX: ttl }),
    },
    async g(k: string) {
      const v = live(k)?.v;
      return v === undefined ? null : JSON.parse(v);
    },
    async s(k: string, v: unknown) {
      saved[k] = JSON.parse(JSON.stringify(v));
    },
  };
});

const pin = await import("./pin");
const { default: wallet } = await import("../../routes/wallet");

const reply = () => {
  const r: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    payload: undefined,
    code(c: number) {
      this.statusCode = c;
      return this;
    },
    header(k: string, v: string) {
      this.headers[k] = v;
      return this;
    },
    send(p: unknown) {
      this.payload = p;
      return this;
    },
  };
  return r;
};

let t0 = new Date("2026-12-02T02:00:00Z").getTime();
const advance = (seconds: number) => {
  t0 += seconds * 1000;
  setSystemTime(new Date(t0));
};

const newUser = async (p = "123456") => {
  const user: any = { id: `u${Math.random()}`, username: "alice" };
  await pin.setPin(user, p);
  return user;
};

beforeEach(() => {
  store.clear();
  for (const k of Object.keys(saved)) delete saved[k];
  t0 = new Date("2026-12-02T02:00:00Z").getTime();
  setSystemTime(new Date(t0));
});

describe("PIN storage", () => {
  it("stores only an argon2id hash", async () => {
    const user = await newUser("135790");
    expect(user.pin).toBeUndefined();
    expect(user.pinHash).toStartWith("$argon2id$");
    expect(user.pinHash).not.toContain("135790");
    expect(user.haspin).toBe(true);
    expect(saved[`user:${user.id}`].pinHash).toBe(user.pinHash);
    expect(saved[`user:${user.id}`].pin).toBeUndefined();
  });

  it("rejects PINs that are not 6 digits", async () => {
    await expect(pin.setPin({ id: "x" }, "12345")).rejects.toThrow();
    await expect(pin.setPin({ id: "x" }, "abcdef")).rejects.toThrow();
  });

  it("upgrades an old plain PIN to a hash after a correct check", async () => {
    const user: any = { id: "legacy", pin: "246810", haspin: true };
    expect(await pin.checkPin(user, "246810")).toBe(true);
    expect(user.pin).toBeUndefined();
    expect(user.pinHash).toStartWith("$argon2id$");
    expect(saved["user:legacy"].pin).toBeUndefined();
    expect(await pin.checkPin(user, "246810")).toBe(true);
  });

  it("does not upgrade a plain PIN on a wrong check", async () => {
    const user: any = { id: "legacy2", pin: "246810" };
    await expect(pin.checkPin(user, "000000")).rejects.toBeInstanceOf(
      pin.PinInvalidError,
    );
    expect(user.pin).toBe("246810");
    expect(saved["user:legacy2"]).toBeUndefined();
  });

  it("clearPin removes both forms", () => {
    const user: any = { pin: "1", pinHash: "x", haspin: true };
    pin.clearPin(user);
    expect(pin.hasPin(user)).toBe(false);
    expect(user.haspin).toBe(false);
  });
});

describe("Wrong PIN lockout", () => {
  it("allows 5 tries, then locks with a doubling wait", async () => {
    const user = await newUser();
    for (let i = 0; i < 4; i++) {
      const e = await pin.checkPin(user, "000000").catch((x) => x);
      expect(e).toBeInstanceOf(pin.PinInvalidError);
      expect(e.attemptsLeft).toBe(4 - i);
    }
    const fifth = await pin.checkPin(user, "000000").catch((x) => x);
    expect(fifth).toBeInstanceOf(pin.PinLockedError);
    expect(fifth.retryAfter).toBe(30);

    // Even the right PIN is refused while locked.
    const locked = await pin.checkPin(user, "123456").catch((x) => x);
    expect(locked).toBeInstanceOf(pin.PinLockedError);

    advance(31);
    const sixth = await pin.checkPin(user, "000000").catch((x) => x);
    expect(sixth).toBeInstanceOf(pin.PinLockedError);
    expect(sixth.retryAfter).toBe(60);

    advance(61);
    const seventh = await pin.checkPin(user, "000000").catch((x) => x);
    expect(seventh.retryAfter).toBe(120);
  });

  it("caps the wait at one hour", () => {
    expect(pin.lockSecondsFor(4)).toBe(0);
    expect(pin.lockSecondsFor(5)).toBe(30);
    expect(pin.lockSecondsFor(6)).toBe(60);
    expect(pin.lockSecondsFor(50)).toBe(3600);
  });

  it("a correct PIN resets the count", async () => {
    const user = await newUser();
    for (let i = 0; i < 4; i++) await pin.checkPin(user, "000000").catch(() => {});
    expect(await pin.checkPin(user, "123456")).toBe(true);
    const e = await pin.checkPin(user, "000000").catch((x) => x);
    expect(e.attemptsLeft).toBe(4);
  });

  it("parallel guesses after a lock get only one try", async () => {
    const user = await newUser();
    for (let i = 0; i < 5; i++) await pin.checkPin(user, "000000").catch(() => {});
    advance(31);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        pin.checkPin(user, String(100000 + i)).catch((x) => x),
      ),
    );
    const tried = results.filter((r) => !(r instanceof pin.PinLockedError) || r.retryAfter === 60);
    expect(tried.length).toBe(1);
  });

  it("lockout is per account", async () => {
    const a = await newUser();
    const b = await newUser("654321");
    for (let i = 0; i < 5; i++) await pin.checkPin(a, "000000").catch(() => {});
    expect(await pin.checkPin(b, "654321")).toBe(true);
  });

  it("setting a new PIN clears a lockout", async () => {
    const user = await newUser();
    for (let i = 0; i < 5; i++) await pin.checkPin(user, "000000").catch(() => {});
    await pin.setPin(user, "111111");
    expect(await pin.checkPin(user, "111111")).toBe(true);
  });

  it("requirePinIfSet lets accounts without a PIN through", async () => {
    await pin.requirePinIfSet({ id: "nopin" }, undefined);
    const user = await newUser();
    await expect(pin.requirePinIfSet(user, "999999")).rejects.toThrow("Invalid pin");
  });
});

describe("POST /wallet/unlock", () => {
  it("returns the same 32-byte secret only after a correct PIN", async () => {
    const user = await newUser();
    const r1 = reply();
    await wallet.unlock({ user, body: { pin: "123456" } }, r1);
    expect(r1.statusCode).toBe(200);
    expect(r1.payload.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.headers["Cache-Control"]).toBe("no-store");

    const r2 = reply();
    await wallet.unlock({ user, body: { pin: "123456" } }, r2);
    expect(r2.payload.secret).toBe(r1.payload.secret);

    const bad = reply();
    await wallet.unlock({ user, body: { pin: "000000" } }, bad);
    expect(bad.statusCode).toBe(403);
    expect(JSON.stringify(bad.payload)).not.toContain(r1.payload.secret);
  });

  it("gives different accounts different secrets", async () => {
    const a = await newUser();
    const b = await newUser();
    const ra = reply();
    const rb = reply();
    await wallet.unlock({ user: a, body: { pin: "123456" } }, ra);
    await wallet.unlock({ user: b, body: { pin: "123456" } }, rb);
    expect(ra.payload.secret).not.toBe(rb.payload.secret);
  });

  it("asks for a PIN to be set first", async () => {
    const r = reply();
    await wallet.unlock({ user: { id: "nopin" }, body: {} }, r);
    expect(r.statusCode).toBe(409);
    expect(r.payload.code).toBe("PIN_NOT_SET");
  });

  it("answers 429 with Retry-After when locked", async () => {
    const user = await newUser();
    for (let i = 0; i < 5; i++) {
      await wallet.unlock({ user, body: { pin: "000000" } }, reply());
    }
    const r = reply();
    await wallet.unlock({ user, body: { pin: "123456" } }, r);
    expect(r.statusCode).toBe(429);
    expect(r.headers["Retry-After"]).toBeDefined();
    expect(r.payload.secret).toBeUndefined();
  });

  it("refuses without a signed-in user", async () => {
    const r = reply();
    await wallet.unlock({ user: undefined, body: { pin: "123456" } }, r);
    expect(r.statusCode).toBe(401);
  });

  it("concurrent first unlocks agree on one secret", async () => {
    const user = await newUser();
    const rs = [reply(), reply(), reply()];
    await Promise.all(
      rs.map((r) => wallet.unlock({ user, body: { pin: "123456" } }, r)),
    );
    const secrets = new Set(rs.map((r) => r.payload?.secret));
    expect(secrets.size).toBe(1);
  });
});
