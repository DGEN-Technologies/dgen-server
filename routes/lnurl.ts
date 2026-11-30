import { db, g, s } from "../lib/db";
import { generate } from "../lib/invoices";
import { err, warn } from "../lib/logging";
import { serverPubkey } from "../lib/nostr";
import { SATS, bail, fail, getInvoice, getUser } from "../lib/utils";
import { bech32 } from "bech32";
import { SsrfError, fetchPublicJson } from "../lib/security/ssrf";
import { v4 } from "uuid";

import { PaymentType } from "../lib/types";
import { getConfig } from "../lib/config-loader";

const config = getConfig();
const URL = config.url;
const host = URL.split("/").at(-1);
const fiveMinutes = 1000 * 60 * 5;

const LNURL_FIELDS = [
  "tag",
  "callback",
  "k1",
  "minSendable",
  "maxSendable",
  "metadata",
  "commentAllowed",
  "payerData",
  "allowsNostr",
  "nostrPubkey",
  "defaultDescription",
  "minWithdrawable",
  "maxWithdrawable",
  "balanceCheck",
  "status",
  "reason",
] as const;

/**
 * Return only documented LNURL fields (LUD-06, LUD-03, LUD-12, LUD-16,
 * LUD-18, NIP-57), never the raw upstream body.
 */
export const pickLnurlFields = (body: unknown) => {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new SsrfError("unexpected lnurl response");
  const out: Record<string, unknown> = {};
  for (const key of LNURL_FIELDS) {
    const value = (body as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value === "string" && value.length > 200_000) continue;
    out[key] = value;
  }
  return out;
};

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

/** Validate user@domain and normalise it. Returns null when invalid. */
export const parseLightningAddress = (address: unknown) => {
  if (typeof address !== "string" || address.length > 320) return null;
  const parts = address.trim().toLowerCase().split("@");
  if (parts.length !== 2) return null;
  const [name, domain] = parts;
  if (!/^[a-z0-9._+-]{1,64}$/.test(name)) return null;
  if (!HOSTNAME_RE.test(domain)) return null;
  return { name, domain };
};

