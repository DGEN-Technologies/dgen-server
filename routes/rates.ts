import { g } from "../lib/db";
import { sendCachedJson } from "../lib/httpCache";
import { rate } from "../lib/rates";

const RATES_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=30";

export default {
  async fx(req: any, res: any) {
    const { fx } = await g("fx");
    return sendCachedJson(req, res, { fx }, RATES_CACHE_CONTROL);
  },

  async last(req: any, res: any) {
    const data = rate || (await g("rate"));
    return sendCachedJson(req, res, data, RATES_CACHE_CONTROL);
  },

  async index(req: any, res: any) {
    const data = await g("rates");
    return sendCachedJson(req, res, data, RATES_CACHE_CONTROL);
  },
};
