/**
 * PIN handling (security review finding M2) and server-assisted wallet
 * unlock (finding H1).
 *
 * - PINs are stored only as an argon2id hash (`user.pinHash`). Older
 *   accounts still have a plain `user.pin`; it is upgraded to a hash the
 *   next time it is checked successfully.
 * - Wrong PINs are counted per account in Redis. After FREE_ATTEMPTS wrong
 *   tries, each further try needs a wait that doubles (30 s, 1 min, 2 min,
 *   ... up to 1 hour). The wait is enforced here, so it cannot be skipped by
 *   changing IP address or calling a different endpoint.
 * - Each account has a random 32-byte unlock secret. It is only returned by
 *   POST /wallet/unlock after a correct PIN, and the wallet mixes it into the
 *   key that encrypts the recovery phrase on the device. It is never logged.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { db, s } from "../db";

export const PIN_PATTERN = /^\d{6}$/;
export const FREE_ATTEMPTS = 5;
export const BASE_LOCK_SECONDS = 30;
export const MAX_LOCK_SECONDS = 60 * 60;
/** Wrong-PIN counts are forgotten after a day without a wrong PIN. */
const FAILURE_WINDOW_SECONDS = 24 * 60 * 60;

const failKey = (id: string) => `pinfail:${id}`;
const gateKey = (id: string) => `pingate:${id}`;
const secretKey = (id: string) => `unlocksecret:${id}`;

export class PinLockedError extends Error {
  code = "PIN_LOCKED";
  retryAfter: number;
  constructor(retryAfter: number) {
    super(
      `Too many wrong PINs. Try again in ${formatWait(retryAfter)}.`,
    );
    this.name = "PinLockedError";
    this.retryAfter = retryAfter;
  }
}

export class PinInvalidError extends Error {
  code = "PIN_INVALID";
  attemptsLeft: number | null;
  constructor(attemptsLeft: number | null) {
    super("Invalid pin");
    this.name = "PinInvalidError";
    this.attemptsLeft = attemptsLeft;
  }
}

const formatWait = (seconds: number) => {
  if (seconds < 90) return `${Math.max(1, Math.ceil(seconds))} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
};

/** Seconds to wait before try number `failures + 1` (0 while free). */
export const lockSecondsFor = (failures: number) => {
  if (failures < FREE_ATTEMPTS) return 0;
  const steps = failures - FREE_ATTEMPTS;
  return Math.min(MAX_LOCK_SECONDS, BASE_LOCK_SECONDS * 2 ** Math.min(steps, 20));
};

/** True when the account has a PIN (hashed or not yet upgraded). */
export const hasPin = (user: any) =>
  !!(user?.pinHash || (typeof user?.pin === "string" && user.pin.length > 0));

export const hashPin = (pin: string) =>
  Bun.password.hash(pin, {
    algorithm: "argon2id",
    memoryCost: 19456,
    timeCost: 2,
  });

const plainEquals = (a: string, b: string) => {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Seconds left on the current lockout, 0 when not locked. */
export const lockoutRemaining = async (userId: string) => {
  const ttl = Number(await db.ttl(gateKey(userId)));
  return ttl > 0 ? ttl : 0;
};

/**
 * Store a new PIN as a hash. Mutates `user` (so later saves of the same
 * object keep it) and saves it. Clears any lockout.
 */
export const setPin = async (user: any, pin: string, save = true) => {
  if (!PIN_PATTERN.test(String(pin))) throw new Error("PIN must be 6 digits");
  user.pinHash = await hashPin(String(pin));
  delete user.pin;
  user.haspin = true;
  await db.del([failKey(user.id), gateKey(user.id)]);
  if (save) await s(`user:${user.id}`, user);
};

/** Remove the PIN (password reset by email). Mutates `user`, no save. */
export const clearPin = (user: any) => {
  delete user.pin;
  delete user.pinHash;
  user.haspin = false;
};

/**
 * Check a PIN for an account that has one.
 *
 * Throws PinLockedError while the account is locked out, PinInvalidError for
 * a wrong PIN. On success clears the wrong-PIN count, and upgrades a plain
 * stored PIN to a hash (mutating and saving `user`).
 */
export const checkPin = async (user: any, pin: unknown): Promise<true> => {
  if (!user?.id) throw new PinInvalidError(null);
  const id = user.id;

  const remaining = await lockoutRemaining(id);
  if (remaining > 0) throw new PinLockedError(remaining);

  // Count the attempt BEFORE checking it, so a burst of parallel requests
  // cannot all slip in before the first wrong answer is recorded.
  const attempt = Number(await db.incr(failKey(id)));
  await db.expire(failKey(id), FAILURE_WINDOW_SECONDS);
  if (attempt > FREE_ATTEMPTS) {
    // Only one try per waiting period: whoever sets the gate gets it.
    const wait = lockSecondsFor(attempt - 1);
    const got = await db.set(gateKey(id), "1", { NX: true, EX: wait });
    if (got === null) {
      await db.decr(failKey(id));
      throw new PinLockedError(await lockoutRemaining(id));
    }
  }

  const candidate = typeof pin === "string" || typeof pin === "number"
    ? String(pin)
    : "";
  let ok = false;
  if (PIN_PATTERN.test(candidate)) {
    if (user.pinHash) {
      ok = await Bun.password.verify(candidate, user.pinHash).catch(() => false);
    } else if (typeof user.pin === "string" && user.pin) {
      ok = plainEquals(candidate, user.pin);
      if (ok) await setPin(user, candidate);
    }
  }

  if (ok) {
    await db.del([failKey(id), gateKey(id)]);
    return true;
  }

  // Wrong: the next try may have to wait.
  const wait = lockSecondsFor(attempt);
  if (wait > 0) {
    await db.set(gateKey(id), "1", { EX: wait });
    throw new PinLockedError(wait);
  }
  throw new PinInvalidError(FREE_ATTEMPTS - attempt);
};

/**
 * Same rule the server has always used for sensitive actions: accounts
 * without a PIN pass, accounts with one must give it.
 */
export const requirePinIfSet = async (user: any, pin: unknown) => {
  if (!user) throw new PinInvalidError(null);
  if (!hasPin(user)) return;
  await checkPin(user, pin);
};

/** The account's unlock secret, created on first use. Never log it. */
export const getOrCreateUnlockSecret = async (userId: string) => {
  const key = secretKey(userId);
  // NX so two devices unlocking at the same moment get the same secret.
  await db.set(key, randomBytes(32).toString("hex"), { NX: true });
  const secret = String((await db.get(key)) ?? "");
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) {
    throw new Error("Unlock secret unavailable");
  }
  return secret;
};

export const deleteUnlockSecret = (userId: string) =>
  db.del(secretKey(userId));

/** Send a PIN error with the right status code and no extra detail. */
export const sendPinError = (res: any, e: any) => {
  if (e instanceof PinLockedError) {
    res.header("Retry-After", String(e.retryAfter));
    return res.code(429).send({
      message: e.message,
      code: e.code,
      retryAfter: e.retryAfter,
    });
  }
  if (e instanceof PinInvalidError) {
    return res.code(403).send({
      message: e.message,
      code: e.code,
      attemptsLeft: e.attemptsLeft,
    });
  }
  return null;
};
