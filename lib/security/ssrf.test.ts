import { describe, expect, it } from "bun:test";
import {
  SsrfError,
  assertSafeUrl,
  fetchPublicJson,
  isBlockedAddress,
  safeLookup,
} from "./ssrf";

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "198.18.0.1",
    "198.19.255.255",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "fd00::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::1",
    "2001:db8::1",
    "fe80::1%eth0",
    "not-an-ip",
  ];
  for (const ip of blocked)
    it(`blocks ${ip}`, () => expect(isBlockedAddress(ip)).toBe(true));

  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "172.32.0.1",
    "198.20.0.1",
    "2606:4700:4700::1111",
    "2002:0808:0808::1",
    "::ffff:8.8.8.8",
  ];
  for (const ip of allowed)
    it(`allows ${ip}`, () => expect(isBlockedAddress(ip)).toBe(false));
});

describe("assertSafeUrl", () => {
  const rejected = [
    "http://example.com/x",
    "ftp://example.com/x",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
    "https://localhost/x",
    "https://foo.localhost/x",
    "https://mint:3338/x",
    "https://mint.railway.internal/x",
    "https://metadata.google.internal/x",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://2130706433/x",
    "https://0x7f.1/x",
    "not a url",
  ];
  for (const u of rejected)
    it(`rejects ${u}`, () => expect(() => assertSafeUrl(u)).toThrow(SsrfError));

  it("accepts a public https url", () => {
    expect(
      assertSafeUrl("https://getalby.com/.well-known/lnurlp/x").hostname,
    ).toBe("getalby.com");
  });
});

const fakeLookup =
  (address: string, family = 4) =>
  (_host: string, options: any, cb?: any) => {
    const callback = typeof options === "function" ? options : cb;
    // Re-use the real guard logic on a fixed answer.
    const { isBlockedAddress: blocked } = require("./ssrf");
    if (blocked(address)) {
      const e: any = new SsrfError("destination not allowed");
      e.code = "ESSRFBLOCKED";
      return callback(e);
    }
    if (options?.all) return callback(null, [{ address, family }]);
    callback(null, address, family);
  };

describe("fetchPublicJson", () => {
  it("refuses a hostname that resolves to a private address", async () => {
    await expect(
      fetchPublicJson("https://rebind.example.com/x", {
        lookup: fakeLookup("127.0.0.1") as any,
        timeoutMs: 2000,
      }),
    ).rejects.toThrow("destination not allowed");
  });

  it("refuses a hostname that resolves to cloud metadata", async () => {
    await expect(
      fetchPublicJson("https://meta.example.com/x", {
        lookup: fakeLookup("169.254.169.254") as any,
        timeoutMs: 2000,
      }),
    ).rejects.toThrow("destination not allowed");
  });

  it("refuses http before any network access", async () => {
    await expect(fetchPublicJson("http://example.com/x")).rejects.toThrow(
      "only https is allowed",
    );
  });
});

describe("safeLookup", () => {
  it("refuses localhost", async () => {
    const result = await new Promise<any>((resolve) =>
      safeLookup("localhost", {}, (err, address) => resolve({ err, address })),
    );
    expect(result.err?.code).toBe("ESSRFBLOCKED");
  });
});
