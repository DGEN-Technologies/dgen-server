import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "../config";
import { requirePin, signToken } from "../lib/auth";
import { db, g, ga, s, safeDb } from "../lib/db";
import { completeVerification, saveVerification } from "../lib/emailVerify";
import { err, l, warn } from "../lib/logging";
import { mail, templates } from "../lib/mail";
import { getNostrUser, getProfile } from "../lib/nostr";
import register from "../lib/register";
import { emit } from "../lib/sockets";
import upload from "../lib/upload";
import {
  bail,
  clientErrorStatus,
  fail,
  failValidation,
  fields,
  getUser,
  pick,
} from "../lib/utils";
import { getClientIp } from "../lib/ip";
import { verifyJwt } from "../lib/security/secrets";
import whitelist from "../lib/whitelist";

import {
  normalizeTermsVersion,
  recordTermsAcceptance,
  termsFieldsForResponse,
} from "../lib/terms";
import {
  InputValidator,
  loginRateLimiter,
  twoFactorRateLimiter,
} from "../lib/middleware/security";
import {
  MIN_PASSWORD_LENGTH,
  accountActionRateLimiter,
  emailRateLimiter,
  isStrongEnoughPassword,
  registerRateLimiter,
} from "../lib/security/accountLimits";
import { $ } from "bun";
import jwt from "jsonwebtoken";
import { getPublicKey, nip19, verifyEvent } from "nostr-tools";
import { authenticator } from "otplib";
import { v4 } from "uuid";

import { PaymentType } from "../lib/types";
import {
  PIN_PATTERN,
  PinInvalidError,
  PinLockedError,
  checkPin,
  clearPin,
  deleteUnlockSecret,
  hasPin,
  sendPinError,
  setPin,
} from "../lib/security/pin";
import type { ProfilePointer } from "nostr-tools/nip19";

const { host } = new URL(config.url || "http://localhost:3119");
// const relay = encodeURIComponent(config.publicRelay); // Nostr disabled

