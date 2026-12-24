import { createHmac } from "crypto";

export const ALLOWED_CLIENT_ROUTES = [
  "/",
  "/login",
  "/send",
  "/swap",
  "/receive",
  "/settings",
  "/history",
  "/other",
] as const;

export const ALLOWED_SERVER_ROUTES = [
  "/rates",
  "/swap/currencies",
  "/swap/quote",
  "/swap/exchange",
  "/me",
  "/wallet/info",
  "/login",
] as const;

export const ALLOWED_METRICS = [
  "LCP",
  "INP",
  "long_task",
  "api_slow",
  "swap_quote_slow",
  "home_balance_ready",
  "unlock_ms",
] as const;

export const ALLOWED_CLIENT_DEVICES = ["desktop", "mobile"] as const;
export const ALLOWED_INTERNAL_DEVICES = ["desktop", "mobile", "server"] as const;

export type ClientRoute = (typeof ALLOWED_CLIENT_ROUTES)[number];
export type ServerRoute = (typeof ALLOWED_SERVER_ROUTES)[number];
export type RumMetric = (typeof ALLOWED_METRICS)[number];
export type ClientDevice = (typeof ALLOWED_CLIENT_DEVICES)[number];
export type RumDevice = (typeof ALLOWED_INTERNAL_DEVICES)[number];

export interface RumEvent {
  route: string;
  metric: RumMetric;
  durationMs: number;
  device: RumDevice;
}

export interface PerfAlertPayload {
  event: "dgen_perf_lag_alert";
  route: string;
  metric: RumMetric;
  device: RumDevice;
  windowMinutes: number;
  slowCount: number;
  totalCount: number;
  slowRatio: number;
  p75Ms: number;
  thresholdMs: number;
  timestamp: string;
}

export const METRIC_THRESHOLDS_MS: Record<RumMetric, number> = {
  LCP: 2500,
  INP: 200,
  long_task: 200,
  api_slow: 2500,
  swap_quote_slow: 2500,
  home_balance_ready: 3000,
  unlock_ms: 3000,
};

const WINDOW_MS = 30 * 60 * 1000;
const BUCKET_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
const GLOBAL_MAX_ALERTS_PER_HOUR = 5;
const MIN_SLOW_EVENTS = 20;
const MIN_SLOW_RATIO = 0.1;
const MAX_DURATION_MS = 600_000;
const MAX_SAMPLES_PER_BUCKET = 2000;
const MAX_TRACKED_BUCKETS = 200;

const ALLOWED_KEYS = new Set(["route", "metric", "durationMs", "device"]);
const CLIENT_ROUTE_SET = new Set<string>(ALLOWED_CLIENT_ROUTES);
const METRIC_SET = new Set<string>(ALLOWED_METRICS);
const CLIENT_DEVICE_SET = new Set<string>(ALLOWED_CLIENT_DEVICES);

export function validateClientRumPayload(
  body: unknown,
): { ok: true; event: RumEvent } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid payload" };
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== ALLOWED_KEYS.size) {
    return { ok: false, error: "Unexpected or missing fields" };
  }
  for (const k of keys) {
    if (!ALLOWED_KEYS.has(k)) {
      return { ok: false, error: "Unexpected field" };
    }
  }
  if (typeof obj.route !== "string" || !CLIENT_ROUTE_SET.has(obj.route)) {
    return { ok: false, error: "Invalid route" };
  }
  if (typeof obj.metric !== "string" || !METRIC_SET.has(obj.metric)) {
    return { ok: false, error: "Invalid metric" };
  }
  if (typeof obj.device !== "string" || !CLIENT_DEVICE_SET.has(obj.device)) {
    return { ok: false, error: "Invalid device" };
  }
  if (
    typeof obj.durationMs !== "number" ||
    !Number.isFinite(obj.durationMs) ||
    obj.durationMs < 0 ||
    obj.durationMs > MAX_DURATION_MS
  ) {
    return { ok: false, error: "Invalid durationMs" };
  }
  return {
    ok: true,
    event: {
      route: obj.route,
      metric: obj.metric as RumMetric,
      durationMs: Math.round(obj.durationMs),
      device: obj.device as ClientDevice,
    },
  };
}

export function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

export function signWebhookBody(body: string, secret: string): string {
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}

interface Sample {
  at: number;
  durationMs: number;
  slow: boolean;
}

export interface RumTrackerOptions {
  now?: () => number;
  fetchFn?: typeof fetch;
  getEnv?: () => { webhookUrl?: string; webhookSecret?: string };
}

