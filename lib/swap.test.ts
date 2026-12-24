import { beforeEach, describe, expect, it } from "bun:test";

process.env.SWAP_API_KEY = "test-key";
process.env.SWAP_PROVIDER_URL = "https://swap.example/api/v2/";

const swap = await import("./swap");

const CURRENCIES = [
  { code: "btc", network: "btc", name: "Bitcoin", networkName: "Bitcoin", deposit: true, withdrawal: true, hasExtraId: false, extraIdName: "", validationRegexp: "^(bc1)[0-9A-Za-z]{25,80}$", icon: "https://x/btc.svg", popular: true },
  { code: "btc", network: "ln", name: "Bitcoin", networkName: "Lightning", deposit: true, withdrawal: true, hasExtraId: false, extraIdName: "", validationRegexp: "^lnbc[a-z0-9]{200,500}$", icon: "", popular: true, routingTypes: ["public"] },
  { code: "usdc", network: "sol", name: "USD Coin", networkName: "Solana", deposit: true, withdrawal: true, hasExtraId: false, extraIdName: "", validationRegexp: "^[1-9A-HJ-NP-Za-km-z]{32,44}$", icon: "javascript:alert(1)", popular: true, routingTypes: ["public", "private"] },
  { code: "xlm", network: "xlm", name: "Stellar", networkName: "Stellar", deposit: true, withdrawal: true, hasExtraId: true, extraIdName: "Memo", validationRegexp: "^G[A-Z0-9]{55}$", icon: "", popular: false },
  { code: "usd", network: "usd", name: "Dollar", networkName: "", deposit: true, withdrawal: false, fiat: true, validationRegexp: "" },
];

const SOL = "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV";

let calls: { url: string; init?: RequestInit }[] = [];
let replies: Record<string, { status: number; body: unknown }> = {};

const fake = async (url: string, init?: RequestInit) => {
  calls.push({ url, init });
  const path = url.replace("https://swap.example/api/v2/", "").split("?")[0];
  const r = replies[path] || { status: 404, body: { message: "nope" } };
  return new Response(JSON.stringify(r.body), { status: r.status });
};

beforeEach(() => {
  calls = [];
  swap.clearSwapCache();
  swap.setSwapFetch(fake as any);
  replies = {
    currencies: { status: 200, body: CURRENCIES },
    partners: {
      status: 200,
      body: [
        { path: "a", reqFixedRefund: false, reqFloatRefund: true },
        { path: "b", reqFixedRefund: false, reqFloatRefund: false },
      ],
    },
    amounts: {
      status: 200,
      body: [
        { partner: "a", fixed: false, fromAmount: 0.001, toAmount: 90, min: 0.0001, max: 1, exists: true, id: "", duration: "5", supportRate: 3 },
        { partner: "b", fixed: true, fromAmount: 0.001, toAmount: 95, min: 0.0002, max: 1, exists: true, id: "rate-b", duration: "5", supportRate: 3 },
        { partner: "c", fixed: false, fromAmount: 0.001, toAmount: 0, min: 0, max: 0, exists: true, id: "" },
      ],
    },
  };
});

describe("currencies", () => {
  it("drops fiat, lowercases, and strips unsafe icons", async () => {
    const list = await swap.listCurrencies();
    expect(list.find((c) => c.code === "usd")).toBeUndefined();
    expect(list.find((c) => c.code === "usdc")!.icon).toBe("");
    expect(list.find((c) => c.code === "btc" && c.network === "btc")!.icon).toBe("https://x/btc.svg");
  });

  it("is cached so the provider is asked once", async () => {
    await swap.listCurrencies();
    await swap.listCurrencies();
    expect(calls.filter((c) => c.url.includes("currencies")).length).toBe(1);
  });

  it("sends the key in the Authorization header", async () => {
    await swap.listCurrencies();
    expect((calls[0].init!.headers as any).Authorization).toBe("test-key");
  });
});

