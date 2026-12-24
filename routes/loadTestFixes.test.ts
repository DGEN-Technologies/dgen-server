import { afterAll, beforeAll, describe, expect, it } from "bun:test";

/**
 * Load test fixes (Dec 2026):
 * - GET /me no longer waits 5 seconds on the archive Redis.
 * - POST /register answers 400 (not 500) for invalid usernames.
 * - Rate-limited POST /login answers 429 (not 500).
 * - Passwords of 8 or more characters are accepted, shorter ones get 400.
 * Starts the real server against a local Redis (localhost:6379).
 */

const uniq = () => Math.random().toString(16).slice(2, 10);

let redisUp = false;
let redis: any;
try {
  const { createClient } = await import("redis");
  redis = createClient({
    url: "redis://localhost:6379",
    socket: { connectTimeout: 1500, reconnectStrategy: false },
  });
  redis.on("error", () => {});
  await redis.connect();
  redisUp = (await redis.ping()) === "PONG";
} catch {
  redisUp = false;
}
const maybe = redisUp ? describe : describe.skip;

type Server = {
  base: string;
  proc: ReturnType<typeof Bun.spawn>;
  port: number;
};

async function startServer(
  port: number,
  extraEnv: Record<string, string | undefined>,
): Promise<Server> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...extraEnv }))
    if (typeof v === "string") env[k] = v;
  for (const [k, v] of Object.entries(extraEnv))
    if (v === undefined) delete env[k];
  const proc = Bun.spawn(["bun", "index.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...env, PORT: String(port) },
    stdout: "ignore",
    stderr: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(base + "/health")).ok) return { base, proc, port };
    } catch {}
    await Bun.sleep(500);
  }
  throw new Error("server did not start");
}

async function stopServer(s?: Server) {
  if (!s) return;
  try {
    process.kill(-s.proc.pid, "SIGKILL");
  } catch {}
  try {
    s.proc.kill("SIGKILL");
  } catch {}
  await s.proc.exited;
  Bun.spawnSync(["fuser", "-k", "-9", `${s.port}/tcp`], {
    stdout: "ignore",
    stderr: "ignore",
  });
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const started = performance.now();
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const ms = performance.now() - started;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text, ms };
}

const PROD_ENV = {
  NODE_ENV: "production",
  HTTPS: "true",
  URL: "http://localhost",
  JWT_SECRET: "a".repeat(64),
  SESSION_SECRET: "b".repeat(64),
  ADMIN_PASSWORD: "long-admin-password-123",
};

// ---------------------------------------------------------------------------
// Development server: register, login and password rules.
// ---------------------------------------------------------------------------
let dev: Server;
const GOOD_PASSWORD = "correct-horse-battery";

beforeAll(async () => {
  if (!redisUp) return;
  dev = await startServer(3194, { NODE_ENV: "development" });
});

afterAll(async () => {
  await stopServer(dev);
  if (redisUp) await redis?.quit().catch(() => {});
});

maybe("POST /register validation", () => {
  it("returns 400 with a clear message for a username containing an underscore", async () => {
    const r = await call(dev.base, "POST", "/register", {
      user: { username: "ltreg1_" + uniq(), password: GOOD_PASSWORD },
    });
    expect(r.status).toBe(400);
    expect(r.text).toContain("letters and numbers");
  });

  it("returns 400 for other invalid usernames", async () => {
    for (const username of ["bad-name", "a", "x".repeat(31), "with space!"]) {
      const r = await call(dev.base, "POST", "/register", {
        user: { username, password: GOOD_PASSWORD },
      });
      expect(r.status).toBe(400);
    }
  });

  it("returns 400 when the user object is missing", async () => {
    const r = await call(dev.base, "POST", "/register", {});
    expect(r.status).toBe(400);
  });

  it("returns 400 when the username is already taken", async () => {
    const username = "t" + uniq();
    const a = await call(dev.base, "POST", "/register", {
      user: { username, password: GOOD_PASSWORD },
    });
    expect(a.status).toBe(200);
    const b = await call(dev.base, "POST", "/register", {
      user: { username, password: GOOD_PASSWORD },
    });
    expect(b.status).toBe(400);
    expect(b.text).toContain("taken");
  });

  it("still registers a valid username", async () => {
    const r = await call(dev.base, "POST", "/register", {
      user: { username: "t" + uniq(), password: GOOD_PASSWORD },
    });
    expect(r.status).toBe(200);
    expect(typeof r.data.token).toBe("string");
  });
});