export default {
  async encode(req, res) {
    const address = req.query?.address;
    const parsed = parseLightningAddress(address);
    if (!parsed) return res.code(400).send("invalid lightning address");
    const { name, domain } = parsed;
    const url = `https://${domain}/.well-known/lnurlp/${name}`;

    try {
      const r: any = await fetchPublicJson(url);
      if (r?.tag !== "payRequest") fail("not an ln address");
    } catch (e) {
      warn("failed to lookup lightning address", domain);
      return res.code(502).send("failed to lookup lightning address");
    }

    const enc = bech32.encode("lnurl", bech32.toWords(Buffer.from(url)), 20000);
    res.send(enc);
  },

  async decode(req, res) {
    const text = req.query?.text;
    if (typeof text !== "string" || !text || text.length > 2048)
      return res.code(400).send("invalid lnurl");

    let url: string;
    try {
      url = Buffer.from(
        bech32.fromWords(bech32.decode(text, 20000).words),
      ).toString();
    } catch {
      return res.code(400).send("invalid lnurl");
    }

    try {
      const r = await fetchPublicJson(url);
      res.send(pickLnurlFields(r));
    } catch (e) {
      const reason =
        e instanceof SsrfError ? e.message : "lnurl service request failed";
      res.code(502).send(`lnurl lookup failed: ${reason}`);
    }
  },

  async lnurlp(req, res) {
    const {
      params: { username },
      query: { minSendable = 1000, maxSendable = 100000000000 },
    } = req;
    try {
      const user = await getUser(
        username
          .replace("lightning:", "")
          .replace(/\s/g, "")
          .replace("=", "")
          .toLowerCase(),
      );

      if (!user) fail(`User ${username} not found`);
      const { id: uid } = user;

      const metadata = JSON.stringify([
        ["text/plain", `Paying ${username}@${host}`],
        ["text/identifier", `${username}@${host}`],
      ]);

      const id = v4();
      await s(`lnurl:${id}`, uid);

      res.send({
        allowsNostr: true,
        minSendable,
        maxSendable,
        metadata,
        nostrPubkey: serverPubkey,
        commentAllowed: 512,
        callback: `${URL}/api/lnurl/${id}`,
        tag: "payRequest",
      });
    } catch (e) {
      if (!e.message.includes("found"))
        warn("problem generating lnurlp request", username, e.message);
      bail(res, e.message);
    }
  },

  async lnurl(req, res) {
    const {
      params: { id },
      query: { amount, comment, nostr },
    } = req;
    try {
      const iid = await g(`lnurl:${id}:invoice`);
      const uid = await g(`lnurl:${id}`);
      const user = await getUser(uid);

      if (!user) fail("user not found");
      let { username } = user;
      username = username.replace(/\s/g, "").toLowerCase();

      const memo = comment ?? `Paying ${username}@${host}`;
      let metadata = JSON.stringify([
        ["text/plain", memo],
        ["text/identifier", `${username}@${host}`],
      ]);

      if (nostr) {
        try {
          const event = JSON.parse(decodeURIComponent(nostr));
          // TODO: validate the event
          await s(`zap:${id}`, event);
          metadata = nostr;
        } catch (e) {
          err("problem handling zap", e.message);
        }
      }

      const invoice = iid
        ? await g(`invoice:${iid}`)
        : await generate({
            invoice: {
              amount: Math.round(amount / 1000),
              memo: metadata,
              type: PaymentType.lightning,
            },
            user,
          });

      res.send({
        pr: invoice.text,
        routes: [],
        verify: `${URL}/api/lnurl/verify/${invoice.id}`,
      });
    } catch (e) {
      bail(res, e.message);
    }
  },

  async verify(req, res) {
    const {
      params: { id },
    } = req;
    const inv = await getInvoice(id);
    if (!inv) return res.send({ status: "ERROR", reason: "Not found" });

    const { hash, received, amount, preimage } = inv;
    const settled = received >= amount;

    res.send({ pr: hash, status: "OK", settled, preimage: preimage || null });
  },

  async pay(req, res) {
    const { amount, username } = req.params;
    try {
      const user = await getUser(username);

      const invoices = await db.lRange(`${user.id}:invoices`, 0, 10);
      let invoice;

      for (const iid of invoices) {
        const i = await getInvoice(iid);
        const paid = i.amount > 0 && i.received >= i.amount;
        const old = Date.now() - i.created > fiveMinutes;
        if (paid) break;
        if (i.own && !old) {
          invoice = i;
          break;
        }
      }

      if (invoice) {
        if (amount?.startsWith("+")) {
          const tip = invoice.amount * amount.split("+")[1];
          invoice = await generate({
            invoice: {
              ...invoice,
              tip,
            },
            user,
          });
        }
      } else {
        invoice = await generate({
          invoice: {
            amount,
            prompt: user.prompt,
            type: PaymentType.lightning,
          },
          user,
        });
      }

      const { id: uid } = user;

      const metadata = JSON.stringify([
        ["text/plain", `Paying ${username}@${host}`],
        ["text/identifier", `${username}@${host}`],
      ]);

      const id = v4();
      
      const total =
        (parseInt(invoice.amount || 0) + parseInt(invoice.tip || 0)) * 1000;

      await s(`lnurl:${id}`, uid);
      if (total > 0) await s(`lnurl:${id}:invoice`, invoice.id);

      res.send({
        allowsNostr: true,
        minSendable: invoice.amount ? total : 1000,
        maxSendable: invoice.amount ? total : 10 * 1000 * SATS,
        metadata,
        nostrPubkey: serverPubkey,
        commentAllowed: 512,
        callback: `${URL}/api/lnurl/${id}`,
        tag: "payRequest",
      });
    } catch (e) {
      if (!e.message.includes("found"))
        warn("problem generating lnurlp request", username, e.message);
      bail(res, e.message);
    }
  },

  async withdraw(req, res) {
    const {
      params: { id },
      user
    } = req;
    try {
      const fund = await g(`fund:${id}`);
      if (fund === null) fail("Fund not found");
      
      const managers = await db.sMembers(`fund:${id}:managers`);
      if (managers.length && !managers.includes(user.id)) fail("Unauthorized");
      
      const k1 = v4();
      await s(`lnurlw:${k1}`, { fundId: id, userId: user.id });
      
      res.send({
        tag: "withdrawRequest",
        callback: `${URL}/api/lnurlw/${k1}`,
        k1,
        defaultDescription: `Withdraw from fund ${id}`,
        minWithdrawable: fund > 0 ? 1000 : 0,
        maxWithdrawable: fund * 1000
      });
    } catch (e) {
      bail(res, e.message);
    }
  },

  async processWithdraw(req, res) {
    const {
      params: { k1 },
      query: { pr }
    } = req;
    try {
      const data = await g(`lnurlw:${k1}`);
      if (!data) fail("Invalid withdrawal request");
      
      const { fundId } = data;
      const fund = await g(`fund:${fundId}`);
      
      if (fund === null) fail("Fund not found");
      
      const result = await lnurlWithdraw(0, `Withdrawal from fund ${fundId}`, pr);
      
      if (result && result.success) {
        await db.del(`lnurlw:${k1}`);
        res.send({ status: "OK" });
      } else {
        fail("Withdrawal failed");
      }
    } catch (e) {
      res.send({ status: "ERROR", reason: e.message });
    }
  },
};
