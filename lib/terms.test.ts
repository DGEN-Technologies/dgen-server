import { describe, expect, test } from "bun:test";
import {
  normalizeTermsVersion,
  recordTermsAcceptance,
  termsFieldsForResponse,
} from "./terms";

describe("terms acceptance", () => {
  test("accepts a YYYY-MM-DD version", () => {
    expect(normalizeTermsVersion("2026-12-17")).toBe("2026-12-17");
    expect(normalizeTermsVersion(" 2026-12-17 ")).toBe("2026-12-17");
  });

  test("rejects anything else", () => {
    for (const bad of [
      undefined,
      null,
      20261217,
      "",
      "2026-12",
      "17-12-2026",
      "2026-13-01",
      "2026-02-30",
      "<script>",
      "2026-12-17T00:00:00Z",
    ]) {
      expect(normalizeTermsVersion(bad)).toBeNull();
    }
  });

  test("records the version with a server time", () => {
    const user: Record<string, any> = { id: "1" };
    const now = new Date("2026-12-17T07:00:00.000Z");
    expect(recordTermsAcceptance(user, "2026-12-17", now)).toBe(true);
    expect(user.termsVersion).toBe("2026-12-17");
    expect(user.termsAcceptedAt).toBe("2026-12-17T07:00:00.000Z");
  });

  test("does not change the user when the version is invalid", () => {
    const user: Record<string, any> = {
      termsVersion: "2026-01-26",
      termsAcceptedAt: "x",
    };
    expect(recordTermsAcceptance(user, "nope")).toBe(false);
    expect(user.termsVersion).toBe("2026-01-26");
    expect(user.termsAcceptedAt).toBe("x");
  });

  test("returns empty strings for accounts with no saved version", () => {
    expect(termsFieldsForResponse({ id: "1" })).toEqual({
      termsVersion: "",
      termsAcceptedAt: "",
    });
    expect(
      termsFieldsForResponse({
        termsVersion: "2026-12-17",
        termsAcceptedAt: "2026-12-17T07:00:00.000Z",
      }),
    ).toEqual({
      termsVersion: "2026-12-17",
      termsAcceptedAt: "2026-12-17T07:00:00.000Z",
    });
  });
});
