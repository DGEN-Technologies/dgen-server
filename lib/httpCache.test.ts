import { describe, expect, it } from "bun:test";
import { computeEtag, etagMatches, sendCachedJson } from "./httpCache";

describe("httpCache", () => {
  it("computes deterministic weak ETags", () => {
    const a = computeEtag('{"btc":100000}');
    const b = computeEtag('{"btc":100000}');
    const c = computeEtag('{"btc":100001}');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith('W/"')).toBe(true);
  });

  it("matches weak, strong, comma-separated, and wildcard If-None-Match", () => {
    const tag = computeEtag("hello");
    const strong = tag.replace(/^W\//, "");
    expect(etagMatches(tag, tag)).toBe(true);
    expect(etagMatches(strong, tag)).toBe(true);
    expect(etagMatches(`W/"other", ${tag}`, tag)).toBe(true);
    expect(etagMatches("*", tag)).toBe(true);
    expect(etagMatches('W/"nope"', tag)).toBe(false);
    expect(etagMatches(undefined, tag)).toBe(false);
  });

  it("returns 304 when ETag matches and 200 JSON when it does not", () => {
    const headers: Record<string, string> = {};
    let statusCode = 200;
    let body: unknown;
    const makeRes = () => ({
      header(k: string, v: string) {
        headers[k] = v;
        return this;
      },
      type(v: string) {
        headers["Content-Type"] = v;
        return this;
      },
      code(c: number) {
        statusCode = c;
        return this;
      },
      send(b?: unknown) {
        body = b;
        return b;
      },
    });

    sendCachedJson({ headers: {} }, makeRes(), { ok: 1 }, "public, max-age=30");
    expect(statusCode).toBe(200);
    expect(headers["Cache-Control"]).toBe("public, max-age=30");
    expect(headers["ETag"]).toBeTruthy();
    expect(body).toBe('{"ok":1}');

    const etag = headers["ETag"];
    statusCode = 200;
    body = "unset";
    sendCachedJson(
      { headers: { "if-none-match": etag } },
      makeRes(),
      { ok: 1 },
      "public, max-age=30",
    );
    expect(statusCode).toBe(304);
    expect(body).toBeUndefined();
  });
});
