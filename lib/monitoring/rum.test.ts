import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import {
  METRIC_THRESHOLDS_MS,
  RumLagTracker,
  computePercentile,
  signWebhookBody,
  validateClientRumPayload,
} from "./rum";
import rumRoute from "../../routes/rum";

describe("validateClientRumPayload", () => {
  it("accepts strictly valid client RUM payloads", () => {
    const res = validateClientRumPayload({
      route: "/swap",
      metric: "swap_quote_slow",
      durationMs: 2810.4,
      device: "mobile",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.event).toEqual({
        route: "/swap",
        metric: "swap_quote_slow",
        durationMs: 2810,
        device: "mobile",
      });
    }
  });

  it("rejects unexpected fields, non-allowlisted routes, invalid metrics, or server device", () => {
    expect(
      validateClientRumPayload({
        route: "/swap",
        metric: "LCP",
        durationMs: 1000,
        device: "desktop",
        username: "alice",
      }).ok,
    ).toBe(false);

    expect(
      validateClientRumPayload({
        route: "/alice/profile",
        metric: "LCP",
        durationMs: 1000,
        device: "desktop",
      }).ok,
    ).toBe(false);

    expect(
      validateClientRumPayload({
        route: "/",
        metric: "custom_metric",
        durationMs: 1000,
        device: "desktop",
      }).ok,
    ).toBe(false);

    expect(
      validateClientRumPayload({
        route: "/",
        metric: "LCP",
        durationMs: 1000,
        device: "server",
      }).ok,
    ).toBe(false);

    expect(
      validateClientRumPayload({
        route: "/",
        metric: "LCP",
        durationMs: -1,
        device: "desktop",
      }).ok,
    ).toBe(false);

    expect(
      validateClientRumPayload({
        route: "/",
        metric: "LCP",
        durationMs: 999_999,
        device: "desktop",
      }).ok,
    ).toBe(false);
  });
});

describe("routes/rum ingest", () => {
  it("returns 204 for valid JSON object or sendBeacon string and 400 for invalid payloads", async () => {
    const run = async (body: unknown) => {
      let status = 200;
      let sent: unknown;
      const res = {
        code(c: number) {
          status = c;
          return this;
        },
        send(v?: unknown) {
          sent = v;
          return v;
        },
      };
      await rumRoute.ingest({ body }, res);
      return { status, sent };
    };

    expect(
      (
        await run({
          route: "/login",
          metric: "LCP",
          durationMs: 950,
          device: "desktop",
        })
      ).status,
    ).toBe(204);

    expect(
      (
        await run(
          JSON.stringify({
            route: "/swap",
            metric: "swap_quote_slow",
            durationMs: 3100,
            device: "mobile",
          }),
        )
      ).status,
    ).toBe(204);

    expect((await run({ route: "/secret", metric: "LCP", durationMs: 100, device: "desktop" })).status).toBe(400);
    expect((await run("{bad json")).status).toBe(400);
  });
});

