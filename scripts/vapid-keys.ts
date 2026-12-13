// A VAPID key pair for Web Push (RFC 8292; apps/gateway/src/push/): P-256, as the gateway's
// VAPID_KEYS secret wants it, `{"publicKey","privateKey"}` in base64url (the public key
// uncompressed, 65 bytes; the private scalar, 32). `node scripts/vapid-keys.ts` prints one;
// `pnpm acceptance:serve` keeps one in its state directory so subscriptions survive a restart;
// `pnpm selfhost` puts one as the gateway's secret on an instance's first provision.
// Make one per instance and keep it: a new key unsubscribes every device.

import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function vapidKeys(): Promise<{
  publicKey: string;
  privateKey: string;
}> {
  const k = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", k.privateKey);
  if (jwk.d === undefined) throw new Error("no private scalar exported");
  return { publicKey: pub.toString("base64url"), privateKey: jwk.d };
}

/** The same, synchronously (Node's own crypto): `pnpm selfhost` makes one in its generate-once map. */
export function vapidKeysSync(): { publicKey: string; privateKey: string } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  if (jwk.x === undefined || jwk.y === undefined || jwk.d === undefined)
    throw new Error("P-256 key without x, y or d");
  // The uncompressed point, 0x04 ‖ x ‖ y: what a browser's applicationServerKey takes.
  const pub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return { publicKey: pub.toString("base64url"), privateKey: jwk.d };
}

/** The key pair in `file`, made there on first use. */
export async function vapidKeysIn(file: string): Promise<string> {
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const s = JSON.stringify(await vapidKeys());
  writeFileSync(file, s + "\n", { mode: 0o600 });
  return s;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await vapidKeys()));