maybe("password minimum length is 8", () => {
  it("rejects a 7 character password on register with 400", async () => {
    const r = await call(dev.base, "POST", "/register", {
      user: { username: "t" + uniq(), password: "abc1234" },
    });
    expect(r.status).toBe(400);
    expect(r.text).toContain("at least 8 characters");
  });

  it("accepts an 8 character password on register and login", async () => {
    const username = "t" + uniq();
    const r = await call(dev.base, "POST", "/register", {
      user: { username, password: "abcd1234" },
    });
    expect(r.status).toBe(200);
    const login = await call(dev.base, "POST", "/login", {
      username,
      password: "abcd1234",
    });
    expect(login.status).toBe(200);
  });

  it("rejects 7 and accepts 8 characters on password change (/user)", async () => {
    const username = "t" + uniq();
    const reg = await call(dev.base, "POST", "/register", {
      user: { username, password: GOOD_PASSWORD },
    });
    expect(reg.status).toBe(200);
    const token = reg.data.token;
    const short = await call(
      dev.base,
      "POST",
      "/user",
      {
        username,
        password: "abc1234",
        confirm: "abc1234",
        currentPassword: GOOD_PASSWORD,
      },
      token,
    );
    expect(short.status).toBe(400);
    expect(short.text).toContain("at least 8 characters");
    const ok = await call(
      dev.base,
      "POST",
      "/user",
      {
        username,
        password: "abcd1234",
        confirm: "abcd1234",
        currentPassword: GOOD_PASSWORD,
      },
      token,
    );
    expect(ok.status).toBe(200);
    const login = await call(dev.base, "POST", "/login", {
      username,
      password: "abcd1234",
    });
    expect(login.status).toBe(200);
  });

  it("lets an existing user with a shorter legacy password log in", async () => {
    const username = "t" + uniq();
    const reg = await call(dev.base, "POST", "/register", {
      user: { username, password: GOOD_PASSWORD },
    });
    expect(reg.status).toBe(200);
    const key = "user:" + reg.data.id;
    const stored = JSON.parse(await redis.get(key));
    stored.password = await Bun.password.hash("abc123", {
      algorithm: "bcrypt",
      cost: 12,
    });
    await redis.set(key, JSON.stringify(stored));
    const login = await call(dev.base, "POST", "/login", {
      username,
      password: "abc123",
    });
    expect(login.status).toBe(200);
  });

  it("rejects 7 and accepts 8 characters on password reset (/reset)", async () => {
    const username = "t" + uniq();
    const reg = await call(dev.base, "POST", "/register", {
      user: { username, password: GOOD_PASSWORD },
    });
    expect(reg.status).toBe(200);
    const id = reg.data.id;

    const code1 = "c" + uniq();
    await redis.set(`reset:${code1}`, JSON.stringify(id), { EX: 300 });
    const short = await call(dev.base, "POST", "/reset", {
      code: code1,
      password: "abc1234",
    });
    expect(short.status).toBe(400);
    expect(short.text).toContain("at least 8 characters");

    const code2 = "c" + uniq();
    await redis.set(`reset:${code2}`, JSON.stringify(id), { EX: 300 });
    const ok = await call(dev.base, "POST", "/reset", {
      code: code2,
      password: "abcd1234",
    });
    expect(ok.status).toBe(200);
    const login = await call(dev.base, "POST", "/login", {
      username,
      password: "abcd1234",
    });
    expect(login.status).toBe(200);
  });
});