describe("RumLagTracker rolling window, thresholds, cooldown, cap, and webhook", () => {
  it("computes p75 accurately", () => {
    expect(computePercentile([100, 200, 300, 400], 75)).toBe(300);
    expect(computePercentile([10, 20, 30, 40, 50, 60, 70, 80], 75)).toBe(60);
  });

  it("is a no-op when PERF_ALERT_WEBHOOK_URL is unset", () => {
    let called = 0;
    const tracker = new RumLagTracker({
      now: () => 1_700_000_000_000,
      fetchFn: (async () => {
        called++;
        return new Response("ok");
      }) as any,
      getEnv: () => ({ webhookUrl: undefined, webhookSecret: undefined }),
    });

    for (let i = 0; i < 25; i++) {
      const alert = tracker.record({
        route: "/swap",
        metric: "swap_quote_slow",
        durationMs: 3500,
        device: "mobile",
      });
      expect(alert).toBeNull();
    }
    expect(called).toBe(0);
  });

  it("triggers only when >=20 slow events, >=10% slow ratio, and p75 > threshold, and signs payload", async () => {
    let now = 1_700_000_000_000;
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const secret = "test-webhook-secret";

    const tracker = new RumLagTracker({
      now: () => now,
      fetchFn: (async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          headers: (init?.headers || {}) as Record<string, string>,
          body: String(init?.body || ""),
        });
        return new Response("ok");
      }) as any,
      getEnv: () => ({
        webhookUrl: "https://alerts.example.com/perf",
        webhookSecret: secret,
      }),
    });

    // 19 slow events: below minimum of 20 -> no alert
    for (let i = 0; i < 19; i++) {
      expect(
        tracker.record({
          route: "/swap",
          metric: "swap_quote_slow",
          durationMs: 3200,
          device: "mobile",
        }),
      ).toBeNull();
    }
    expect(calls.length).toBe(0);

    // 20th slow event -> triggers alert
    const alert = tracker.record({
      route: "/swap",
      metric: "swap_quote_slow",
      durationMs: 3400,
      device: "mobile",
    });
    expect(alert).not.toBeNull();
    expect(alert).toEqual({
      event: "dgen_perf_lag_alert",
      route: "/swap",
      metric: "swap_quote_slow",
      device: "mobile",
      windowMinutes: 30,
      slowCount: 20,
      totalCount: 20,
      slowRatio: 1,
      p75Ms: 3200,
      thresholdMs: METRIC_THRESHOLDS_MS.swap_quote_slow,
      timestamp: new Date(now).toISOString(),
    });

    await Promise.resolve();
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("https://alerts.example.com/perf");
    expect(calls[0].headers["X-DGEN-Signature"]).toBe(
      signWebhookBody(calls[0].body, secret),
    );
    expect(calls[0].headers["X-Hub-Signature-256"]).toBe(
      signWebhookBody(calls[0].body, secret),
    );

    // Within 6-hour cooldown: no second alert for same bucket
    now += 2 * 60 * 60 * 1000;
    for (let i = 0; i < 25; i++) {
      expect(
        tracker.record({
          route: "/swap",
          metric: "swap_quote_slow",
          durationMs: 3800,
          device: "mobile",
        }),
      ).toBeNull();
    }
    expect(calls.length).toBe(1);

    // After 6-hour cooldown: alerts again once 20 slow events accumulate in new 30-min window
    now += 4 * 60 * 60 * 1000 + 1000;
    let secondAlert = null;
    for (let i = 0; i < 20; i++) {
      secondAlert = tracker.record({
        route: "/swap",
        metric: "swap_quote_slow",
        durationMs: 3900,
        device: "mobile",
      });
    }
    expect(secondAlert).not.toBeNull();
    await Promise.resolve();
    expect(calls.length).toBe(2);
  });

  it("does not trigger when slow ratio < 10% or p75 <= threshold", () => {
    const tracker = new RumLagTracker({
      now: () => 1_700_000_000_000,
      fetchFn: (async () => new Response("ok")) as any,
      getEnv: () => ({ webhookUrl: "https://alerts.example.com/perf" }),
    });

    // 200 fast events + 20 slow events -> slowRatio = 20/220 = 9.1% (< 10%) and p75 is fast
    for (let i = 0; i < 200; i++) {
      expect(
        tracker.record({ route: "/", metric: "LCP", durationMs: 800, device: "desktop" }),
      ).toBeNull();
    }
    for (let i = 0; i < 20; i++) {
      expect(
        tracker.record({ route: "/", metric: "LCP", durationMs: 3500, device: "desktop" }),
      ).toBeNull();
    }
  });

  it("expires events outside the 30-minute rolling window", () => {
    let now = 1_700_000_000_000;
    const tracker = new RumLagTracker({
      now: () => now,
      fetchFn: (async () => new Response("ok")) as any,
      getEnv: () => ({ webhookUrl: "https://alerts.example.com/perf" }),
    });

    for (let i = 0; i < 15; i++) {
      tracker.record({ route: "/send", metric: "INP", durationMs: 450, device: "mobile" });
    }
    // Advance 31 minutes: previous 15 expire
    now += 31 * 60 * 1000;
    for (let i = 0; i < 10; i++) {
      expect(
        tracker.record({ route: "/send", metric: "INP", durationMs: 450, device: "mobile" }),
      ).toBeNull();
    }
  });

  it("enforces global cap of max 5 alerts per hour across different buckets", async () => {
    const now = 1_700_000_000_000;
    let sent = 0;
    const tracker = new RumLagTracker({
      now: () => now,
      fetchFn: (async () => {
        sent++;
        return new Response("ok");
      }) as any,
      getEnv: () => ({ webhookUrl: "https://alerts.example.com/perf" }),
    });

    const routes = ["/", "/login", "/send", "/swap", "/receive", "/settings"] as const;
    let fired = 0;
    for (const route of routes) {
      for (let i = 0; i < 20; i++) {
        const res = tracker.record({
          route,
          metric: "LCP",
          durationMs: 4000,
          device: "mobile",
        });
        if (res) fired++;
      }
    }
    await Promise.resolve();
    expect(fired).toBe(5);
    expect(sent).toBe(5);
  });

  it("sends both X-Hub-Signature-256 and X-DGEN-Signature with the exact HMAC-SHA256 of the raw body when the secret is set", async () => {
    const now = 1_700_000_000_000;
    const calls: { headers: Record<string, string>; body: string }[] = [];
    const secret = "hub-signature-test-secret";
    const tracker = new RumLagTracker({
      now: () => now,
      fetchFn: (async (_url: string, init?: RequestInit) => {
        calls.push({
          headers: (init?.headers || {}) as Record<string, string>,
          body: String(init?.body || ""),
        });
        return new Response("ok");
      }) as any,
      getEnv: () => ({
        webhookUrl: "https://alerts.example.com/perf",
        webhookSecret: secret,
      }),
    });

    for (let i = 0; i < 20; i++) {
      tracker.record({
        route: "/receive",
        metric: "LCP",
        durationMs: 4200,
        device: "desktop",
      });
    }
    await Promise.resolve();
    expect(calls.length).toBe(1);

    const expected =
      "sha256=" +
      createHmac("sha256", secret).update(calls[0].body).digest("hex");
    expect(calls[0].headers["X-Hub-Signature-256"]).toBe(expected);
    expect(calls[0].headers["X-DGEN-Signature"]).toBe(expected);
    expect(/^sha256=[0-9a-f]{64}$/.test(expected)).toBe(true);
  });

  it("sends no signature headers when PERF_ALERT_WEBHOOK_SECRET is unset", async () => {
    const now = 1_700_000_000_000;
    const calls: { headers: Record<string, string>; body: string }[] = [];
    const tracker = new RumLagTracker({
      now: () => now,
      fetchFn: (async (_url: string, init?: RequestInit) => {
        calls.push({
          headers: (init?.headers || {}) as Record<string, string>,
          body: String(init?.body || ""),
        });
        return new Response("ok");
      }) as any,
      getEnv: () => ({ webhookUrl: "https://alerts.example.com/perf" }),
    });

    for (let i = 0; i < 20; i++) {
      tracker.record({
        route: "/history",
        metric: "INP",
        durationMs: 900,
        device: "mobile",
      });
    }
    await Promise.resolve();
    expect(calls.length).toBe(1);
    expect(calls[0].headers["X-Hub-Signature-256"]).toBeUndefined();
    expect(calls[0].headers["X-DGEN-Signature"]).toBeUndefined();
  });
});
