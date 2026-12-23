import { describe, expect, it } from "bun:test";
import { swapAddressOk } from "./swapAddress";

const ln = {
  code: "btc",
  network: "ln",
  validationRegexp: "^lnbc[a-z0-9]{200,500}$",
};
const liquid = { code: "btc", network: "liquid", validationRegexp: "" };
const pls = { code: "pls", network: "pls", validationRegexp: "" };
const shortInvoice =
  "lnbc10u1p3pj2570pp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h8z";

describe("swapAddressOk", () => {
  it("accepts shorter Lightning invoices and rejects Lightning Addresses", () => {
    expect(swapAddressOk(shortInvoice, ln)).toBe(true);
    expect(swapAddressOk("user@breez.tips", ln)).toBe(false);
  });
  it("checks Liquid addresses when the provider pattern is empty", () => {
    expect(
      swapAddressOk("ex1q0apadwlagnz98su7uuzhy7j9cfxelv9ldt7w4m", liquid),
    ).toBe(true);
    expect(
      swapAddressOk(
        "VJLADneRf3qkoRFmaJKgV53rdDaE4ASrQXpTTPsexW92Cn9rAeo8rKg1GBXAhJbBRfvZnmx1bsqzXggh",
        liquid,
      ),
    ).toBe(true);
    expect(swapAddressOk("not-an-address", liquid)).toBe(false);
  });
  it("checks PulseChain addresses as EVM addresses", () => {
    expect(
      swapAddressOk("0xd1dE450DE86B156719a0fCEe1A0f6A12cFE14C61", pls),
    ).toBe(true);
    expect(swapAddressOk("not-a-valid-pls-addr", pls)).toBe(false);
  });
});