export default {
  upload,

  async me(req, res) {
    const { user } = req;
    try {
      // Get dgen internal account balance (for fund transfers, not wallet)
      // Wallet info is managed by Breez SDK client-side
      user.balance = await g(`balance:${user.id}`) || 0;
      user.pendingSend = 0;
      user.pendingReceive = 0;
      
      // Get locked balance from archive
      try {
        user.locked = await ga(`balance:${user.id}`) || 0;
      } catch (e) {
        console.warn("Failed to get locked balance from archive:", e.message);
        user.locked = 0;
      }

      if (user.locked) {
        const blacklisted = await safeDb.sIsMember(
          "blacklist",
          user?.username?.toLowerCase().trim(),
        );

        const whitelisted = await safeDb.sIsMember(
          "whitelist",
          user?.username?.toLowerCase().trim(),
        );

        if (!blacklisted || whitelisted) user.locked = 0;
      }

      user.prompt = !!user.prompt;
      if (user.pubkey) user.npub = nip19.npubEncode(user.pubkey);

      // Always include the terms fields (empty for older accounts) so the
      // wallet can tell an updated server from an older one.
      const response = { ...pick(user, whitelist), ...termsFieldsForResponse(user) };

      res.send(response);
    } catch (e) {
      console.error("Failed to fetch user:", e.message);
      res.code(500).send(e.message);
    }
  },

  async list(req, res) {
    const { user } = req;
    if (!user.admin) fail("unauthorized");

    const users = [];

    for await (const k of db.scanIterator({ MATCH: "balance:*" })) {
      const uid = String(k).split(":")[1];
      const user = await getUser(uid);

      if (!user) {
        await db.del(`balance:${uid}`);
        continue;
      }

      user.balance = await g(k);

      const payments = await db.lRange(`${uid}:payments`, 0, -1);

      let total = 0;
      for (const pid of payments) {
        const p = await g(`payment:${pid}`);
        if (!p) continue;
        total += p.amount;
        if (p.amount < 0)
          total -= (p.fee || 0) + (p.ourfee || 0) + (p.tip || 0);
        else total += p.tip || 0;
      }

      user.expected = total;
      users.push(user);
    }

    res.send(users);
  },

  async get(req, res) {
    let {
      params: { key },
    } = req;
    key = key.toLowerCase().replace(/\s/g, "");
    try {
      if (key.startsWith("npub")) {
        try {
          key = nip19.decode(key).data;
        } catch (e) {}
      }

      if (key.startsWith("nprofile")) {
        try {
          ({ pubkey: key } = nip19.decode(key).data as ProfilePointer);
        } catch (e) {}
      }

      const user = await getNostrUser(key);

      res.send(pick(user, fields));
    } catch (e) {
      err("problem getting user", key, e.message);
      res.code(500).send(e.message);
    }
  },

  async create(req, res) {
    const { body } = req;
    try {
      const ip = getClientIp(req);
      if (!ip) {
        return res.code(400).send({ error: "Client IP unavailable" });
      }
      // Strict per-IP limit on sign-ups (security audit M-1).
      const registerCheck = registerRateLimiter.check(ip);
      if (!registerCheck.allowed) {
        warn("register rate limit exceeded", `from IP ${ip}`);
        return res.code(429).send({
          error: "Too many sign-ups, please try again later",
          retryAfter: Math.ceil((registerCheck.resetAt! - Date.now()) / 1000),
        });
      }
      if (!body?.user) failValidation("no user object provided");
      let { user } = body;

      // A password is required and must be at least 6 characters.
      if (!isStrongEnoughPassword(user?.password))
        failValidation(
          `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
        );

      const fields = [
        "pubkey",
        "password",
        "username",
        "picture",
        "fresh",
        "termsVersion",
      ];
      user = await register(pick(user, fields), ip);

      // Registration already returns a login token, so the login limiter is
      // not reset here (doing so let attackers clear their lockout, audit M-1).
      const token = signToken(user);

      l("registered new user", user.username);

      res.send({ ...pick(user, whitelist), sk: user.sk, token });
    } catch (e) {
      // Bad input (invalid username, short password, taken username) is a
      // client error, not a server error.
      const status = clientErrorStatus(e);
      if (status === 500) err("problem registering", e.message);
      else warn("registration rejected", e.message);
      res.code(status).send(e.message);
    }
  },

  async disable2fa(req, res) {
    const {
      user,
      body: { token },
    } = req;
    const { id, twofa, username, otpsecret } = user;
    if (twofa) {
      // Limit guesses of the 6-digit code per account (security audit M-2).
      const check = twoFactorRateLimiter.check(`disable:${id}`);
      if (!check.allowed) {
        return res.code(429).send({
          error: "Too many 2FA attempts",
          retryAfter: Math.ceil((check.resetAt! - Date.now()) / 1000),
        });
      }
      if (!authenticator.check(token, otpsecret)) {
        return res.code(401).send("2fa required");
      }
      twoFactorRateLimiter.reset(`disable:${id}`);
    }

    user.twofa = false;
    await s(`user:${id}`, user);
    emit(username, "user", pick(user, whitelist));
    l("disabled 2fa", username);
    res.send({});
  },

  async enable2fa(req, res) {
    try {
      const {
        user,
        body: { token },
      } = req;
      const { id, otpsecret, username } = user;
      // Limit guesses of the 6-digit code per account (security audit M-2).
      const check = twoFactorRateLimiter.check(`enable:${req.user.id}`);
      if (!check.allowed) {
        return res.code(429).send({
          error: "Too many 2FA attempts",
          retryAfter: Math.ceil((check.resetAt! - Date.now()) / 1000),
        });
      }
      const isValid = authenticator.check(token, otpsecret);
      if (isValid) {
        twoFactorRateLimiter.reset(`enable:${req.user.id}`);
        user.twofa = true;
        await s(`user:${id}`, user);
        emit(username, "user", pick(user, whitelist));
      } else {
        return res.code(500).send("Invalid token");
      }

      l("enabled 2fa", username);
      res.send({});
    } catch (e) {
      console.error("Error:", e.message);
      bail(res, e.message);
    }
  },

  async update(req, res) {
    const { user, body } = req;
    try {
      const { id: tokid } = verifyJwt(
        req.headers.authorization.split(" ")[1],
      );
      l("updating user", user.username, tokid);
      if (user.id !== tokid) fail("unauthorized");

      const { confirm, password, pin, newpin } = body;
      const username = body?.username?.toLowerCase().replace(/\s/g, "");
      // const reserved = ["ecash"]; // Ecash disabled
      const valid = /^[\p{L}\p{N}]{2,24}$/u;
      if (!valid.test(username))
        failValidation("Usernames can only have letters and numbers");
      // if (reserved.includes(username)) fail("Invalid username"); // Ecash disabled

      let exists;

      let { pubkey } = body;
      if (pubkey) {
        pubkey = pubkey.trim();
        exists = await getUser(pubkey);
        const existingUsername = exists?.username
          ?.toLowerCase()
          .replace(/\s/g, "");
        if (exists && username !== existingUsername) {
          warn("key in use", pubkey, existingUsername);
          if (exists.anon) await db.del(`user:${pubkey}`);
          else fail("Key in use by another account");
        }

        const event = JSON.parse(body.event);
        const challenge = event.tags.find((t) => t[0] === "challenge")[1];
        const c = await g(`challenge:${challenge}`);
        if (!c) fail("Invalid or expired challenge");

        if (!verifyEvent(event) || event.pubkey !== pubkey)
          fail("Invalid signature or challenge mismatch.");

        pubkey = pubkey.replace(/\s*/g, "");
        if (pubkey.startsWith("npub")) pubkey = nip19.decode(pubkey).data;
        if (pubkey.length !== 64) fail(`Invalid pubkey ${pubkey}`);
        await db.del(`user:${user.pubkey}`);
        user.pubkey = pubkey;
        user.nsec = undefined;
      }

      // PIN is only required for sensitive operations:
      // - Changing username (only if it's actually different)
      // - Changing password
      // - Changing pubkey (handled above)
      // - Changing PIN itself
      const currentUsername = user.username.replace(/\s/g, "").toLowerCase();
      const usernameChanging = username && username !== currentUsername;
      const isSensitiveOperation = usernameChanging || password || confirm || newpin || pubkey;

      if (hasPin(user) && isSensitiveOperation) {
        try {
          await checkPin(user, pin);
        } catch (e) {
          if (e instanceof PinLockedError) throw e;
          fail("Pin required");
        }
      }

      // A PIN is required to open the wallet, so it can be changed here but
      // not removed ("delete" is ignored).
      if (typeof newpin === "string" && PIN_PATTERN.test(newpin))
        await setPin(user, newpin, false);

      if (username) {
        exists = await db.exists(`user:${username}`);
        const currentUsername = user.username.replace(/\s/g, "").toLowerCase();

        if (currentUsername !== username && exists) {
          err("username taken", username, currentUsername);
          fail("Username taken");
        } else if (username) {
          if (currentUsername !== username)
            l("changing username", currentUsername, username);

          await db.del(`user:${currentUsername}`);
          user.username = username;
        }
      }

      // Email changes go through /request + /verify, 2FA through /2fa and
      // /disable2fa (both checked). Seeds are never stored on the server.
      // Unused custodial and merchant fields (autowithdraw, destination,
      // shopifyStore, shopifyToken, nsec, tokens) can no longer be set
      // here (security audit M-3).
      const attributes = [
        "about",
        "banner",
        "bip353Address",
        "currencies",
        "currency",
        "display",
        "fiat",
        "language",
        "lightningAddress",
        "lnurl",
        "locktime",
        "memoPrompt",
        "nip5",
        "notify",
        "picture",
        "prompt",
        "push",
        "reserve",
        "threshold",
        "tip",
      ];

      for (const a of attributes) {
        if (typeof body[a] !== "undefined") {
          user[a] = body[a];
        }
      }

      user.fresh = false;
      user.tip = Math.max(0, Math.min(1000, parseInt(user.tip)));

      if (password && !isStrongEnoughPassword(password))
        failValidation(
          `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
        );

      if (password && password === confirm) {
        // Changing an existing password needs the current one, so a stolen
        // login session cannot lock the owner out.
        if (
          user.password &&
          !(await Bun.password.verify(
            String(body.currentPassword || ""),
            user.password,
          ))
        )
          fail("Current password is incorrect");

        user.password = await Bun.password.hash(password, {
          algorithm: "bcrypt",
          cost: 12,
        });
        // Log out every other session that used the old password
        user.passwordChangedAt = Date.now();
      }

      user.haspin = hasPin(user);
      if (user.destination) user.destination = user.destination.trim();
      if (user.pubkey) await s(`user:${user.pubkey}`, user.id);
      await s(
        `user:${user.username.toLowerCase().replace(/\s/g, "")}`,
        user.id,
      );

      await s(`user:${user.id}`, user);
      if (user.nip5) await db.sAdd("nip5", `${user.username}:${user.pubkey}`);

      // Only send public account fields back (never password hash, PIN or
      // 2FA secret)
      const safe = pick(user, whitelist);
      emit(user.id, "user", safe);
      res.send({ user: safe });
    } catch (e) {
      const safeMsg = String(e?.message || "unknown error").replace(/[\r\n]+/g, " ");
      warn("failed to update", String(user?.username || "").replace(/[\r\n]+/g, " "), safeMsg);
      res.code(clientErrorStatus(e)).send(safeMsg);
    }
  },

  async login(req, res) {
    let ip: string | null = null;
    try {
      let { username, password, token: twofa } = req.body;

      const usernameValidation = InputValidator.username(username || "");
      if (!usernameValidation.valid) {
        return res.code(400).send({ error: usernameValidation.error });
      }
      username = usernameValidation.sanitized;

      ip = getClientIp(req);
      if (!ip) {
        return res.code(400).send({ error: "Client IP unavailable" });
      }
      const rateLimitCheck = loginRateLimiter.check(ip);
      // Also throttle per target username, so guesses against one account
      // spread over many IPs are still slowed down (security audit M-1).
      const userLimitKey = `loginuser:${username.toLowerCase()}`;
      const userRateLimitCheck = loginRateLimiter.check(userLimitKey);
      if (!rateLimitCheck.allowed || !userRateLimitCheck.allowed) {
        warn(`Login rate limit exceeded for IP ${ip}`, username);
        const resetAt = Math.max(
          rateLimitCheck.resetAt || 0,
          userRateLimitCheck.resetAt || 0,
        );
        return res.code(429).send({
          error: "Too many login attempts",
          retryAfter: Math.ceil((resetAt - Date.now()) / 1000)
        });
      }

      let user = await getUser(username);

      if (
        !user ||
        !user.password ||
        !(await Bun.password.verify(password, user.password))
      ) {
        if (username !== "admin") {
          warn("invalid login attempt", username, `from IP ${ip}`);
        }
        return res.code(401).send({});
      }

      if (user.twofa) {
        // No code yet: the app shows the 2FA prompt. Not counted as a guess.
        if (typeof twofa === "undefined" || twofa === "")
          return res.code(401).send("2fa required");

        const twoFaCheck = twoFactorRateLimiter.check(user.id);
        if (!twoFaCheck.allowed) {
          warn("2fa rate limit exceeded", username, `from IP ${ip}`);
          return res.code(429).send({
            error: "Too many 2FA attempts",
            retryAfter: Math.ceil((twoFaCheck.resetAt! - Date.now()) / 1000),
          });
        }
        if (!authenticator.check(twofa, user.otpsecret)) {
          warn("invalid 2fa code", username, `from IP ${ip}`);
          return res.code(401).send("2fa required");
        }
        twoFactorRateLimiter.reset(user.id);
      }

      // Only clear the login limiter once the whole login (incl. 2FA) passed
      loginRateLimiter.reset(ip);
      loginRateLimiter.reset(userLimitKey);

      if (username !== "admin")
        l("logged in", username, ip);

      const token = signToken(user);
      res.cookie("token", token, {
        expires: new Date(Date.now() + 432000000),
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });
      user = pick(user, whitelist);
      res.send({ user, token });
    } catch (e) {
      err("login error", e.message, ip || req.socket.remoteAddress);
      res.code(401).send({});
    }
  },

  async logout(req, res) {
    try {
      const user = req.user;
      if (!user?.id) {
        return res.code(401).send({ error: "Unauthorized" });
      }
      const freshUser = (await g(`user:${user.id}`)) || user;
      freshUser.tokenValidAfter = Date.now();
      await s(`user:${user.id}`, freshUser);
      res.clearCookie("token", {
        path: "/",
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });
      return res.send({ ok: true });
    } catch (e) {
      const safeMsg = String(e?.message || "Logout failed").replace(/[\r\n]+/g, " ");
      err("logout error", safeMsg);
      return res.code(500).send({ error: "Logout failed" });
    }
  },

  async challenge(_, res) {
    const id = v4();
    await db.set(`challenge:${id}`, id, { EX: 300 });
    res.send({ challenge: id });
  },

  async nostrAuth(req, res) {
    const ip = getClientIp(req);
    try {
      const { event, challenge } = req.body;
      if (!ip) {
        return res.code(400).send({ error: "Client IP unavailable" });
      }
      const c = await g(`challenge:${challenge}`);
      const { pubkey: key, kind } = event;
      if (kind !== 27235) fail("Invalid event");
      if (!c) fail("Invalid or expired login challenge");

      if (
        !verifyEvent(event) ||
        event.tags.find((t) => t[0] === "challenge")?.[1] !== challenge
      )
        fail("Invalid signature or challenge mismatch.");

      let user = await getUser(key);
      if (!user) {
        const k0 = await getProfile(key);
        let username = k0?.name?.replace(/[^a-zA-Z0-9 ]/g, "");
        const exists = await getUser(username);
        if (!username || exists) username = key.substr(0, 24);

        user = {
          username,
          password: v4(),
          pubkey: key,
        };

        user = await register(user, ip);
        user.display = k0.display_name || k0.displayName;
        user.picture = k0.picture;
        user.banner = k0.banner;
        user.about = k0.about;
        await s(`user:${user.id}`, user);
      }

      const { username } = user;
      if (
        await safeDb.sIsMember(
          "compromised",
          username.replace(/\s/g, "").toLowerCase(),
        )
      ) {
        warn("compromised nostr auth attempt");
        fail("unauthorized");
      }

      l("nostr login", username, ip);

      const token = signToken(user);
      res.cookie("token", token, {
        expires: new Date(Date.now() + 432000000),
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
      });
      user = pick(user, whitelist);
      res.send({ user, token });
    } catch (e) {
      err("login error", e.message, ip || req.socket.remoteAddress);
      res.code(401).send({});
    }
  },

  async subscriptions(req, res) {
    try {
      const { user } = req;
      const subscriptions = await safeDb.sMembers(`${user.id}:subscriptions`);
      res.send(subscriptions);
    } catch (e) {
      bail(res, e.message);
    }
  },

  async subscription(req, res) {
    try {
      const { subscription } = req.body;
      const { id } = req.user;
      await safeDb.sAdd(`${id}:subscriptions`, JSON.stringify(subscription));
      res.send(subscription);
    } catch (e) {
      console.error("Error:", e.message);
      bail(res, e.message);
    }
  },

  async deleteSubscription(req, res) {
    try {
      const { subscription } = req.body;
      const { id } = req.user;
      await safeDb.sRem(`${id}:subscriptions`, JSON.stringify(subscription));
      res.send(subscription);
    } catch (e) {
      console.error("Error:", e.message);
      bail(res, e.message);
    }
  },

  async password(req, res) {
    const {
      body: { password },
      user,
    } = req;
    if (!user.password) return res.send(true);

    try {
      if (!password) fail("password not provided");
      // Per-account limit so a stolen session cannot keep guessing the
      // current password (security audit M-2).
      const check = accountActionRateLimiter.check(`password:${user.id}`);
      if (!check.allowed) {
        return res.code(429).send({
          error: "Too many tries. Wait and retry.",
          retryAfter: Math.ceil((check.resetAt! - Date.now()) / 1000),
        });
      }
      res.send(await Bun.password.verify(password, user.password));
    } catch (e) {
      bail(res, e.message);
    }
  },

  // Answers true or false like before, but wrong PINs count towards the
  // per-account lockout, and a locked account gets 429 with Retry-After.
  async pin(req, res) {
    const { body, user } = req;
    if (!hasPin(user)) return res.send(true);
    try {
      await checkPin(user, body?.pin);
      res.send(true);
    } catch (e) {
      if (e instanceof PinLockedError) return sendPinError(res, e);
      if (e instanceof PinInvalidError) return res.send(false);
      err("pin check failed", e.message);
      res.code(500).send("PIN check failed");
    }
  },

  // First PIN for an account that has none (required before the wallet
  // opens). Changing an existing PIN goes through /pin/reset or /user.
  async setFirstPin(req, res) {
    const { body, user } = req;
    try {
      if (hasPin(user)) return res.code(409).send({ message: "PIN already set" });
      if (!PIN_PATTERN.test(String(body?.newpin || "")))
        return res.code(400).send({ message: "PIN must be 6 digits" });
      await setPin(user, String(body.newpin));
      const safe = pick(user, whitelist);
      emit(user.id, "user", safe);
      res.send({ user: safe });
    } catch (e) {
      err("set pin failed", e.message);
      res.code(500).send("Could not set PIN");
    }
  },

  // Forgot PIN: prove the account with its password (and 2FA code when 2FA
  // is on), then set a new PIN. The wallet unlock secret does not change, so
  // the wallet on this device keeps opening with the new PIN.
  async resetPin(req, res) {
    const { body, user } = req;
    try {
      const newpin = String(body?.newpin || "");
      if (!PIN_PATTERN.test(newpin))
        return res.code(400).send({ message: "PIN must be 6 digits" });
      if (!user.password)
        return res
          .code(400)
          .send({ message: "This account has no password to confirm with" });

      const check = loginRateLimiter.check(`pinreset:${user.id}`);
      if (!check.allowed)
        return res.code(429).send({ message: "Too many tries. Wait and retry." });

      const okPassword = await Bun.password
        .verify(String(body?.password || ""), user.password)
        .catch(() => false);
      if (!okPassword) {
        return res.code(403).send({ message: "Password is incorrect" });
      }
      if (user.twofa) {
        const code = String(body?.token || "");
        if (!code || !authenticator.check(code, user.otpsecret)) {
          return res
            .code(403)
            .send({ message: "2FA code is incorrect", code: "2FA_REQUIRED" });
        }
      }
      loginRateLimiter.reset(`pinreset:${user.id}`);
      await setPin(user, newpin);
      warn("pin reset", user.username);
      const safe = pick(user, whitelist);
      emit(user.id, "user", safe);
      res.send({ user: safe });
    } catch (e) {
      err("pin reset failed", e.message);
      res.code(500).send("Could not reset PIN");
    }
  },

  async otpsecret(req, res) {
    try {
      await requirePin(req);
      const { otpsecret, username } = req.user;
      // Generate the OTP URI for QR code
      const uri = `otpauth://totp/DGEN:${username}?secret=${otpsecret}&issuer=DGEN`;
      res.send({ 
        secret: otpsecret, 
        username,
        uri
      });
    } catch (e) {
      res.code(500).send(e.message);
    }
  },

  async contacts(req, res) {
    const { params, user } = req;
    const { id } = user;
    const lastlen = (await g(`${id}:lastlen`)) || 0;
    const len = await safeDb.lLen(`${id}:payments`);
    const payments =
      (await safeDb.lRange(`${id}:payments`, 0, len - lastlen)) || [];
    await safeDb.set(`${id}:lastlen`, String(len));

    let contacts = (await g(`${id}:contacts`)) || [];
    const pinsArray = await safeDb.sMembers(`${id}:pins`);
    const trustArray = await safeDb.sMembers(`${id}:trust`);

    for (const { ref } of (
      await Promise.all(
        payments.reverse().map(async (id) => await g(`payment:${id}`)),
      )
    ).filter((p) => p && p.type === PaymentType.internal && p.ref)) {
      if (ref === id) continue;
      const i = contacts.findIndex((c) => c && c.id === ref);
      if (~i) contacts.splice(i, 1);
      let u = await g(`user:${ref}`);
      if (typeof u === "string") u = await g(`user:${ref}`);
      if (u) contacts.unshift(pick(u, ["id", "picture", "username"]));
    }

    await s(`${id}:contacts`, contacts);

    const pinned = contacts
      .filter((c) => pinsArray.includes(c.id))
      .sort((a, b) => a.username.localeCompare(b.username));

    pinned.map((c) => {
      c.pinned = true;
    });

    const trusted = contacts
      .filter((c) => trustArray.includes(c.id))
      .sort((a, b) => a.username.localeCompare(b.username));

    trusted.map((c) => {
      c.trusted = true;
    });

    let { limit } = params;
    limit ||= contacts.length;
    contacts = contacts.filter((c) => !pinsArray.includes(c.id));
    contacts = contacts.slice(0, limit);

    const combined = [...pinned, ...contacts];

    res.send(combined);
  },

  async del(req, res) {
    let {
      params: { username },
      user,
    } = req;
    username = username.toLowerCase();

    if (!user?.admin) {
      return res.code(403).send("Forbidden: Admin access required");
    }

    const { id, pubkey } = await g(
      `user:${await g(`user:${username.replace(/\s/g, "").toLowerCase()}`)}`,
    );
    const invoices = await db.lRange(`${id}:invoices`, 0, -1);
    const payments = await db.lRange(`${id}:payments`, 0, -1);

    for (const invoice of invoices) db.del(`invoice:${(invoice as any).id}`);
    for (const payment of payments) db.del(`payment:${(payment as any).id}`);
    db.del(`user:${username.toLowerCase()}`);
    db.del(`user:${id}`);
    db.del(`user:${pubkey}`);
    deleteUnlockSecret(id);

    res.send({});
  },

  async reset(req, res) {
    const {
      body: { code, username, password },
      user: u,
    } = req;
    const admin = u?.admin;
    let id;
    let user;

    // Per-IP and per-code limits on reset attempts (security audit M-2).
    const resetIp = getClientIp(req) || req.ip || "unknown";
    const ipCheck = emailRateLimiter.check(`reset:ip:${resetIp}`);
    const codeCheck = emailRateLimiter.check(
      `reset:code:${admin ? `admin:${String(username || "").toLowerCase()}` : String(code || "")}`,
    );
    if (!ipCheck.allowed || !codeCheck.allowed) {
      return res.code(429).send({
        error: "Too many tries. Wait and retry.",
        retryAfter:
          Math.ceil(
            (Math.max(ipCheck.resetAt || 0, codeCheck.resetAt || 0) - Date.now()) /
              1000,
          ) || 1,
      });
    }

    if (admin) {
      id = await g(`user:${username.toLowerCase().replace(/\s/g, "")}`);
      user = await g(`user:${id}`);
    } else {
      id = await g(`reset:${code}`);
      user = await g(`user:${id}`);
    }

    if (!user) fail("user not found");

    // Reject empty or short passwords before anything changes (audit M-3).
    if (!isStrongEnoughPassword(password))
      failValidation(
        `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      );

    // Per-email limit as well (security audit M-2).
    if (typeof user.email === "string" && user.email) {
      const emailCheck = emailRateLimiter.check(
        `reset:email:${user.email.toLowerCase()}`,
      );
      if (!emailCheck.allowed)
        return res.code(429).send({
          error: "Too many tries. Wait and retry.",
          retryAfter: Math.ceil((emailCheck.resetAt! - Date.now()) / 1000),
        });
    }

    // With 2FA on, the emailed reset link alone is not enough: the current
    // 2FA code is needed too, otherwise a reset would also wipe the PIN
    // (security audit M-3). Admins resetting an account are exempt.
    if (user.twofa && !admin) {
      const token = String(req.body?.token || "");
      const check = twoFactorRateLimiter.check(`reset:${user.id}`);
      if (!check.allowed)
        return res.code(429).send({
          error: "Too many 2FA attempts",
          retryAfter: Math.ceil((check.resetAt! - Date.now()) / 1000),
        });
      if (!token || !authenticator.check(token, user.otpsecret))
        return res
          .code(403)
          .send({ message: "2FA code is required", code: "2FA_REQUIRED" });
      twoFactorRateLimiter.reset(`reset:${user.id}`);
    }

    // The reset code is a secret, so it is not written to the log.
    warn("password reset", user.username, getClientIp(req) ?? "unknown");

    try {
      clearPin(user);
      user.nsec = null;

      user.password = await Bun.password.hash(password, {
        algorithm: "bcrypt",
        cost: 12,
      });
      // Log out every session that existed before the reset
      user.passwordChangedAt = Date.now();

      await s(`user:${id}`, user);
      await db.del(`reset:${code}`);

      res.send(pick(user, whitelist));
    } catch (e) {
      err("password reset failed", e.message);
      bail(res, e.message);
    }
  },

  async printerlogin(req, res) {
    const {
      body: { username, topic },
    } = req;
    if (username === topic) res.send({ ok: true });
    else bail(res, "unauthorized");
  },

  async acl(req, res) {
    const {
      body: { username, topic },
    } = req;
    if (username === topic) res.send({ ok: true });
    else bail(res, "unauthorized");
  },

  async superuser(req, res) {
    const {
      body: { username: _ },
    } = req;
    // MQTT is not used, so this broker auth webhook never grants access
    // (security review L5).
    bail(res, "unauthorized");
  },

  async request(req, res) {
    const { email } = req.body;
    const { user } = req;
    const { id } = user;

    try {
      if (typeof email !== "string" || !email.trim()) fail("email not provided");
      // Per-account limit on verification emails (security audit M-2).
      const check = accountActionRateLimiter.check(`request:${id}`);
      if (!check.allowed)
        return res.code(429).send({
          error: "Too many tries. Wait and retry.",
          retryAfter: Math.ceil((check.resetAt! - Date.now()) / 1000),
        });

      // Do not reveal whether an email belongs to another account (audit M-2).
      // Answer as usual but send nothing and change nothing.
      const owner = await g(`email:${email.toLowerCase()}`);
      if (owner && owner !== id) return res.send({ ok: true });

      const { username } = user;

      if (email !== user.email) {
        user.verified = false;
        await s(`user:${id}`, user);
        user.email = email;
      }

      const code = v4();
      await saveVerification(id, email, code);
      const link = `${config.url}/verify/${code}`;
      const subject = "Email Verification";

      l("verifying email", user.username, email);

      await mail(user, subject, templates.verifyEmail, {
        username,
        link,
      });

      res.send({ ok: true });
    } catch (e) {
      bail(res, e.message);
    }
  },

  async verify(req, res) {
    const {
      params: { code },
    } = req;
    try {
      // Per-IP and per-code limits (security audit M-2).
      const ip = getClientIp(req) || req.ip || "unknown";
      const ipCheck = emailRateLimiter.check(`verify:ip:${ip}`);
      const codeCheck = emailRateLimiter.check(`verify:code:${String(code || "")}`);
      if (!ipCheck.allowed || !codeCheck.allowed) {
        return res.code(429).send({
          error: "Too many tries. Wait and retry.",
          retryAfter:
            Math.ceil(
              (Math.max(ipCheck.resetAt || 0, codeCheck.resetAt || 0) -
                Date.now()) /
                1000,
            ) || 1,
        });
      }
      const user = await completeVerification(code);

      res.send(pick(user, whitelist));
    } catch (e) {
      bail(res, e.message);
    }
  },

  async forgot(req, res) {
    const {
      body: { email },
    } = req;
    try {
      // Per-IP and per-email limits stop reset email flooding (audit M-2).
      const ip = getClientIp(req) || req.ip || "unknown";
      const normalizedEmail =
        typeof email === "string" ? email.toLowerCase().trim() : "";
      const ipCheck = emailRateLimiter.check(`forgot:ip:${ip}`);
      const emailCheck = emailRateLimiter.check(`forgot:email:${normalizedEmail}`);
      if (!ipCheck.allowed || !emailCheck.allowed) {
        return res.code(429).send({
          error: "Too many tries. Wait and retry.",
          retryAfter:
            Math.ceil(
              (Math.max(ipCheck.resetAt || 0, emailCheck.resetAt || 0) -
                Date.now()) /
                1000,
            ) || 1,
        });
      }
      if (!normalizedEmail) return res.send({});
      const uid = await g(`email:${normalizedEmail}`);
      const user = await g(`user:${uid}`);

      if (user) {
        const code = v4();
        const link = `${config.url}/reset/${code}`;
        await db.set(`reset:${code}`, uid, { EX: 300 });

        await mail(user, "Password reset", templates.passwordReset, {
          ...user,
          link,
        });
      }

      res.send({});
    } catch (e) {
      bail(res, e.message);
    }
  },

  async hidepay(req, res) {
    const {
      body: { username },
    } = req;
    const u = await getUser(username);
    u.hidepay = true;
    await s(`user:${u.id}`, u);
    res.send({});
  },

  async unlimit(req, res) {
    const {
      body: { username },
    } = req;
    const u = await getUser(username);
    u.unlimited = true;
    await s(`user:${u.id}`, u);
    res.send({});
  },

  async printer(req, res) {
    const { ssid, key, username, password } = req.body || {};
    // One line each, printable, bounded. A newline would add lines to the
    // printer config file.
    const field = (v: unknown, max: number) =>
      typeof v === "string" && v.length <= max && /^[\x20-\x7E]*$/.test(v);
    if (
      !field(ssid, 64) ||
      !field(key, 128) ||
      !field(username, 64) ||
      !field(password, 128)
    )
      return res.code(400).send({ error: "Invalid printer settings" });

    // A private folder per request, so two requests never mix files.
    const work = await mkdtemp(join(tmpdir(), "printer-"));
    const dir = join(work, "fs");
    const output = join(work, "littlefs.img");
    try {
      await mkdir(dir);
      await writeFile(
        join(dir, "config.txt"),
        `${ssid}\n${key}\n${username}\n${password}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await $`./mklittlefs -c ${dir} -p 256 -b 4096 -s 0x20000 ${output}`.quiet();
      const img = await readFile(output);
      res.header("Content-Type", "application/octet-stream");
      res.header("Content-Disposition", "attachment; filename=littlefs.img");
      return res.send(img);
    } catch (error) {
      return res.code(500).send({ error: "Failed to generate LittleFS image" });
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  },

  async app(req, res) {
    const { pubkey } = req.params;
    const { user } = req;
    const app = await g(`app:${pubkey}`);
    if (app.uid !== user.id) fail("unauthorized");

    // const lud16 = `${user.username}@${host}`;

    const pids = (await db.lRange(`${pubkey}:payments`, 0, -1)) || [];

    const payments = await Promise.all(
      pids.map(async (pid) => {
        const p = await g(`payment:${pid}`);
        p.user = await g(`user:${p.uid}`);
        return p;
      }),
    );

    // app.nwc = `nostr+walletconnect://${serverPubkey}?relay=${relay}&secret=${app.secret}&lud16=${lud16}`; // Nostr disabled
    app.payments = payments.filter((p) => p);

    res.send(app);
  },

  async apps(req, res) {
    const { user } = req;
    const pubkeys = await safeDb.sMembers(`${user.id}:apps`);
    const pubkeysArray = Array.isArray(pubkeys) ? pubkeys : Array.from(pubkeys);
    const apps = await Promise.all(pubkeysArray.map((p) => g(`app:${p}`)));

    // const lud16 = `${user.username}@${host}`;

    await Promise.all(
      apps.map(async (a) => {
        // if (a.secret)
        //   a.nwc = `nostr+walletconnect://${serverPubkey}?relay=${relay}&secret=${a.secret}&lud16=${lud16}`; // Nostr disabled

        const pids = await db.lRange(`${a.pubkey}:payments`, 0, -1);
        let payments = await Promise.all(
          pids.map((pid) => g(`payment:${pid}`)),
        );
        payments = payments.filter((p) => p);
        a.spent = payments.reduce(
          (a, b) =>
            a +
            (Math.abs(parseInt(b.amount || 0)) +
              parseInt(b.fee || 0) +
              parseInt(b.ourfee || 0)),
          0,
        );
      }),
    );

    res.send(apps);
  },

  async updateApp(req, res) {
    try {
      let {
        secret,
        pubkey,
        max_amount,
        max_fee,
        budget_renewal,
        name,
        notify,
      } = req.body;

      const { user } = req;
      const uid = user.id;
      // The stored key comes from the secret when one is sent, so work that
      // out before the ownership check (security audit M-4).
      if (secret) pubkey = getPublicKey(secret);
      if (typeof pubkey !== "string" || !pubkey) fail("pubkey required");

      // Apps are stored under app:<pubkey> (security review M8).
      let app = await g(`app:${pubkey}`);

      if (app && uid !== app.uid) fail("Unauthorized");
      notify = String(notify) === "true";

      app = {
        ...app,
        pubkey,
        max_amount,
        max_fee,
        budget_renewal,
        name,
        notify,
        uid,
        secret,
      };

      if (!app?.created) app.created = Date.now();

      await s(`app:${pubkey}`, app);
      await safeDb.sAdd(`${uid}:apps`, pubkey);

      res.send({});
    } catch (e) {
      console.error("Error:", e.message);
      bail(res, e.message);
    }
  },

  async deleteApp(req, res) {
    try {
      const { user } = req;
      const uid = user.id;
      const { pubkey } = req.body;
      const app = await g(`app:${pubkey}`);
      if (app && uid !== app.uid) fail("Unauthorized");
      await safeDb.sRem(`${uid}:apps`, pubkey);
      await safeDb.del(`app:${pubkey}`);
      res.send({});
    } catch (e) {
      console.error("Error:", e.message);
      bail(res, e.message);
    }
  },

  async addPin(req, res) {
    const { id: uid } = req.user;
    const { id } = req.body;
    await safeDb.sAdd(`${uid}:pins`, id);
    res.send({});
  },

  async deletePin(req, res) {
    const { id: uid } = req.user;
    const { id } = req.body;
    await safeDb.sRem(`${uid}:pins`, id);
    res.send({});
  },

  async trust(req, res) {
    const { id } = req.user;
    res.send(await safeDb.sMembers(`${id}:trust`));
  },

  async addTrust(req, res) {
    const { id: uid } = req.user;
    const { id } = req.body;
    await safeDb.sAdd(`${uid}:trust`, id);
    res.send({});
  },

  async deleteTrust(req, res) {
    const { id: uid } = req.user;
    const { id } = req.body;
    await safeDb.sRem(`${uid}:trust`, id);
    res.send({});
  },

  async credits(req, res) {
    const { id } = req.user;
    const bitcoin = await g(`credit:bitcoin:${id}`);
    const lightning = await g(`credit:lightning:${id}`);
    const liquid = await g(`credit:liquid:${id}`);
    res.send({ bitcoin, lightning, liquid });
  },
};

// Records that the signed-in user accepted a Terms version.
export const terms = {
  async accept(req, res) {
    const { user, body } = req;
    try {
      if (!user) return res.code(401).send({ error: "Unauthorized" });
      const version = normalizeTermsVersion(body?.termsVersion);
      if (!version) {
        return res
          .code(400)
          .send({ error: "termsVersion must be a date like YYYY-MM-DD" });
      }
      // Load the latest record so a concurrent profile change is not lost.
      const current = (await getUser(user.id)) || user;
      recordTermsAcceptance(current, version);
      await s(`user:${current.id}`, current);
      res.send({
        ok: true,
        termsVersion: current.termsVersion,
        termsAcceptedAt: current.termsAcceptedAt,
      });
    } catch (e) {
      err("problem saving terms acceptance", e.message);
      res.code(500).send({ error: "Could not save terms acceptance" });
    }
  },
};