maybe("POST /login rate limit", () => {
  it("answers 429, not 500, when the route rate limit is exceeded", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await call(dev.base, "POST", "/login", {
        username: "nobody" + uniq(),
        password: "wrong-password-xx",
      });
      statuses.push(r.status);
    }
    expect(statuses).not.toContain(500);
    expect(statuses).toContain(429);
  });

  it("answers 400, not 500, for a malformed JSON body", async () => {
    await Bun.sleep(5100);
    const res = await fetch(dev.base + "/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  }, 20000);
});

// ---------------------------------------------------------------------------
// Production servers: archive Redis behaviour on GET /me.
// ---------------------------------------------------------------------------
maybe("GET /me archive Redis", () => {
  it("is fast when ARCHIVE_REDIS_URL is not set", async () => {
    const s = await startServer(3193, {
      ...PROD_ENV,
      ARCHIVE_REDIS_URL: undefined,
    });
    try {
      const reg = await call(s.base, "POST", "/register", {
        user: { username: "t" + uniq(), password: GOOD_PASSWORD },
      });
      expect(reg.status).toBe(200);
      for (let i = 0; i < 3; i++) {
        const me = await call(s.base, "GET", "/me", undefined, reg.data.token);
        expect(me.status).toBe(200);
        expect(me.ms).toBeLessThan(1000);
        expect(Number(me.data.locked)).toBe(0);
      }
    } finally {
      await stopServer(s);
    }
  }, 40000);

  it("is fast when ARCHIVE_REDIS_URL is blank", async () => {
    const s = await startServer(3192, {
      ...PROD_ENV,
      ARCHIVE_REDIS_URL: "   ",
    });
    try {
      const reg = await call(s.base, "POST", "/register", {
        user: { username: "t" + uniq(), password: GOOD_PASSWORD },
      });
      const me = await call(s.base, "GET", "/me", undefined, reg.data.token);
      expect(me.status).toBe(200);
      expect(me.ms).toBeLessThan(1000);
    } finally {
      await stopServer(s);
    }
  }, 40000);

  it("waits at most about 500 ms when the archive is unreachable, then opens the circuit", async () => {
    // Nothing listens on port 6399.
    const s = await startServer(3191, {
      ...PROD_ENV,
      ARCHIVE_REDIS_URL: "redis://localhost:6399",
    });
    try {
      const reg = await call(s.base, "POST", "/register", {
        user: { username: "t" + uniq(), password: GOOD_PASSWORD },
      });
      expect(reg.status).toBe(200);
      const times: number[] = [];
      for (let i = 0; i < 6; i++) {
        const me = await call(s.base, "GET", "/me", undefined, reg.data.token);
        expect(me.status).toBe(200);
        expect(Number(me.data.locked)).toBe(0);
        times.push(me.ms);
      }
      // No call waits anywhere near the old 5 seconds.
      for (const t of times) expect(t).toBeLessThan(1500);
      // After 3 failures the circuit is open, so later calls return at once.
      for (const t of times.slice(3)) expect(t).toBeLessThan(300);
    } finally {
      await stopServer(s);
    }
  }, 40000);

  it("reads the locked balance when the archive is reachable", async () => {
    const s = await startServer(3190, {
      ...PROD_ENV,
      ARCHIVE_REDIS_URL: "redis://localhost:6380",
    });
    let archive: any;
    try {
      const { createClient } = await import("redis");
      archive = createClient({ url: "redis://localhost:6380" });
      archive.on("error", () => {});
      try {
        await archive.connect();
      } catch {
        return; // no archive Redis on 6380 here
      }
      const reg = await call(s.base, "POST", "/register", {
        user: { username: "t" + uniq(), password: GOOD_PASSWORD },
      });
      expect(reg.status).toBe(200);
      await archive.set(`balance:${reg.data.id}`, "1234");
      const me = await call(s.base, "GET", "/me", undefined, reg.data.token);
      expect(me.status).toBe(200);
      // The account is not blacklisted, so a locked balance is cleared.
      expect(Number(me.data.locked)).toBe(0);
      await archive.del(`balance:${reg.data.id}`);
    } finally {
      await archive?.quit().catch(() => {});
      await stopServer(s);
    }
  }, 40000);
});
