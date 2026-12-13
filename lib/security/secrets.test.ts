import { afterEach, describe, expect, it } from "bun:test";
import jsonwebtoken from "jsonwebtoken";
import { getConfig } from "../config-loader";
import { jwtSecretProvider, verifyJwt } from "./secrets";
import { authenticateNotify, createWebhookToken } from "./webhookAuth";

const OLD = "old-secret-old-secret-old-secret-old-secret";
const OTHER = "someone-elses-secret-someone-elses-secret!!";

afterEach(() => {
  delete process.env.JWT_SECRET_PREVIOUS;
});

const provider = (token: string) =>
  new Promise<string | undefined>((resolve) =>
    jwtSecretProvider(null, token, (_e, s) => resolve(s)),
  );

describe("JWT rotation", () => {
  it("accepts tokens from the current secret", () => {
    const t = jsonwebtoken.sign({ id: "u1" }, getConfig().jwt);
    expect(verifyJwt(t).id).toBe("u1");
  });

  it("accepts tokens from JWT_SECRET_PREVIOUS only while it is set", async () => {
    const t = jsonwebtoken.sign({ id: "u2" }, OLD);
    expect(() => verifyJwt(t)).toThrow();
    process.env.JWT_SECRET_PREVIOUS = OLD;
    expect(verifyJwt(t).id).toBe("u2");
    expect(await provider(t)).toBe(OLD);
  });

  it("never accepts a token signed with an unknown secret", async () => {
    process.env.JWT_SECRET_PREVIOUS = OLD;
    const t = jsonwebtoken.sign({ id: "u3" }, OTHER);
    expect(() => verifyJwt(t)).toThrow();
    expect(await provider(t)).toBe(getConfig().jwt);
  });

  it("ignores a too-short previous secret", () => {
    process.env.JWT_SECRET_PREVIOUS = "short";
    const t = jsonwebtoken.sign({ id: "u4" }, "short");
    expect(() => verifyJwt(t)).toThrow();
  });
});

describe("webhook secret rotation", () => {
  it("accepts links made with the previous secret during a rotation", () => {
    const env = { BREEZ_WEBHOOK_SECRET: OTHER, BREEZ_WEBHOOK_SECRET_PREVIOUS: OLD };
    const token = createWebhookToken(OLD, "user1");
    expect(authenticateNotify({ user: "user1", token }, env)).toBe("user1");
    expect(() =>
      authenticateNotify({ user: "user1", token }, { BREEZ_WEBHOOK_SECRET: OTHER }),
    ).toThrow();
  });
});
