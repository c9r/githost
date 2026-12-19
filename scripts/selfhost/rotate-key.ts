// A signing key's rotation, one step per deploy (program projects/platform/notebooks/design/secrets.md,
// "Rotation, by kind"): publish, switch, retire. `pnpm selfhost --rotate-key <ring>` takes the next
// step for auth's principal ring (`principal`) or an issuer's service ring (`repo`, `api`…), keeping
// where it stands in the instance's kept key set, so each run picks up where the last left off.
//
// - publish: a new key goes second in the issuer's private ring, so it doesn't sign yet, and its
//   public half goes to every Worker.
// - switch: the new key first in the private ring, so it signs; the old one stays second until it's
//   retired, since anything derived from its private half (an HMAC, not a signature) still checks. Not before PUBLISH_WAIT_MS after the
//   publish: a deploy reaches Durable Objects only once they go idle, minutes after Cloudflare says
//   100%, and a Worker that doesn't list the new key yet can't open what it signs (reliability.md,
//   "What a deploy does").
// - retire: the old key goes, private and public. Not before the issuer's longest seal lifetime plus
//   PUBLISH_WAIT_MS after the switch, so every seal the old key signed has expired everywhere.
//
// A key that leaked is another matter: it's removed at once, and what it signed refused.
//
// Every ring but the engine's is opened and signed only in Workers and Durable Objects, so the waits
// above cover it: a container only carries seals, whose lifetimes longestLifetime counts. The engine's
// ring also has what a pack Container derives at its start (its inbound secret and the image proxy's
// key) and egress tokens, HMACs that live 6 hours (EGRESS_TOKEN_MS). EngineDomain keeps the kid each
// Container started on and sends it that key's secret while it runs (the old key stays second until
// retire), and restarts one whose key was retired; retire waits out the egress tokens.
import { generateKeyPairSync } from "node:crypto";
import {
  ISSUER_NAMES,
  type IssuerName,
  longestLifetime,
} from "../../packages/lib/src/claims.ts";
import {
  readSealKid,
  sealKid,
  type KeySet,
  type PrivateJwk,
  type PublicJwk,
} from "../../config/keys.ts";

/** How long a step waits for every Worker and Durable Object to run the last one: 15 min, 3× what was measured. */
export const PUBLISH_WAIT_MS = 15 * 60_000;

/** A ring a rotation can step: auth's principal ring, or an issuer's service ring. */
export type RotatingRing = "principal" | IssuerName;

/** Where a rotation stands between deploys: kept in the key set. */
export interface Rotation {
  readonly step: "published" | "switched";
  /** When the step's deploy was confirmed: every Worker wholly on it (confirmRotations). */
  readonly at: number;
  /**
   * The step is in the key set but no deploy has been confirmed to carry it yet: a run that failed
   * after keeping it, or one still deploying. Its wait starts once a run's end check passes.
   */
  readonly pending: boolean;
  readonly old: string;
  readonly next: string;
}

/** A key set and where each ring's rotation stands (absent: none under way). */
export type RotatingKeySet = KeySet & {
  readonly rotations?: Readonly<Partial<Record<RotatingRing, Rotation>>>;
};

/** Past its seals, how long a ring's old key may still be needed: the engine's egress tokens (6 h). */
const EXTRA_RETIRE_MS: Partial<Record<RotatingRing, number>> = {
  engine: 6 * 3600_000,
};

/** How long after the switch the old key may be retired. */
export function retireWait(ring: RotatingRing): number {
  const iss: IssuerName = ring === "principal" ? "auth" : ring;
  const kind = ring === "principal" ? "principal" : "service";
  return (
    Math.max(longestLifetime(iss, kind), EXTRA_RETIRE_MS[ring] ?? 0) +
    PUBLISH_WAIT_MS
  );
}

export function isRotatingRing(name: string): name is RotatingRing {
  return name === "principal" || ISSUER_NAMES.some((n) => n === name);
}

