// A repository list's sealed cursor. A list scans at most MAX_SCAN rows for a reader who sees few,
// so a page can stop on a row the reader can't see; its cursor must still resume past that row,
// yet the row's id and name are not the reader's to read. Such a cursor leaves the Tenant sealed:
// AES-GCM under a key derived from DATA_KEYS' first entry, bound to the list (the Tenant, owner,
// sort and direction) and to its reader, so it can't be read, changed, or replayed against another
// list or by another reader, and padded to one length, so the hidden name's length doesn't show.
// The Tenant opens it on the next page, and the merge root opens it only to compare positions
// (reads-merge.ts); the merged cursor carries it sealed. A cursor after a row the reader sees stays
// in clear: it names only what the page gave.

import { HttpError } from "@githost/lib/http-error";

import type * as Directory from "./directory.ts";

/** A sealed cursor's prefix: `s1.<kid>.<base64url of iv and ciphertext>`. */
const SEALED = "s1.";

/** Every sealed cursor's plaintext length: a list cursor is `<sort>.<direction>.<id>.<key>`, a key at most 100 characters. */
const PADDED = 192;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Who reads the list and which list it is: the cursor is good for this and nothing else. */
interface CursorBinding {
  readonly tenantId: number;
  readonly ownerId: number | null;
  readonly sort: Directory.RepoSort;
  readonly direction: Directory.Direction;
  /** The reading principal's id, or `public` or `all`. */
  readonly reader: number | "public" | "all";
}

interface CursorKey {
  readonly kid: string;
  readonly key: CryptoKey;
}

const rings = new Map<string, Promise<readonly CursorKey[]>>();

function isEntry(v: unknown): v is { kid: string; key: string } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "kid") === "string" &&
    typeof Reflect.get(v, "key") === "string"
  );
}

/** DATA_KEYS as cursor keys, each derived by HKDF for this one use; a malformed entry is left out. */
async function readRing(text: string): Promise<readonly CursorKey[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const ring: CursorKey[] = [];
  for (const e of parsed) {
    if (!isEntry(e)) continue;
    const raw = Uint8Array.from(atob(e.key), (c) => c.charCodeAt(0));
    if (raw.length !== 32) continue;
    const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
      "deriveKey",
    ]);
    ring.push({
      kid: e.kid,
      key: await crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(0),
          info: encoder.encode("githost directory cursor v1"),
        },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      ),
    });
  }
  return ring;
}

function ringOf(text: string): Promise<readonly CursorKey[]> {
  let ring = rings.get(text);
  if (ring === undefined) {
    ring = readRing(text);
    rings.set(text, ring);
  }
  return ring;
}

function bound(b: CursorBinding): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    [
      "t" + String(b.tenantId),
      b.ownerId === null ? "" : String(b.ownerId),
      b.sort,
      b.direction,
      String(b.reader),
    ].join("\n"),
  );
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function unb64url(s: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(
      atob(s.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
}

const gone = (): never => {
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "cursor is not one this list gave",
  });
};

/** `cursor` sealed for `binding`. Throws when DATA_KEYS has no key: a list can't stop on a hidden row without one. */
async function sealCursor(
  keys: string,
  binding: CursorBinding,
  cursor: string,
): Promise<string> {
  const [first] = await ringOf(keys);
  if (first === undefined) throw new Error("DATA_KEYS has no key");
  const text = encoder.encode(cursor);
  if (text.length > PADDED - 2) throw new Error("A list cursor is too long");
  const plain = new Uint8Array(PADDED);
  plain[0] = text.length >> 8;
  plain[1] = text.length & 0xff;
  plain.set(text, 2);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: bound(binding) },
      first.key,
      plain,
    ),
  );
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return SEALED + first.kid + "." + b64url(out);
}

/**
 * The cursor in clear: a sealed one opened for `binding` (400 `contract` when it isn't one this
 * list gave this reader), any other as it is.
 */
async function openCursor(
  keys: string,
  binding: CursorBinding,
  cursor: string,
): Promise<string> {
  if (!cursor.startsWith(SEALED)) return cursor;
  const [kid, body, ...rest] = cursor.slice(SEALED.length).split(".");
  if (kid === undefined || body === undefined || rest.length > 0) return gone();
  const key = (await ringOf(keys)).find((k) => k.kid === kid);
  const bytes = unb64url(body);
  if (key === undefined || bytes === undefined || bytes.length < 13)
    return gone();
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: bound(binding),
        },
        key.key,
        bytes.slice(12),
      ),
    );
  } catch {
    return gone();
  }
  const length = ((plain[0] ?? 0) << 8) | (plain[1] ?? 0);
  if (plain.length !== PADDED || length > PADDED - 2) return gone();
  return decoder.decode(plain.slice(2, 2 + length));
}

/** Whether a cursor is sealed (else it's in clear). */
function isSealed(cursor: string): boolean {
  return cursor.startsWith(SEALED);
}

export type { CursorBinding };
export { isSealed, openCursor, sealCursor };
