import { beforeEach, describe, expect, it } from "bun:test";
import { callWebhook, setWebhookPost } from "./webhooks";

const posts: any[] = [];

const payment = { amount: 1, confirmed: true, hash: "h", memo: "" };

beforeEach(() => {
  posts.length = 0;
  setWebhookPost(async (url, opts) => {
    posts.push({ url, opts });
    return { statusCode: 200 };
  });
});

describe("callWebhook", () => {
  it("never calls internal or plain-http addresses", async () => {
    for (const webhook of [
      "http://example.com/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest",
      "https://redis.railway.internal/",
      "https://localhost/",
    ])
      await callWebhook({ webhook }, payment);
    expect(posts.length).toBe(0);
  });

  it("calls a public https address with certificate checks and no redirects", async () => {
    await callWebhook({ webhook: "https://example.com/hook" }, payment);
    expect(posts.length).toBe(1);
    expect(posts[0].opts.followRedirect).toBe(false);
    expect(posts[0].opts.https?.rejectUnauthorized).not.toBe(false);
    expect(typeof posts[0].opts.dnsLookup).toBe("function");
  });
});
