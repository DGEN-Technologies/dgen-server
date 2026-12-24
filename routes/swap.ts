import { db } from "../lib/db";
import { computeEtag, sendCachedJson } from "../lib/httpCache";
import { getClientIp } from "../lib/ip";
import {
  SwapError,
  createExchange,
  getExchange,
  getQuotes,
  listCurrencies,
} from "../lib/swap";

/** Swaps a user created are remembered for 30 days so only they can look them up. */
const OWNER_TTL_SECONDS = 30 * 24 * 60 * 60;

const ownerKey = (id: string) => `swap:owner:${id}`;

const clientIpFor = (req: any): string => {
  // The wallet's own proxy passes the visitor's address in this header. It is
  // only handed to the swap provider for its fraud checks, never trusted for
  // limits or access.
  const forwarded = req.headers?.["x-dgen-client-ip"];
  if (typeof forwarded === "string" && /^[0-9a-fA-F:.]{3,45}$/.test(forwarded))
    return forwarded;
  return getClientIp(req) || req.ip || "";
};

const send = (res: any, e: any) => {
  if (e instanceof SwapError) return res.code(e.status).send({ message: e.message });
  console.error("[swap]", e?.message || e);
  return res.code(500).send({ message: "Swap failed. Try again." });
};

let cachedCurrenciesRef: unknown = null;
let cachedCurrenciesSnapshot: { serialized: string; etag: string } | null = null;

export default {
  async currencies(req: any, res: any) {
    try {
      const list = await listCurrencies();
      if (cachedCurrenciesRef !== list || !cachedCurrenciesSnapshot) {
        const serialized = JSON.stringify(list);
        cachedCurrenciesRef = list;
        cachedCurrenciesSnapshot = {
          serialized,
          etag: computeEtag(serialized),
        };
      }
      return sendCachedJson(
        req,
        res,
        list,
        "private, max-age=600",
        cachedCurrenciesSnapshot,
      );
    } catch (e) {
      return send(res, e);
    }
  },

  async quote(req: any, res: any) {
    try {
      return res.send(await getQuotes(req.query || {}));
    } catch (e) {
      return send(res, e);
    }
  },

  async create(req: any, res: any) {
    try {
      const body = req.body || {};
      const exchange = await createExchange(body, {
        ip: clientIpFor(req),
        // From the person's own browser, as the provider asks.
        userAgent: body.userAgent || req.headers?.["user-agent"],
        timezone: body.userTimezone,
        acceptLanguage: body.userAcceptLanguage || req.headers?.["accept-language"],
      });
      await db.set(ownerKey(exchange.id), String(req.user.id), {
        EX: OWNER_TTL_SECONDS,
      });
      return res.send(exchange);
    } catch (e) {
      return send(res, e);
    }
  },

  async status(req: any, res: any) {
    try {
      const id = String(req.params?.id || "");
      const owner = await db.get(ownerKey(id));
      if (!owner || owner !== String(req.user.id))
        return res.code(404).send({ message: "Swap not found" });
      return res.send(await getExchange(id));
    } catch (e) {
      return send(res, e);
    }
  },
};
