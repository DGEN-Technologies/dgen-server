import { getConfig } from "./config-loader";
import { fail, getUser } from "./utils";
import { requirePinIfSet } from "./security/pin";
import { jwtSecretProvider } from "./security/secrets";
import fastifyPassport from "@fastify/passport";
import jwt from "passport-jwt";
import jsonwebtoken from "jsonwebtoken";

/** How long a login stays valid. After this the user signs in again. */
export const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export const JWT_ALGORITHM = "HS256" as const;

/** Sign a login token that expires after TOKEN_TTL_SECONDS. */
export const signToken = (user: { id: string }) =>
  jsonwebtoken.sign(
    { id: user.id, issuedAtMs: Date.now() },
    getConfig().jwt,
    {
      algorithm: JWT_ALGORITHM,
      expiresIn: TOKEN_TTL_SECONDS,
    },
  );

/**
 * A token is only accepted if:
 * - it was issued after the user's last password change, reset, or logout, and
 * - older tokens issued before expiry existed (no `exp`) are less than
 *   TOKEN_TTL_SECONDS old. Tokens with `exp` are checked by jwt.verify itself.
 */
export const tokenIsCurrent = (payload: any, user: any) => {
  const iat = Number(payload?.iat);
  if (!Number.isFinite(iat)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp && now - iat > TOKEN_TTL_SECONDS) return false;

  const issuedAtMs = Number(payload?.issuedAtMs);
  const hasIssuedAtMs = Number.isFinite(issuedAtMs);

  if (user?.passwordChangedAt) {
    const changedMs = Number(user.passwordChangedAt);
    if (hasIssuedAtMs) {
      if (issuedAtMs < changedMs) return false;
    } else if (iat < Math.floor(changedMs / 1000)) {
      return false;
    }
  }

  if (user?.tokenValidAfter) {
    const validAfterMs = Number(user.tokenValidAfter);
    if (hasIssuedAtMs) {
      if (issuedAtMs < validAfterMs) return false;
    } else if (iat <= Math.floor(validAfterMs / 1000)) {
      return false;
    }
  }

  return true;
};

export const admin = {
  preValidation: (fastifyPassport as any).authenticate(
    "jwt",
    { session: false },
    (req: any, res: any, user: any) => {
      if (!user?.admin) return res.code(401).send("unauthorized");
      req.user = user;
    },
  ),
};

export const optional = {
  preValidation: (fastifyPassport as any).authenticate(
    "jwt",
    { session: false },
    (req: any, user: any) => {
      req.user = user;
    },
  ),
};

export const auth = {
  preValidation: (fastifyPassport as any).authenticate("jwt", {
    authInfo: false,
    session: false,
  }),
};

/**
 * Sensitive actions need the PIN when the account has one. Wrong PINs count
 * towards the per-account lockout (lib/security/pin.ts).
 */
export const requirePin = async ({ body, user }) => {
  if (!user) fail("Invalid pin");
  await requirePinIfSet(user, body?.pin);
};

export const jwtStrategy = new jwt.Strategy(
  {
    jwtFromRequest: jwt.ExtractJwt.fromExtractors([
      jwt.ExtractJwt.fromAuthHeaderAsBearerToken(),
      (req) => (req.cookies ? req.cookies.token : null),
    ]),
    algorithms: [JWT_ALGORITHM],
    // Current secret, or JWT_SECRET_PREVIOUS during a rotation.
    secretOrKeyProvider: jwtSecretProvider,
  },
  async (payload, next) => {
    const user = await getUser(payload.id);
    if (!user || !tokenIsCurrent(payload, user)) return next(null, false);
    next(null, user);
  },
);
