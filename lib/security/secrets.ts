import jsonwebtoken from "jsonwebtoken";
import { getConfig } from "../config-loader";

/**
 * Secret rotation without logging everyone out.
 *
 * To rotate JWT_SECRET: copy the current value into JWT_SECRET_PREVIOUS, set
 * a new JWT_SECRET, redeploy. New logins use the new secret; tokens signed
 * with the old one keep working until they expire (7 days at most), then
 * JWT_SECRET_PREVIOUS can be deleted. See doc/secret-rotation.md.
 */
export const MIN_SECRET_LENGTH = 32;
const VERIFY_OPTIONS = { algorithms: ["HS256" as const] };

const usable = (v: string | undefined) => {
  const s = (v || "").trim();
  return s.length >= MIN_SECRET_LENGTH ? s : null;
};

export const currentJwtSecret = (): string => getConfig().jwt;
export const previousJwtSecret = (
  env: Record<string, string | undefined> = process.env,
): string | null => {
  const prev = usable(env.JWT_SECRET_PREVIOUS);
  return prev && prev !== currentJwtSecret() ? prev : null;
};

/** Verify with the current secret, then the previous one if set. */
export function verifyJwt(token: string): any {
  try {
    return jsonwebtoken.verify(token, currentJwtSecret(), VERIFY_OPTIONS);
  } catch (e) {
    const prev = previousJwtSecret();
    if (!prev) throw e;
    return jsonwebtoken.verify(token, prev, VERIFY_OPTIONS);
  }
}

/** passport-jwt secretOrKeyProvider: pick the secret that signed this token. */
export const jwtSecretProvider = (
  _req: unknown,
  rawJwt: string,
  done: (err: unknown, secret?: string) => void,
) => {
  const prev = previousJwtSecret();
  if (prev) {
    try {
      jsonwebtoken.verify(rawJwt, currentJwtSecret(), VERIFY_OPTIONS);
    } catch {
      try {
        jsonwebtoken.verify(rawJwt, prev, VERIFY_OPTIONS);
        return done(null, prev);
      } catch {}
    }
  }
  return done(null, currentJwtSecret());
};