interface PrivateEntry {
  readonly kid: string;
  readonly privateJwk: PrivateJwk;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function publicJwkOf(v: unknown, what: string): PublicJwk {
  if (
    !isRecord(v) ||
    v.kty !== "OKP" ||
    v.crv !== "Ed25519" ||
    typeof v.x !== "string"
  )
    throw new Error(`${what} isn't an Ed25519 public JWK`);
  return { kty: "OKP", crv: "Ed25519", x: v.x };
}

/** A private ring's JSON: `[{kid, privateJwk}]`. */
function privateRingOf(json: string, what: string): PrivateEntry[] {
  const v: unknown = JSON.parse(json);
  if (!Array.isArray(v)) throw new Error(`${what} isn't a ring`);
  return v.map((e: unknown) => {
    if (!isRecord(e) || typeof e.kid !== "string" || !isRecord(e.privateJwk))
      throw new Error(`${what} holds an entry that isn't {kid, privateJwk}`);
    const jwk = e.privateJwk;
    if (typeof jwk.d !== "string")
      throw new Error(`${what}'s ${e.kid} has no private half`);
    return {
      kid: e.kid,
      privateJwk: { ...publicJwkOf(jwk, `${what}'s ${e.kid}`), d: jwk.d },
    };
  });
}

/** A public map's JSON: `{kid: publicJwk}`. */
function publicMapOf(v: unknown, what: string): Record<string, PublicJwk> {
  if (!isRecord(v)) throw new Error(`${what} isn't {kid: publicJwk}`);
  const map: Record<string, PublicJwk> = {};
  for (const [kid, jwk] of Object.entries(v))
    map[kid] = publicJwkOf(jwk, `${what}'s ${kid}`);
  return map;
}

/** SERVICE_PUBLIC_KEYS' JSON: `{issuer: {kid: publicJwk}}`. */
function servicePublicOf(
  json: string,
): Record<string, Record<string, PublicJwk>> {
  const v: unknown = JSON.parse(json);
  if (!isRecord(v)) throw new Error("SERVICE_PUBLIC_KEYS isn't an object");
  const all: Record<string, Record<string, PublicJwk>> = {};
  for (const [iss, map] of Object.entries(v))
    all[iss] = publicMapOf(map, `SERVICE_PUBLIC_KEYS.${iss}`);
  return all;
}

/** The ring's private entries and public map, read from the key set. */
function ringOf(
  keys: KeySet,
  ring: RotatingRing,
): { priv: PrivateEntry[]; pub: Record<string, PublicJwk> } {
  if (ring === "principal")
    return {
      priv: privateRingOf(keys.principal, "PRINCIPAL_KEYS"),
      pub: publicMapOf(
        JSON.parse(keys.principalPublic),
        "PRINCIPAL_PUBLIC_KEYS",
      ),
    };
  const json = keys.service[ring];
  if (json === undefined) throw new Error(`no SERVICE_KEYS for ${ring}`);
  return {
    priv: privateRingOf(json, `${ring}'s SERVICE_KEYS`),
    pub: servicePublicOf(keys.servicePublic)[ring] ?? {},
  };
}

/** The key set with `ring`'s private entries and public map replaced. */
function withRing(
  keys: RotatingKeySet,
  ring: RotatingRing,
  priv: readonly PrivateEntry[],
  pub: Readonly<Record<string, PublicJwk>>,
): RotatingKeySet {
  if (ring === "principal")
    return {
      ...keys,
      principal: JSON.stringify(priv),
      principalPublic: JSON.stringify(pub),
    };
  const all = servicePublicOf(keys.servicePublic);
  return {
    ...keys,
    service: { ...keys.service, [ring]: JSON.stringify(priv) },
    servicePublic: JSON.stringify({ ...all, [ring]: pub }),
  };
}

/**
 * The kid after every one the ring has used: k1 → k2, or k1_<instance>_<hex> → k2_<instance>_<new hex>,
 * a new generation's own (config/keys.ts sealKid).
 */
export function nextKid(kids: readonly string[]): string {
  let n = 0;
  let instance: string | undefined;
  for (const kid of kids) {
    const read = readSealKid(kid);
    if (read === undefined) continue;
    if (read.n >= n) {
      n = read.n;
      instance = read.instance ?? instance;
    }
  }
  return sealKid(n + 1, instance);
}

function newEntry(kid: string): { entry: PrivateEntry; pub: PublicJwk } {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  });
  if (jwk.d === undefined || jwk.x === undefined)
    throw new Error("Ed25519: no key exported");
  const pub: PublicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  return { entry: { kid, privateJwk: { ...pub, d: jwk.d } }, pub };
}

/** When a step may be taken, as a sentence for a refusal. */
function notBefore(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000);
  return `not before ${new Date(at).toISOString()} (${String(minutes)} min from now)`;
}

