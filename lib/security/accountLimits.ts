import { EnhancedRateLimiter } from "../middleware/security";

/**
 * Limits and password rules added for the 22 Dec 2026 security audit
 * (M-1, M-2, M-3). Counters live in memory, like the existing login limiter.
 */

/** Shortest password accepted on register, password change and reset. */
export const MIN_PASSWORD_LENGTH = 10;

export const isStrongEnoughPassword = (password: unknown): boolean =>
  typeof password === "string" && password.length >= MIN_PASSWORD_LENGTH;

// Sign-ups per IP: 30 per hour, then locked until the hour is over. The
// wallet test robot registers several throwaway accounts per run from one
// address, so the limit leaves room for that while still stopping bulk sign-ups.
export const registerRateLimiter = new EnhancedRateLimiter(
  30,
  60 * 60 * 1000,
  60 * 60 * 1000,
);

// Signed-in account actions (/password, /request): 10 per account per 15 minutes.
export const accountActionRateLimiter = new EnhancedRateLimiter(
  10,
  15 * 60 * 1000,
  15 * 60 * 1000,
);

// Emailed links and codes (/forgot, /reset, /verify/:code): 10 per IP or
// email per hour.
export const emailRateLimiter = new EnhancedRateLimiter(
  10,
  60 * 60 * 1000,
  60 * 60 * 1000,
);
