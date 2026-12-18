// A sealed box: a secret one Worker keeps and only another can read. The keeper holds a public key,
// so nothing it has (its database, its own secrets) opens what it stores; the opener holds the
// private one and keeps no boxes. repo keeps Codespaces secrets and saved keys this way, and the engine
// opens one only for the call or the machine it's for (program projects/keys/notebooks/codespace-secrets.md).
//
// `b1.<kid>.<b64url(ephemeral public key)>.<b64url(iv)>.<b64url(ciphertext)>`: X25519 between a key
// made for this box and the recipient's, HKDF-SHA-256 over both public keys, then AES-256-GCM. The
// box is bound to `context`, which names its use and whose it is: one moved to another account's row
// doesn't open there. The kid picks the private key, so the ring rotates: a box is sealed to the
// first public key listed, and an older one opens while its private key is still in the ring.

/** A key, as whichever runtime's types compile this names it (Node's or Workers'). */
type BoxKey = Awaited<ReturnType<typeof crypto.subtle.deriveKey>>;
const BOX_PREFIX = "b1";
const HKDF_USE = "githost sealed box v1";
const RAW_KEY_BYTES = 32;
const IV_BYTES = 12;
/** A kid, as claims.ts's rings take one: no ".", which separates a box's parts. */
const BOX_KID = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isPair = (v: unknown): v is { publicKey: BoxKey; privateKey: BoxKey } =>
  typeof v === "object" && v !== null && "publicKey" in v && "privateKey" in v;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function unb64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!BASE64URL.test(text)) return undefined;
  try {
    return Uint8Array.from(
      atob(text.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The raw bytes of a JWK's `x` or `d`. */
function raw(
  jwk: unknown,
  part: "x" | "d",
): Uint8Array<ArrayBuffer> | undefined {
  if (!isRecord(jwk) || jwk.kty !== "OKP" || jwk.crv !== "X25519")
    return undefined;
  const text = jwk[part];
  const bytes = typeof text === "string" ? unb64url(text) : undefined;
  return bytes?.length === RAW_KEY_BYTES ? bytes : undefined;
}

/** A recipient: `{kid: publicJwk}`'s first, the one boxes are sealed to now. */
interface BoxRecipient {
  readonly kid: string;
  readonly x: Uint8Array<ArrayBuffer>;
}

/** The key `publicKeys` seals to; undefined when it lists none, as on an instance that has none set. */
function recipientOf(publicKeys: string): BoxRecipient | undefined {
  const ring = parsed(publicKeys);
  if (!isRecord(ring)) return undefined;
  const first = Object.entries(ring)[0];
  if (first === undefined || !BOX_KID.test(first[0])) return undefined;
  const x = raw(first[1], "x");
  return x === undefined ? undefined : { kid: first[0], x };
}

/** Whether `publicKeys` has a key to seal to. */
function canSeal(publicKeys: string): boolean {
  return recipientOf(publicKeys) !== undefined;
}

const importPublic = (x: Uint8Array<ArrayBuffer>): Promise<BoxKey> =>
  crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "X25519", x: b64url(x) },
    { name: "X25519" },
    false,
    [],
  );

/** The box's AES key: the two keys' agreement, through HKDF over both public halves. */
async function boxKey(
  own: BoxKey,
  theirs: BoxKey,
  ephemeral: Uint8Array,
  recipient: Uint8Array,
  use: "encrypt" | "decrypt",
): Promise<BoxKey> {
  // Named apart: workers-types spells the field `$public`, which no runtime reads.
  const agreement = { name: "X25519", public: theirs };
  const agreed = await crypto.subtle.deriveBits(agreement, own, 256);
  const base = await crypto.subtle.importKey("raw", agreed, "HKDF", false, [
    "deriveKey",
  ]);
  const salt = new Uint8Array(ephemeral.length + recipient.length);
  salt.set(ephemeral);
  salt.set(recipient, ephemeral.length);
  return await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(HKDF_USE) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [use],
  );
}

/**
 * `secret` sealed to the first key of `publicKeys` (`{kid: publicJwk}` as JSON), bound to `context`.
 * Throws when there is no key: a secret is never kept in the clear.
 */
async function sealBox(
  publicKeys: string,
  context: string,
  secret: string,
): Promise<string> {
  const to = recipientOf(publicKeys);
  if (to === undefined) throw new Error("sealed box: no public key to seal to");
  const pair: unknown = await crypto.subtle.generateKey(
    { name: "X25519" },
    true,
    ["deriveBits"],
  );
  if (!isPair(pair)) throw new Error("sealed box: no key pair made");
  const ephemeral = raw(
    await crypto.subtle.exportKey("jwk", pair.publicKey),
    "x",
  );
  if (ephemeral === undefined)
    throw new Error("sealed box: the key made for it didn't export");
  const key = await boxKey(
    pair.privateKey,
    await importPublic(to.x),
    ephemeral,
    to.x,
    "encrypt",
  );
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    key,
    encoder.encode(secret),
  );
  return [
    BOX_PREFIX,
    to.kid,
    b64url(ephemeral),
    b64url(iv),
    b64url(new Uint8Array(sealed)),
  ].join(".");
}

/**
 * What `box` holds, opened with the private key its kid names in `privateKeys`
 * (`[{kid, privateJwk}]` as JSON); undefined when no key of the ring opens it for `context`.
 */
async function openBox(
  privateKeys: string,
  context: string,
  box: string,
): Promise<string | undefined> {
  const [prefix, kid, epk, nonce, body, ...rest] = box.split(".");
  if (prefix !== BOX_PREFIX || body === undefined || rest.length > 0)
    return undefined;
  const ring = parsed(privateKeys);
  const entry: unknown = Array.isArray(ring)
    ? ring.find((e: unknown) => isRecord(e) && e.kid === kid)
    : undefined;
  const jwk = isRecord(entry) ? entry.privateJwk : undefined;
  const x = raw(jwk, "x");
  const d = raw(jwk, "d");
  const ephemeral = unb64url(epk ?? "");
  const iv = unb64url(nonce ?? "");
  const sealed = unb64url(body);
  if (
    x === undefined ||
    d === undefined ||
    ephemeral?.length !== RAW_KEY_BYTES ||
    iv?.length !== IV_BYTES ||
    sealed === undefined
  )
    return undefined;
  try {
    const own = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "X25519", x: b64url(x), d: b64url(d) },
      { name: "X25519" },
      false,
      ["deriveBits"],
    );
    const key = await boxKey(
      own,
      await importPublic(ephemeral),
      ephemeral,
      x,
      "decrypt",
    );
    return decoder.decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
        key,
        sealed,
      ),
    );
  } catch {
    return undefined;
  }
}

export { canSeal, openBox, sealBox };