describe("quotes", () => {
  it("returns only existing quotes, best first", async () => {
    const q = await swap.getQuotes({ fromCurrency: "btc", fromNetwork: "ln", toCurrency: "usdc", toNetwork: "sol", amount: "0.001" });
    expect(q.map((x) => x.partner)).toEqual([swap.routeId("b"), swap.routeId("a")]);
    // Partner names never leave the server.
    expect(JSON.stringify(q)).not.toContain('"b"');
    expect(q[0].rateId).toBe("rate-b");
    expect(calls.find((c) => c.url.includes("amounts"))!.url).toContain("routingType=public");
    expect(q.find((x) => x.partner === swap.routeId("a"))!.needsRefund).toBe(true);
    expect(q.find((x) => x.partner === swap.routeId("b"))!.needsRefund).toBe(false);
  });

  it("rejects unknown coins, same pair, bad amounts and injected codes", async () => {
    const base = { fromCurrency: "btc", fromNetwork: "ln", toCurrency: "usdc", toNetwork: "sol", amount: 1 };
    await expect(swap.getQuotes({ ...base, toCurrency: "doge" })).rejects.toThrow("Unsupported");
    await expect(swap.getQuotes({ ...base, toCurrency: "btc", toNetwork: "ln" })).rejects.toThrow("different");
    await expect(swap.getQuotes({ ...base, amount: -1 })).rejects.toThrow("amount");
    await expect(swap.getQuotes({ ...base, amount: "abc" })).rejects.toThrow("amount");
    await expect(swap.getQuotes({ ...base, toCurrency: "usdc&partner=x" })).rejects.toThrow("Unknown");
  });

  it("turns a provider rate limit into a friendly busy message", async () => {
    replies.amounts = { status: 429, body: { message: "Limit exceeded" } };
    await expect(
      swap.getQuotes({ fromCurrency: "btc", fromNetwork: "ln", toCurrency: "usdc", toNetwork: "sol", amount: 1 }),
    ).rejects.toThrow("busy");
  });

  it("refuses when no key is set", async () => {
    const old = process.env.SWAP_API_KEY;
    process.env.SWAP_API_KEY = "";
    await expect(swap.listCurrencies()).rejects.toThrow("not set up");
    process.env.SWAP_API_KEY = old;
  });
});

