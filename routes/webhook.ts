import { createHash, randomUUID } from "node:crypto";
import { db, g, s } from "../lib/db";
import { getConfig } from "../lib/config-loader";
import {
  WebhookAuthError,
  authenticateNotify,
  createWebhookToken,
  getWebhookSecret,
  isValidRequestId,
  parseNotifyPayload,
  sanitizeRespondBody,
} from "../lib/security/webhookAuth";
import { emit } from "../lib/sockets";

if (!getWebhookSecret())
  console.warn(
    "[Webhook] BREEZ_WEBHOOK_SECRET is not set (or shorter than 32 characters); /api/v1/notify will reject every call",
  );

const REQUEST_TTL_SECONDS = 300;
const RESPONSE_TTL_SECONDS = 60;
const REPLAY_TTL_SECONDS = 600;
const WAIT_SECONDS = 30;

const sendError = (res, e) => {
  if (e instanceof WebhookAuthError)
    return res.code(e.status).send({ status: "ERROR", reason: e.message });
  console.error("[Webhook] Error:", e?.message);
  return res.code(500).send({ status: "ERROR", reason: "internal error" });
};

export default {
  // Called by the Breez LNURL service when someone pays a user's address.
  async notify(req, res) {
    try {
      const userId = authenticateNotify(req.query);
      const payload = parseNotifyPayload(req.body);

      // Replay protection: each Breez request has a unique reply_url.
      const replayKey = `webhook:seen:${createHash("sha256")
        .update(`${userId}:${payload.template}:${payload.data.reply_url}`)
        .digest("hex")}`;
      const fresh = await db.set(replayKey, "1", {
        NX: true,
        EX: REPLAY_TTL_SECONDS,
      });
      if (fresh !== "OK")
        throw new WebhookAuthError(409, "duplicate webhook request");

      console.log("[Webhook] Received", {
        template: payload.template,
        userId,
      });

      const requestId = randomUUID();
      await s(`webhook:${requestId}`, {
        userId,
        template: payload.template,
        timestamp: Date.now(),
      });
      await db.expire(`webhook:${requestId}`, REQUEST_TTL_SECONDS);

      emit(userId, "webhook-request", { requestId, payload });

      for (let i = 0; i < WAIT_SECONDS; i++) {
        const response = await g(`webhook:${requestId}:response`);
        if (response) return res.send(response);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      res.code(408).send({
        status: "ERROR",
        reason: "User offline or timeout",
      });
    } catch (e) {
      sendError(res, e);
    }
  },

  // The signed-in browser posts its answer here. Only the user the request
  // was sent to can answer it, and only once.
  async respond(req, res) {
    try {
      const { requestId, response } = req.body || {};
      if (!isValidRequestId(requestId))
        throw new WebhookAuthError(400, "invalid requestId");

      const pending = await g(`webhook:${requestId}`);
      if (!pending || pending.userId !== req.user?.id)
        throw new WebhookAuthError(404, "request not found");

      const clean = sanitizeRespondBody(response);
      const stored = await db.set(
        `webhook:${requestId}:response`,
        JSON.stringify(clean),
        { NX: true, EX: RESPONSE_TTL_SECONDS },
      );
      if (stored !== "OK")
        throw new WebhookAuthError(409, "request already answered");

      res.send({ status: "ok" });
    } catch (e) {
      sendError(res, e);
    }
  },

  // Signed-in users fetch the webhook path to register with Breez.
  async url(req, res) {
    const secret = getWebhookSecret();
    if (!secret)
      return res
        .code(503)
        .send({ status: "ERROR", reason: "webhook not configured" });
    const userId = req.user.id;
    const token = createWebhookToken(secret, userId);
    const path = `/api/v1/notify?user=${encodeURIComponent(userId)}&token=${token}`;
    res.send({ path, url: `${getConfig().url}${path}` });
  },
};