/**
 * `ring`'s rotation taken one step at `now`: the key set to deploy, what was done and what comes
 * next. Throws when the step must wait (saying until when) or the ring isn't one key at rest.
 */
export function rotateKey(
  keys: RotatingKeySet,
  ring: RotatingRing,
  now: number,
): { keys: RotatingKeySet; did: string; next: string } {
  const { priv, pub } = ringOf(keys, ring);
  const rotation = keys.rotations?.[ring];
  if (rotation?.pending === true)
    throw new Error(
      `${ring}: its last step (${rotation.step} ${rotation.next}) isn't confirmed deployed yet; run again without --rotate-key to finish that deploy, and its wait starts then`,
    );
  const rotations = (r: Rotation | undefined) => {
    const all: Partial<Record<RotatingRing, Rotation>> = {
      ...keys.rotations,
    };
    if (r === undefined) delete all[ring];
    else all[ring] = r;
    return all;
  };
  if (rotation === undefined) {
    const [signing] = priv;
    if (signing === undefined || priv.length !== 1)
      throw new Error(
        `${ring}: its private ring holds ${String(priv.length)} keys, not one: finish or untangle that first`,
      );
    const kid = nextKid([...priv.map((e) => e.kid), ...Object.keys(pub)]);
    const made = newEntry(kid);
    const at = now + PUBLISH_WAIT_MS;
    return {
      keys: {
        ...withRing(keys, ring, [signing, made.entry], {
          ...pub,
          [kid]: made.pub,
        }),
        rotations: rotations({
          step: "published",
          at: now,
          pending: true,
          old: signing.kid,
          next: kid,
        }),
      },
      did: `${ring}: published ${kid} to every Worker; ${signing.kid} still signs`,
      next: `switch to ${kid} with --rotate-key ${ring}, ${notBefore(at, now)}`,
    };
  }
  const entry = priv.find((e) => e.kid === rotation.next);
  if (entry === undefined || pub[rotation.next] === undefined)
    throw new Error(
      `${ring}: the kept rotation names ${rotation.next}, which its ring doesn't hold`,
    );
  if (rotation.step === "published") {
    const at = rotation.at + PUBLISH_WAIT_MS;
    if (now < at)
      throw new Error(
        `${ring}: ${rotation.next} was published at ${new Date(rotation.at).toISOString()}; switch ${notBefore(at, now)}`,
      );
    const retireAt = now + retireWait(ring);
    return {
      keys: {
        ...withRing(
          keys,
          ring,
          [entry, ...priv.filter((e) => e.kid !== rotation.next)],
          pub,
        ),
        rotations: rotations({
          ...rotation,
          step: "switched",
          at: now,
          pending: true,
        }),
      },
      did: `${ring}: ${rotation.next} signs; ${rotation.old} stays second until it's retired`,
      next: `retire ${rotation.old} with --rotate-key ${ring}, ${notBefore(retireAt, now)}`,
    };
  }
  const at = rotation.at + retireWait(ring);
  if (now < at)
    throw new Error(
      `${ring}: ${rotation.next} signs since ${new Date(rotation.at).toISOString()}; seals ${rotation.old} made may still be presented, so retire it ${notBefore(at, now)}`,
    );
  const { [rotation.old]: _retired, ...kept } = pub;
  return {
    keys: {
      ...withRing(keys, ring, [entry], kept),
      rotations: rotations(undefined),
    },
    did: `${ring}: retired ${rotation.old}; ${rotation.next} alone`,
    next: "nothing: the rotation is done",
  };
}

/**
 * Every pending step confirmed at `now`: a run's end check found every Worker wholly on the deploy
 * that carries it, so its wait starts here. Returns the rings confirmed.
 */
export function confirmRotations(
  keys: RotatingKeySet,
  now: number,
): { keys: RotatingKeySet; confirmed: RotatingRing[] } {
  const all: Partial<Record<RotatingRing, Rotation>> = { ...keys.rotations };
  const confirmed: RotatingRing[] = [];
  for (const [ring, r] of Object.entries(all))
    if (isRotatingRing(ring) && r.pending === true) {
      all[ring] = { ...r, at: now, pending: false };
      confirmed.push(ring);
    }
  return { keys: { ...keys, rotations: all }, confirmed };
}
