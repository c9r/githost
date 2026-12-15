// CI secrets at rest (projects/platform/issues/ci-secrets-at-rest.md). A secret's value, and the
// private key secrets are sealed to in transit (sealed.ts), are stored encrypted: AES-256-GCM under
// a key derived per repository (HKDF-SHA-256 over its storage key) from CI_SECRETS_KEYS, a Worker
// secret that is never in storage. So a copy of the Repo DO's storage, a backup or an export alone
// opens nothing; CI still runs unattended, since the Worker holds the key.
//
// CI_SECRETS_KEYS is JSON, as JOB_TOKEN_KEYS: [{"kid": "k1", "key": "<base64 of 32 random bytes>"}].
// The first key encrypts and every key opens; a value under another key is encrypted again under
// the first the next time it is used (a run, a write). To rotate, put a new key first and keep the
// old one listed until no repository needs it (docs/selfhost/deploy.md).
//
// Stored form: `v1.<kid>.<base64url(iv || ciphertext)>`, the ciphertext bound to the repository and
// the secret's name (AES-GCM's additional data), so a row copied to another repository or name
// doesn't open. A value stored before this (no `v1.` prefix) is plain text: it opens as is, and is
// reported stale so it is encrypted on its next use.

import type { Env } from "../env";
import { b64url, unb64url } from "../auth/b64url";

const PREFIX = "v1.";
const INFO = new TextEncoder().encode("githost ci secrets v1");
const IV_BYTES = 12;

/** A repository's view of the keys: seal under the first, open under any. */
export interface AtRest {
  /** `text`, stored as `name` in this repository. */
  seal(name: string, text: string): Promise<string>;
  /** A stored value opened: its text, and whether it should be sealed again (another key, or plain). */
  open(
    name: string,
    stored: string,
  ): Promise<{ text: string; stale: boolean } | undefined>;
}

interface Kek {
  kid: string;
  key: CryptoKey;
}

const parsed = new Map<string, Promise<Kek[]>>();

function keks(raw: string): Promise<Kek[]> {
  let p = parsed.get(raw);
  if (p === undefined) {
    p = (async () => {
      let list: unknown;
      try {
        list = raw !== "" ? JSON.parse(raw) : [];
      } catch {
        list = [];
      }
      const out: Kek[] = [];
      const entries: unknown[] = Array.isArray(list) ? list : [];
      for (const e of entries) {
        if (
          e === null ||
          typeof e !== "object" ||
          !("kid" in e) ||
          typeof e.kid !== "string" ||
          !("key" in e) ||
          typeof e.key !== "string"
        )
          continue;
        const kid = e.kid;
        if (!/^[A-Za-z0-9_-]+$/.test(kid) || out.some((k) => k.kid === kid))
          continue;
        const bytes = unb64url(
          e.key.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
        );
        if (bytes === undefined || bytes.length < 32) continue;
        const key = await crypto.subtle.importKey("raw", bytes, "HKDF", false, [
          "deriveKey",
        ]);
        out.push({ kid, key });
      }
      return out;
    })();
    parsed.set(raw, p);
  }
  return p;
}

/** Derived keys by kid and repository; dropped whole past a bound (an isolate serves many). */
const derived = new Map<string, Promise<CryptoKey>>();
const MAX_DERIVED = 512;

function repoKey(kek: Kek, repo: string): Promise<CryptoKey> {
  const id = `${kek.kid}\n${repo}`;
  let p = derived.get(id);
  if (p === undefined) {
    if (derived.size >= MAX_DERIVED) derived.clear();
    p = crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new TextEncoder().encode(repo),
        info: INFO,
      },
      kek.key,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    derived.set(id, p);
  }
  return p;
}

const aad = (repo: string, name: string) =>
  new TextEncoder().encode(`${repo}\n${name}`);

/**
 * The keys for the repository whose storage key is `repo` (`r<id>`); undefined when the instance
 * has none (CI_SECRETS_KEYS unset), so nothing can be sealed and only plain values open.
 */
export async function atRest(
  env: Pick<Env, "CI_SECRETS_KEYS">,
  repo: string,
): Promise<AtRest | undefined> {
  const all = await keks(env.CI_SECRETS_KEYS ?? "");
  const first = all[0];
  if (first === undefined) return undefined;
  return {
    async seal(name, text) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad(repo, name) },
        await repoKey(first, repo),
        new TextEncoder().encode(text),
      );
      const both = new Uint8Array(IV_BYTES + ct.byteLength);
      both.set(iv);
      both.set(new Uint8Array(ct), IV_BYTES);
      return `${PREFIX}${first.kid}.${b64url(both)}`;
    },
    async open(name, stored) {
      return openWith(all, repo, name, stored);
    },
  };
}

/** Open `stored` with `all` (any may be absent): plain text opens as is, stale. */
async function openWith(
  all: readonly Kek[],
  repo: string,
  name: string,
  stored: string,
): Promise<{ text: string; stale: boolean } | undefined> {
  if (!stored.startsWith(PREFIX)) return { text: stored, stale: true };
  const [kid, body] = stored.slice(PREFIX.length).split(".");
  const kek = all.find((k) => k.kid === kid);
  const both = body !== undefined ? unb64url(body) : undefined;
  if (kek === undefined || both === undefined || both.length <= IV_BYTES)
    return undefined;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: both.subarray(0, IV_BYTES),
        additionalData: aad(repo, name),
      },
      await repoKey(kek, repo),
      both.subarray(IV_BYTES),
    );
    return {
      text: new TextDecoder().decode(pt),
      stale: kek !== all[0],
    };
  } catch {
    return undefined;
  }
}

/** For a store with no keys: plain values open (stale), sealed ones don't. */
export async function openPlainOnly(
  stored: string,
): Promise<{ text: string; stale: boolean } | undefined> {
  return openWith([], "", "", stored);
}
