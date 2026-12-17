// The key material each Worker's secrets hold, made fresh (program design/secrets.md, "Formats"):
// what serve:system makes for its state directory, and what `pnpm selfhost` can make once per instance.
// Node's own crypto, synchronous, so a caller needs no await to fill a map.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ISSUER_NAMES, type IssuerName } from "../packages/lib/src/claims.ts";
import { vapidKeysSync } from "../scripts/vapid-keys.ts";
import type { Role } from "./workers.ts";

/**
 * The Workers that sign service claims, each holding its own SERVICE_KEYS: lib's list, which the
 * verifier checks `iss` against, so the keys made and the keys verified are one list.
 */
export const ISSUERS: readonly IssuerName[] = ISSUER_NAMES;

export interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

export interface PrivateJwk extends PublicJwk {
  readonly d: string;
}

/** An Ed25519 ring of one key, `k1`: the private ring and its public half. */
export interface Ed25519Ring {
  readonly ring: readonly {
    readonly kid: string;
    readonly privateJwk: PrivateJwk;
  }[];
  readonly public: Readonly<Record<string, PublicJwk>>;
}

export function ed25519Ring(kid = "k1"): Ed25519Ring {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (jwk.d === undefined || jwk.x === undefined)
    throw new Error("Ed25519: no key exported");
  const pub: PublicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  return {
    ring: [{ kid, privateJwk: { ...pub, d: jwk.d } }],
    public: { [kid]: pub },
  };
}

/** An X25519 ring of one key, `k1`, for sealed boxes (packages/lib/src/sealed-box.ts). */
export interface X25519Ring {
  readonly ring: readonly {
    readonly kid: string;
    readonly privateJwk: X25519PublicJwk & { readonly d: string };
  }[];
  readonly public: Readonly<Record<string, X25519PublicJwk>>;
}

interface X25519PublicJwk {
  readonly kty: "OKP";
  readonly crv: "X25519";
  readonly x: string;
}

export function x25519Ring(kid = "k1"): X25519Ring {
  const { privateKey } = generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (jwk.d === undefined || jwk.x === undefined)
    throw new Error("X25519: no key exported");
  const pub: X25519PublicJwk = { kty: "OKP", crv: "X25519", x: jwk.x };
  return {
    ring: [{ kid, privateJwk: { ...pub, d: jwk.d } }],
    public: { [kid]: pub },
  };
}

/** A symmetric ring of one key, `k1`: 32 random bytes, standard base64 (HMAC and AEAD rings alike). */
export function symmetricRing(kid = "k1"): string {
  return JSON.stringify([{ kid, key: randomBytes(32).toString("base64") }]);
}

/** Every Worker's key material for one run or instance, by secret name and public var. */
export interface KeySet {
  /** Per issuer, its SERVICE_KEYS ring as the secret's JSON. */
  readonly service: Readonly<Partial<Record<Role, string>>>;
  /** SERVICE_PUBLIC_KEYS: `{issuer: {kid: publicJwk}}`, every Worker's var. */
  readonly servicePublic: string;
  /** auth's PRINCIPAL_KEYS. */
  readonly principal: string;
  /** PRINCIPAL_PUBLIC_KEYS: `{kid: publicJwk}`. */
  readonly principalPublic: string;
  /** The other secrets, by name: one value each, shared by every Worker that declares it. */
  readonly shared: Readonly<Record<string, string>>;
}

/**
 * A seal key's id. Without an instance, `k<n>` (local runs and tests). For an instance, `k<n>_<instance>_<8
 * hex>`: unique to the generation that made it, so a seal signed by another instance's keys, or by a
 * stray plan's, is refused as "The seal's key isn't one this Worker lists", which says what happened,
 * rather than "The seal's signature doesn't verify", which reads as a forgery (githost.ai, 2026-12-17
 * 11:08). Within CLAIMS_KID: `[A-Za-z0-9._-]`, at most 64 characters.
 */
export function sealKid(n: number, instance?: string): string {
  if (instance === undefined) return `k${String(n)}`;
  const name = instance.replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 40);
  return `k${String(n)}_${name}_${randomBytes(4).toString("hex")}`;
}

