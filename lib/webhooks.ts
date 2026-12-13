import { getConfig } from "./config-loader";
import got from "got";
import { l, err } from "./logging";
import { assertSafeUrl, safeLookup } from "./security/ssrf";

type Post = (url: string, opts: any) => Promise<any>;
let post: Post = (url, opts) => got.post(url, opts);
/** Tests swap in a fake sender. */
export const setWebhookPost = (p: Post) => {
  post = p;
};

export const callWebhook = async (invoice, payment) => {
  try {
    if (!invoice || !payment) return;

    const { address, received, text, webhook, secret } = invoice;

    if (webhook) {
      const { amount, confirmed, hash, memo } = payment;

      // Public https addresses only, certificate checked, no redirects, short
      // timeout (audit: webhooks could reach internal services with TLS
      // checks switched off).
      const target = assertSafeUrl(String(webhook));
      l("calling webhook", target.host, amount, hash);
      const res = await post(target.toString(), {
        dnsLookup: safeLookup as any,
        followRedirect: false,
        timeout: { request: 5000 },
        retry: { limit: 0 },
        json: {
          address,
          amount,
          confirmed,
          hash,
          memo,
          received,
          text,
          secret,
        },
      });
      return res;
    }
  } catch (e) {
    err("problem calling webhook", e.message);
  }
};
