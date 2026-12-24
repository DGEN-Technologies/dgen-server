import { describe, expect, it } from "bun:test";
import jsonwebtoken from "jsonwebtoken";
import { getConfig } from "../config-loader";
import {
  JWT_ALGORITHM,
  TOKEN_TTL_SECONDS,
  signToken,
  tokenIsCurrent,
} from "../auth";
import { verifyJwt } from "./secrets";
import { resolvePublicCorsOrigin } from "./publicCors";

describe("H-4 JWT algorithm pinning, TTL, and revocation", () => {
  it("uses 7-day max TTL and HS256 algorithm", () => {
    expect(TOKEN_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(JWT_ALGORITHM).toBe("HS256");

    const token = signToken({ id: "user-1" });
    const decodedComplete = jsonwebtoken.decode(token, { complete: true }) as any;
    expect(decodedComplete?.header?.alg).toBe("HS256");
    expect(decodedComplete?.payload?.id).toBe("user-1");
    expect(typeof decodedComplete?.payload?.issuedAtMs).toBe("number");

    const verified = verifyJwt(token);
    expect(verified.id).toBe("user-1");
  });

  it("rejects non-HS256 JWT algorithms", () => {
    const hs512 = jsonwebtoken.sign({ id: "user-1" }, getConfig().jwt, {
      algorithm: "HS512",
    });
    expect(() => verifyJwt(hs512)).toThrow();

    const noneAlg = jsonwebtoken.sign({ id: "user-1" }, "", {
      algorithm: "none",
    });
    expect(() => verifyJwt(noneAlg)).toThrow();
  });

  it("rejects tokens issued before user.tokenValidAfter", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const issuedAtMs = Date.now() - 500;
    const revokedAtMs = Date.now();

    expect(
      tokenIsCurrent(
        { id: "u1", iat: nowSec, exp: nowSec + 3600, issuedAtMs },
        { tokenValidAfter: revokedAtMs },
      ),
    ).toBe(false);

    // Token issued after logout is accepted
    expect(
      tokenIsCurrent(
        { id: "u1", iat: nowSec, exp: nowSec + 3600, issuedAtMs: revokedAtMs + 10 },
        { tokenValidAfter: revokedAtMs },
      ),
    ).toBe(true);

    // Legacy token without issuedAtMs issued in the same second as logout is rejected
    expect(
      tokenIsCurrent(
        { id: "u1", iat: nowSec, exp: nowSec + 3600 },
        { tokenValidAfter: nowSec * 1000 + 200 },
      ),
    ).toBe(false);
  });
});

describe("L-3 Public file CORS fail-closed in production", () => {
  it("fails closed in production when CORS_ALLOWED_ORIGINS is unset", () => {
    expect(
      resolvePublicCorsOrigin("https://evil.example", {
        NODE_ENV: "production",
        CORS_ALLOWED_ORIGINS: "",
      }),
    ).toBeNull();
  });

  it("allows wildcard in non-production when CORS_ALLOWED_ORIGINS is unset", () => {
    expect(
      resolvePublicCorsOrigin("http://localhost:5173", {
        NODE_ENV: "development",
        CORS_ALLOWED_ORIGINS: "",
      }),
    ).toBe("*");
  });

  it("allows only exact configured origins", () => {
    const env = {
      NODE_ENV: "production",
      CORS_ALLOWED_ORIGINS: "https://wallet.dgentech.io, https://dgentech-dev.netlify.app",
    };
    expect(resolvePublicCorsOrigin("https://wallet.dgentech.io", env)).toBe(
      "https://wallet.dgentech.io",
    );
    expect(resolvePublicCorsOrigin("https://evil.example", env)).toBeNull();
  });
});
