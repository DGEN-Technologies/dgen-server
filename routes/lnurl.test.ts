import { describe, expect, it } from "bun:test";
import { bech32 } from "bech32";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

const {
  default: lnurl,
  pickLnurlFields,
  parseLightningAddress,
} = await import("./lnurl");

const encode = (url: string) =>
  bech32.encode("lnurl", bech32.toWords(Buffer.from(url)), 20000);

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

describe("GET /decode SSRF guard", () => {
  const internal = [
    "http://mint:3338/v1/info",
    "https://mint:3338/v1/info",
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1:6379/",
    "https://[::1]/",
    "https://redis.railway.internal/",
    "https://localhost/",
  ];
  for (const url of internal)
    it(`refuses ${url}`, async () => {
      const res = reply();
      await lnurl.decode({ query: { text: encode(url) } }, res);
      expect(res.statusCode).toBe(502);
      expect(String(res.payload)).toContain("lnurl lookup failed");
    });

  it("rejects text that is not an lnurl", async () => {
    const res = reply();
    await lnurl.decode({ query: { text: "nope" } }, res);
    expect(res.statusCode).toBe(400);
  });

  it("rejects a missing parameter", async () => {
    const res = reply();
    await lnurl.decode({ query: {} }, res);
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /encode", () => {
  it("rejects an address on an internal host", async () => {
    for (const address of [
      "a@localhost",
      "a@mint",
      "a@127.0.0.1",
      "a@x.internal",
    ]) {
      const res = reply();
      await lnurl.encode({ query: { address } }, res);
      expect([400, 502]).toContain(res.statusCode);
    }
  });

  it("parses lightning addresses strictly", () => {
    expect(parseLightningAddress("Alice@GetAlby.com")).toEqual({
      name: "alice",
      domain: "getalby.com",
    });
    expect(parseLightningAddress("a@b@c.com")).toBeNull();
    expect(parseLightningAddress("a/../b@c.com")).toBeNull();
    expect(parseLightningAddress("a@-bad.com")).toBeNull();
    expect(parseLightningAddress(undefined)).toBeNull();
  });
});

describe("pickLnurlFields", () => {
  it("returns only LNURL fields", () => {
    expect(
      pickLnurlFields({
        tag: "payRequest",
        callback: "https://x.com/cb",
        minSendable: 1000,
        maxSendable: 2000,
        metadata: "[]",
        secret: "leak",
      }),
    ).toEqual({
      tag: "payRequest",
      callback: "https://x.com/cb",
      minSendable: 1000,
      maxSendable: 2000,
      metadata: "[]",
    });
  });

  it("rejects non object bodies", () => {
    expect(() => pickLnurlFields("text")).toThrow();
    expect(() => pickLnurlFields([1])).toThrow();
  });
});