/** A seal kid's number and instance, or undefined for a kid of neither form. */
export function readSealKid(
  kid: string,
): { n: number; instance: string | undefined } | undefined {
  const m = /^k(\d+)(?:_([A-Za-z0-9.-]+)_[0-9a-f]{8})?$/.exec(kid);
  if (m === null) return undefined;
  return { n: Number(m[1]), instance: m[2] };
}

/** The key set. `instance` names the instance a plan makes it for: its seal kids say so (sealKid). */
export function makeKeys(instance?: string): KeySet {
  const service: Partial<Record<Role, string>> = {};
  const servicePublic: Partial<Record<Role, Record<string, PublicJwk>>> = {};
  for (const r of ISSUERS) {
    const k = ed25519Ring(sealKid(1, instance));
    service[r] = JSON.stringify(k.ring);
    servicePublic[r] = k.public;
  }
  const principal = ed25519Ring(sealKid(1, instance));
  const vapid = vapidKeysSync();
  const claude = x25519Ring();
  const saved = x25519Ring();
  return {
    service,
    servicePublic: JSON.stringify(servicePublic),
    principal: JSON.stringify(principal.ring),
    principalPublic: JSON.stringify(principal.public),
    shared: {
      AUTH_SEAL_KEYS: symmetricRing(),
      IMAGE_PROXY_KEYS: symmetricRing(),
      // c1, c2…: the kids CI_SECRETS_KEYS stored envelopes name, which a migrating instance copies
      // in verbatim, so every instance's data ring counts one way (design/secrets.md, "Formats").
      DATA_KEYS: symmetricRing("c1"),
      // The CI runner's door: engine sends it, and its Container checks it (at least 32 characters).
      RUNNER_SECRET: randomBytes(32).toString("hex"),
      // What opens the Claude keys people give githost, the engine's alone; auth seals to the public
      // half (CLAUDE_PUBLIC_KEYS) and can't read what it keeps.
      CLAUDE_KEYS: JSON.stringify(claude.ring),
      CLAUDE_PUBLIC_KEYS: JSON.stringify(claude.public),
      // What opens the keys people save for their programs, the engine's alone; repo seals to the public
      // half and can't read what it keeps (apps/repo/src/keys).
      KEYS_PRIVATE_KEYS: JSON.stringify(saved.ring),
      KEYS_PUBLIC_KEYS: JSON.stringify(saved.public),
      VAPID_KEYS: JSON.stringify(vapid),
      VAPID_PUBLIC_KEY: vapid.publicKey,
    },
  };
}

/**
 * The keys kept in `file`, made there the first time (readable by its owner alone). Refuses a file
 * from before a key was added: what it's missing can't be told from what was lost.
 */
export function keysIn(file: string): KeySet {
  const fresh = makeKeys();
  if (!existsSync(file)) {
    writeFileSync(file, JSON.stringify(fresh), { mode: 0o600 });
    return fresh;
  }
  const kept = JSON.parse(readFileSync(file, "utf8")) as KeySet;
  const missing = [
    ...Object.keys(fresh.service).filter((k) => !(k in kept.service)),
    ...Object.keys(fresh.shared).filter((k) => !(k in kept.shared)),
  ];
  if (missing.length > 0)
    throw new Error(
      `${file} has no ${missing.join(", ")}: this state is from an older githost. Start with an empty state directory.`,
    );
  return kept;
}

/**
 * The value `role` gets for secret or var `name`, or undefined when this set has none (a provider's
 * client secret, Stripe's, ADMIN_CLAIM, ACCEPTANCE_TOKEN: the caller's to give).
 */
export function keyFor(
  keys: KeySet,
  role: Role,
  name: string,
): string | undefined {
  switch (name) {
    case "SERVICE_KEYS":
      return keys.service[role];
    case "SERVICE_PUBLIC_KEYS":
      return keys.servicePublic;
    case "PRINCIPAL_KEYS":
      return keys.principal;
    case "PRINCIPAL_PUBLIC_KEYS":
      return keys.principalPublic;
    default:
      return keys.shared[name];
  }
}
