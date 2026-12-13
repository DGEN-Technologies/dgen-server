/**
 * Print fresh random values for rotating server secrets.
 *
 *   bun scripts/new-secret.ts            # one 64-hex-char value
 *   bun scripts/new-secret.ts JWT_SECRET # the value plus the exact steps
 *
 * Nothing is sent anywhere; values are only printed. See doc/secret-rotation.md.
 */
import { randomBytes } from "node:crypto";

const name = process.argv[2];
const value = randomBytes(32).toString("hex");

const twoStep = new Set(["JWT_SECRET", "BREEZ_WEBHOOK_SECRET"]);

if (!name) {
  console.log(value);
} else if (twoStep.has(name)) {
  console.log(`New ${name}: ${value}

In Railway (dgen-server, each environment):
  1. Copy the current ${name} into ${name}_PREVIOUS.
  2. Set ${name} to the new value above.
  3. Deploy. Nobody is logged out and existing links keep working.
  4. After 30 days, delete ${name}_PREVIOUS.`);
} else {
  console.log(`New ${name}: ${value}

In Railway (dgen-server, each environment): set ${name} to the value above and deploy.
See doc/secret-rotation.md for what this one affects.`);
}
