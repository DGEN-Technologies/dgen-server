import { beforeEach, describe, expect, it } from "bun:test";
import { lnProxy, setLnProxyForward, upstreamPath, visitorIp } from "./lnproxy";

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

let seen: any[] = [];
beforeEach(() => {
  seen = [];
  process.env.LNURL_PUBLIC_DOMAIN = "DGENtech.io";
  process.env.BREEZ_LNURL_PROXY_SECRET = "s3cret";
  setLnProxyForward(async (o) => {
    seen.push(o);
    return { status: 200, contentType: "application/json", body: Buffer.from('{"tag":"payRequest"}') };
  });
});

describe("upstreamPath", () => {
  it("allows only the three LNURL path families", () => {
    expect(upstreamPath("/ln-proxy/.well-known/lnurlp/alice")).toBe("/.well-known/lnurlp/alice");
    expect(upstreamPath("/ln-proxy/lnurlpay/alice/invoice?amount=1000&comment=hi%20there")).toBe(
      "/lnurlpay/alice/invoice?amount=1000&comment=hi%20there",
    );
    expect(upstreamPath("/ln-proxy/admin")).toBeNull();
    expect(upstreamPath("/ln-proxy/lnurlp/../../etc")).toBeNull();
    expect(upstreamPath("/ln-proxy/lnurlp/a?x=<script>")).toBeNull();
    expect(upstreamPath("/ln-proxy/lnurlp/")).toBeNull();
  });
});

describe("visitorIp", () => {
  it("prefers Netlify's client IP, then the first forwarded hop", () => {
    expect(visitorIp({ "x-nf-client-connection-ip": "203.0.113.5", "x-forwarded-for": "1.1.1.1" })).toBe("203.0.113.5");
    expect(visitorIp({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" })).toBe("198.51.100.7");
    expect(visitorIp({ "x-forwarded-for": "bad value" })).toBe("");
  });
});

describe("lnProxy", () => {
  it("forwards with our Host, the shared secret and only the visitor IP", async () => {
    const res = reply();
    await lnProxy({ url: "/ln-proxy/.well-known/lnurlp/alice", headers: { "x-forwarded-for": "203.0.113.9, 10.1.1.1" } }, res);
    expect(res.statusCode).toBe(200);
    expect(seen[0].headers.Host).toBe("dgentech.io");
    expect(seen[0].headers["X-Breez-Reverse-Proxy-Shared-Secret"]).toBe("s3cret");
    expect(seen[0].headers["X-Forwarded-For"]).toBe("203.0.113.9");
    expect(res.headers["Cache-Control"]).toBe("no-store");
  });

  it("does nothing until both settings exist", async () => {
    process.env.BREEZ_LNURL_PROXY_SECRET = "";
    const res = reply();
    await lnProxy({ url: "/ln-proxy/lnurlp/alice", headers: {} }, res);
    expect(res.statusCode).toBe(503);
    expect(seen.length).toBe(0);
  });

  it("refuses other paths and reports upstream failure", async () => {
    let res = reply();
    await lnProxy({ url: "/ln-proxy/users", headers: {} }, res);
    expect(res.statusCode).toBe(404);
    setLnProxyForward(async () => {
      throw new Error("down");
    });
    res = reply();
    await lnProxy({ url: "/ln-proxy/lnurlp/alice", headers: {} }, res);
    expect(res.statusCode).toBe(502);
  });
});
