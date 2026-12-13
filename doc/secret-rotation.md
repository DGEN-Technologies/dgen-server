# Rotating server secrets

Rotate every secret below at least once a year, and straight away if one may
have leaked (seen in a log, a screenshot, a chat, a public repo, or by someone
who has left). Never put a secret in code, a commit, or a VITE_/PUBLIC_
variable. They live only in Railway (dgen-server) and Netlify settings.

Make a value: `bun scripts/new-secret.ts NAME` prints a random value and the
exact steps.

| Secret (Railway, dgen-server) | What it protects | How to rotate | Effect on users |
| --- | --- | --- | --- |
| JWT_SECRET | Login tokens | Move old value to JWT_SECRET_PREVIOUS, set new, deploy. Delete PREVIOUS after 30 days | None |
| BREEZ_WEBHOOK_SECRET | Lightning address payment notices | Move old value to BREEZ_WEBHOOK_SECRET_PREVIOUS, set new, deploy. Delete PREVIOUS after 30 days | None |
| SESSION_SECRET | Server session cookie | Set new, deploy | None (JWT login is separate) |
| ADMIN_PASSWORD | Admin-only actions | Set new (12+ characters), deploy | None |
| SWAP_API_KEY | Swaps (provider set by SWAP_PROVIDER_URL) | New key from the swap provider, set, deploy, then disable the old key there | Open quotes need refreshing |
| BREEZ_LNURL_PROXY_SECRET | name@dgentech.io addresses | Ask Breez for a new secret, set, deploy | Addresses pause for the few seconds between |
| Redis password | All stored data | Railway Redis > Variables > regenerate; dgen-server picks it up by reference | Short reconnect |
| ANTHROPIC_API_KEY (GitHub secret, ORBIT_SENTRY) | Auto-fix robot | New key, update the GitHub secret, revoke the old key | None |

Breez and Spark API keys (VITE_BREEZ_API_KEY, VITE_SPARK_API_KEY on Netlify)
are shipped to browsers by design and are not secrets (confirmed by Breez).

After any rotation: run the wallet test robot (Actions > Wallet test robot >
Run workflow) and check wallet.dgentech.io logs in.