export class RumLagTracker {
  private buckets = new Map<string, Sample[]>();
  private lastAlertByBucket = new Map<string, number>();
  private globalAlertTimestamps: number[] = [];
  private now: () => number;
  private fetchFn: typeof fetch;
  private getEnv: () => { webhookUrl?: string; webhookSecret?: string };

  constructor(opts: RumTrackerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.fetchFn = opts.fetchFn ?? fetch;
    this.getEnv =
      opts.getEnv ??
      (() => ({
        webhookUrl: process.env.PERF_ALERT_WEBHOOK_URL?.trim() || undefined,
        webhookSecret: process.env.PERF_ALERT_WEBHOOK_SECRET?.trim() || undefined,
      }));
  }

  public record(event: RumEvent): PerfAlertPayload | null {
    const t = this.now();
    const thresholdMs = METRIC_THRESHOLDS_MS[event.metric];
    const key = `${event.route}|${event.metric}|${event.device}`;

    let samples = this.buckets.get(key);
    if (!samples) {
      if (this.buckets.size >= MAX_TRACKED_BUCKETS) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
      samples = [];
      this.buckets.set(key, samples);
    }

    samples.push({
      at: t,
      durationMs: event.durationMs,
      slow: event.durationMs > thresholdMs,
    });

    const cutoff = t - WINDOW_MS;
    while (samples.length > 0 && samples[0].at < cutoff) {
      samples.shift();
    }
    if (samples.length > MAX_SAMPLES_PER_BUCKET) {
      samples.splice(0, samples.length - MAX_SAMPLES_PER_BUCKET);
    }

    const totalCount = samples.length;
    let slowCount = 0;
    const durations: number[] = [];
    for (const s of samples) {
      if (s.slow) slowCount++;
      durations.push(s.durationMs);
    }

    if (slowCount < MIN_SLOW_EVENTS) return null;
    const slowRatio = totalCount > 0 ? slowCount / totalCount : 0;
    if (slowRatio < MIN_SLOW_RATIO) return null;

    const p75Ms = computePercentile(durations, 75);
    if (p75Ms <= thresholdMs) return null;

    const lastBucketAlert = this.lastAlertByBucket.get(key);
    if (lastBucketAlert !== undefined && t - lastBucketAlert < BUCKET_COOLDOWN_MS) {
      return null;
    }

    const globalCutoff = t - GLOBAL_WINDOW_MS;
    this.globalAlertTimestamps = this.globalAlertTimestamps.filter(
      (ts) => ts >= globalCutoff,
    );
    if (this.globalAlertTimestamps.length >= GLOBAL_MAX_ALERTS_PER_HOUR) {
      return null;
    }

    const payload: PerfAlertPayload = {
      event: "dgen_perf_lag_alert",
      route: event.route,
      metric: event.metric,
      device: event.device,
      windowMinutes: 30,
      slowCount,
      totalCount,
      slowRatio: Math.round(slowRatio * 1000) / 1000,
      p75Ms,
      thresholdMs,
      timestamp: new Date(t).toISOString(),
    };

    const { webhookUrl, webhookSecret } = this.getEnv();
    if (!webhookUrl) {
      return null;
    }

    this.lastAlertByBucket.set(key, t);
    this.globalAlertTimestamps.push(t);
    void this.dispatchWebhook(webhookUrl, webhookSecret, payload);
    return payload;
  }

  private async dispatchWebhook(
    url: string,
    secret: string | undefined,
    payload: PerfAlertPayload,
  ): Promise<void> {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return;
      }
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (secret) {
        const signature = signWebhookBody(body, secret);
        headers["X-Hub-Signature-256"] = signature;
        headers["X-DGEN-Signature"] = signature;
      }
      await this.fetchFn(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Never throw or leak details on webhook delivery failure.
    }
  }

  public clear(): void {
    this.buckets.clear();
    this.lastAlertByBucket.clear();
    this.globalAlertTimestamps = [];
  }
}

export const rumTracker = new RumLagTracker();

const SERVER_ROUTE_SET = new Set<string>(ALLOWED_SERVER_ROUTES);

export function recordServerEndpointTiming(
  routePattern: string | undefined,
  durationMs: number,
): void {
  if (!routePattern || !SERVER_ROUTE_SET.has(routePattern)) return;
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const metric: RumMetric =
    routePattern === "/swap/quote" ? "swap_quote_slow" : "api_slow";
  rumTracker.record({
    route: routePattern,
    metric,
    durationMs: Math.round(Math.min(durationMs, MAX_DURATION_MS)),
    device: "server",
  });
}
