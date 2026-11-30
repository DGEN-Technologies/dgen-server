# DGEN

DGEN is a web-based bitcoin wallet. You can use it to send and receive Bitcoin on-chain and Lightning payments.

This repository contains the code for the API server. The frontend code is at <a href="https://github.com/DGEN-Technologies/dgen-ui">https://github.com/DGEN-Technologies/dgen-ui</a>

## Requirements

- [Bun](https://bun.sh) runtime
- Redis or KeyDB

## Quick Install

1. Clone the repository:
```bash
git clone https://github.com/DGEN-Technologies/dgen-server
cd dgen-server
```

2. Install dependencies:
```bash
bun install
```

3. Configure environment:
```bash
cp .env.example .env
# Edit .env with your configuration
```

4. Run the server:
```bash
bun index.ts
```

## Understanding DGEN

DGEN comprises the following components:
- **DGEN Server:** The main API server that handles wallet operations
- **[KeyDB](https://docs.keydb.dev/):** High performance Redis fork for data storage
- **WebSockets:** Real-time updates for transactions and balances

## Security notes

### LNURL lookups (/decode, /encode)

These routes fetch a URL that comes from the user, so they require a signed-in
user, are rate limited to 30 requests a minute per user, and go through
`lib/security/ssrf.ts`: https only, no credentials in the URL, every DNS answer
must be a public address (private, loopback, link-local, metadata, CGNAT,
benchmarking, multicast and documentation ranges are refused), redirects are
checked hop by hop (at most 3), 5 second total timeout, 256 KB response cap.
`/decode` returns only documented LNURL fields, never the raw upstream body.

### Breez LNURL-pay webhook (/api/v1/notify)

The Breez LNURL service does not sign webhook calls, so the webhook URL
registered with Breez carries a per-user token:
`/api/v1/notify?user=<id>&token=<HMAC-SHA256(BREEZ_WEBHOOK_SECRET, "breez-notify:v1:<id>")>`.
A signed-in user can fetch their own signed path from `GET /api/webhook/url`.

- `BREEZ_WEBHOOK_SECRET` (at least 32 characters, `openssl rand -hex 32`) must
  be set in every environment that should accept webhooks. When it is missing
  every notify call is rejected (fail closed).
- Payloads are schema checked (`lnurlpay_info`, `lnurlpay_invoice`), replays of
  the same Breez request are rejected, and full payloads are not logged.
- `POST /api/webhook/respond` requires the signed-in user the request was sent
  to, and each request can be answered once.
- Rotating the secret invalidates every registered webhook URL.

## License

This project is licensed under AGPL-3.0.