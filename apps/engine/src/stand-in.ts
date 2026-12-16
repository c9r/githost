// A stand-in: what a program finds where it expects a key (program projects/product/secrets.md). It's
// made here from a secret only the engine has, the caller and the key's id, so nothing stores one, the
// same caller finds the same one each time it starts, and it means nothing from any other caller.
//
// It looks like the key it replaces, because some programs check a key before they use it: what's
// public of its kind (`sk-ant-api03-`), its length and its characters. Where it fits it also says what it
// is, so that whoever comes across one in a transcript or a commit knows no key got out.

/** What a kind of key looks like. Never anything of the key itself but its length. */
interface StandInShape {
  /** What every key of the kind starts with; "" for a kind githost doesn't know. */
  readonly prefix: string;
  /** Of the whole, the prefix included. */
  readonly length: number;
  readonly alphabet: "base64url" | "base62" | "hex";
}

type StandInKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const ALPHABETS: Readonly<Record<StandInShape["alphabet"], string>> = {
  base64url: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
  base62: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  hex: "0123456789abcdef",
};
/** What it says of itself. */
const SAYS = "githostStandIn";
const LABEL = "githost/engine/stand-in/v1";
/** Fewest characters that are the caller's own: nobody else's is ever the same by chance. */
const MIN_OWN = 20;
const MAX_LENGTH = 512;
const BLOCK_BYTES = 32;

const enc = new TextEncoder();

/** Whether a stand-in of this shape can be told from anything else. */
function isShape(shape: StandInShape): boolean {
  return (
    Number.isSafeInteger(shape.length) &&
    shape.length <= MAX_LENGTH &&
    shape.length - shape.prefix.length >= MIN_OWN &&
    /^[\x21-\x7e]*$/.test(shape.prefix) &&
    Object.hasOwn(ALPHABETS, shape.alphabet)
  );
}

/** `secret`: the first of the engine's own ring (engineSecrets). Once per request or start. */
async function standInKey(secret: string): Promise<StandInKey> {
  return await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** `caller`'s stand-in for the key `keyId`. The caller is named whole: its kind, and its ids. */
async function standInOf(
  key: StandInKey,
  caller: string,
  keyId: string,
  shape: StandInShape,
): Promise<string> {
  if (!isShape(shape)) throw new Error("stand-in: no such shape");
  const alphabet = ALPHABETS[shape.alphabet];
  const room = shape.length - shape.prefix.length;
  const says =
    shape.alphabet !== "hex" && room - SAYS.length >= MIN_OWN ? SAYS : "";
  let own = "";
  for (let block = 0; own.length < room - says.length; block++) {
    const bytes = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        // JSON, so no caller and key read together as another pair.
        enc.encode(JSON.stringify([LABEL, caller, keyId, block])),
      ),
    );
    for (let i = 0; i < BLOCK_BYTES; i++)
      own += alphabet.charAt((bytes[i] ?? 0) % alphabet.length);
  }
  return shape.prefix + says + own.slice(0, room - says.length);
}

export type { StandInKey as Key, StandInShape as Shape };
export { isShape, standInKey, standInOf };