describe("create exchange", () => {
  const good = {
    partner: swap.routeId("b"), fromCurrency: "btc", fromNetwork: "ln", toCurrency: "usdc", toNetwork: "sol",
    amount: 0.001, fixed: true, rateId: "rate-b", address: SOL,
  };

  beforeEach(() => {
    replies.exchange = {
      status: 200,
      body: {
        id: "abc123", partner: "b", fixed: true, status: "waiting", rate: 95000,
        timestamps: { createdAt: "2026-12-13T00:00:00Z", expiresAt: "2026-12-13T00:20:00Z" },
        from: { code: "btc", network: "ln", amount: 0.001, preciseAmount: "0.00100000", address: "lnbc1deposit", extraId: "", transactionHash: "" },
        to: { code: "usdc", network: "sol", amount: 95, address: SOL, extraId: "", transactionHash: "" },
        blockExplorerTransactionUrl: { from: "", to: "javascript:x" },
        token: "secret-token",
      },
    };
  });

  it("checks the address and sends a clean body with the visitor IP", async () => {
    const ex = await swap.createExchange(good, { ip: "203.0.113.9", userAgent: "UA", timezone: "Australia/Perth", acceptLanguage: "en-AU,en;q=0.9" });
    const post = calls.find((c) => c.url.endsWith("/exchange"))!;
    const body = JSON.parse(String(post.init!.body));
    expect(body).toMatchObject({
      partner: "b", fixed: true, rateId: "rate-b", userIp: "203.0.113.9", amount: "0.001",
      routingType: "public", userAgent: "UA", userTimezone: "Australia/Perth", userAcceptLanguage: "en-AU,en;q=0.9",
    });
    expect("extraId" in body).toBe(false);
    expect("refund" in body).toBe(false);
    expect(ex.from.address).toBe("lnbc1deposit");
    expect(ex.final).toBe(false);
    expect((ex as any).token).toBeUndefined();
    expect((ex as any).partner).toBeUndefined();
    expect(ex.explorer.toTx).toBe("");
  });

  it("refuses a bad destination address", async () => {
    await expect(swap.createExchange({ ...good, address: "0xnotsolana" }, { ip: "1.1.1.1" })).rejects.toThrow("not a valid USDC");
    await expect(swap.createExchange({ ...good, address: `${SOL} ` + SOL }, { ip: "1.1.1.1" })).rejects.toThrow("not a valid");
  });

  it("refuses a memo on coins without one, and drops rateId on floating rates", async () => {
    await expect(swap.createExchange({ ...good, extraId: "123" }, { ip: "1.1.1.1" })).rejects.toThrow("memo");
    await swap.createExchange({ ...good, fixed: false }, { ip: "bad ip", timezone: "../etc" });
    const body = JSON.parse(String(calls.find((c) => c.url.endsWith("/exchange"))!.init!.body));
    expect("rateId" in body).toBe(false);
    expect(body.userIp).toBe("127.0.0.1");
    expect(body.userTimezone).toBe("UTC");
  });

  it("only allows private routing when both coins support it", async () => {
    await expect(swap.createExchange({ ...good, routingType: "private" }, { ip: "1.1.1.1" })).rejects.toThrow("Private routing");
  });

  it("keeps the precise deposit amount and treats expired as still open", async () => {
    const ex = await swap.createExchange(good, { ip: "1.1.1.1" });
    expect(ex.from.preciseAmount).toBe("0.00100000");
    expect(swap.FINAL_STATUSES.has("expired")).toBe(false);
  });

  it("refuses a route id that matches no partner", async () => {
    await expect(swap.createExchange({ ...good, partner: "r000000000000" }, { ip: "1.1.1.1" })).rejects.toThrow("no longer available");
    await expect(swap.createExchange({ ...good, partner: "changenow" }, { ip: "1.1.1.1" })).rejects.toThrow("Pick a rate");
  });

  it("is off when the provider address is missing or not https", async () => {
    const old = process.env.SWAP_PROVIDER_URL;
    process.env.SWAP_PROVIDER_URL = "http://swap.example/api/v2/";
    expect(swap.swapConfigured()).toBe(false);
    process.env.SWAP_PROVIDER_URL = old;
    expect(swap.swapConfigured()).toBe(true);
  });

  it("refuses odd swap ids before calling out", async () => {
    await expect(swap.getExchange("../currencies")).rejects.toThrow("Bad swap id");
  });
});

describe("addressLooksValid", () => {
  it("accepts on a broken pattern but still blocks spaces", () => {
    expect(swap.addressLooksValid("abc", "([")).toBe(true);
    expect(swap.addressLooksValid("a b", "")).toBe(false);
    expect(swap.addressLooksValid("", "")).toBe(false);
  });
});

describe("getQuotes parallelization", () => {

  it("fetches quote amounts and partner rules in parallel and tolerates partner errors", async () => {
    let releaseAmounts!: () => void;
    let amountsStarted = false;
    let partnersStartedBeforeAmountsResolved = false;

    swap.setSwapFetch((async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const path = url.replace("https://swap.example/api/v2/", "").split("?")[0];
      if (path === "amounts") {
        amountsStarted = true;
        await new Promise<void>((r) => {
          releaseAmounts = r;
        });
        return new Response(
          JSON.stringify([
            {
              partner: "p1",
              fixed: false,
              fromAmount: 0.1,
              toAmount: 500,
              min: 0.001,
              max: 1,
              duration: "5-10",
              id: "r1",
              supportRate: 2,
              routingType: "public",
            },
          ]),
          { status: 200 },
        );
      }
      if (path === "partners") {
        partnersStartedBeforeAmountsResolved = amountsStarted;
        releaseAmounts();
        return new Response(JSON.stringify({ message: "down" }), { status: 503 });
      }
      const r = replies[path] || { status: 404, body: { message: "nope" } };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as any);

    const quotes = await swap.getQuotes({
      fromCurrency: "btc",
      fromNetwork: "btc",
      toCurrency: "usdc",
      toNetwork: "sol",
      amount: "0.1",
    });

    expect(partnersStartedBeforeAmountsResolved).toBe(true);
    expect(quotes.length).toBe(1);
    expect(quotes[0].toAmount).toBe(500);
    expect(quotes[0].needsRefund).toBe(false);
  });

});
