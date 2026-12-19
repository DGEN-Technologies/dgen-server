/**
 * Email verification links (security review M4).
 *
 * Links expire after 24 hours and work once. Only the newest link for an
 * account works: asking for a new link, for example to change to a different
 * email, cancels the link sent before, so an older unused link cannot undo a
 * newer email change.
 */
import { db, g, s } from "./db";
import { fail } from "./utils";

export const VERIFY_TTL_SECONDS = 24 * 60 * 60;

/** Store a new link and cancel any earlier link for this account. */
export const saveVerification = async (
  id: string,
  email: string,
  code: string,
) => {
  const earlier = await g(`verifyuser:${id}`);
  if (typeof earlier === "string" && earlier)
    await db.del(`verify:${earlier}`);
  await db.set(`verify:${code}`, JSON.stringify({ id, email }), {
    EX: VERIFY_TTL_SECONDS,
  });
  await db.set(`verifyuser:${id}`, JSON.stringify(code), {
    EX: VERIFY_TTL_SECONDS,
  });
};

/** Apply a link if it is the newest one for its account. */
export const completeVerification = async (code: string) => {
  const pending = await g(`verify:${code}`);
  if (!pending?.id) fail("verification failed");
  const { id, email } = pending;
  const user = await g(`user:${id}`);
  if (!user) fail("verification failed");

  const latest = await g(`verifyuser:${id}`);
  if (latest !== code) {
    await db.del(`verify:${code}`);
    fail("verification failed");
  }

  // The previous email must stop working for password resets.
  const previous = typeof user.email === "string" ? user.email : "";
  if (previous && previous.toLowerCase() !== email.toLowerCase()) {
    const mapped = await g(`email:${previous.toLowerCase()}`);
    if (mapped === id) await db.del(`email:${previous.toLowerCase()}`);
  }
  user.email = email;
  user.verified = true;
  await s(`user:${id}`, user);
  await s(`email:${email.toLowerCase()}`, id);
  await db.del(`verify:${code}`);
  await db.del(`verifyuser:${id}`);
  return user;
};
