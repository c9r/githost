// The saved keys an agent's container uses (program projects/keys/notebooks/door.md): which it holds as
// the container starts, the stand-in for each, the hosts whose HTTPS calls go through the key door
// (key-egress.ts), and each use's question, all asked of api's /api/runner/keys as the engine, for the
// agent, on a claim made here for a minute. Never a key's value: that comes only in a box, per use.
//
//   GET  /api/runner/keys        as the container starts: {keys: [{key, name, shape, hosts}], more}
//   POST /api/runner/keys/use    {uses: [{key, host, method, path, headers}]}: {answers: [verdict]}
//
// Quiet by construction: without KEYS_PRIVATE_KEYS, or with no key held, a container starts exactly as it
// did before keys, with no intercept, no certificate to trust and no variable added. A list that can't be
// had starts it without keys too, since a program then fails as it would with no key, and nothing leaks.
//
// Subrequests: one at a start; one for each key a request uses (key-egress.ts), at most MAX_KEYS.
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { refusedName } from "@githost/lib/key-names";
import * as KeyPlace from "@githost/lib/key-place";
import type { Fetcher } from "@cloudflare/workers-types";
import * as AgentGithost from "./agent-githost.ts";
import type * as KeyEgress from "./key-egress.ts";
import type * as KeySwap from "./key-swap.ts";
import * as SecretUse from "./secret-use.ts";
import * as StandIn from "./stand-in.ts";

/** Most keys a start takes up: keys-store's MAX_HELD. Past it, the answer says `more`. */
const MAX_HELD = 32;
/** Most hosts a container's calls to are intercepted: each is one more intercept at its start. */
const MAX_HOSTS = 32;
/** What the stand-ins' secret is derived for, so KEYS_PRIVATE_KEYS's bytes never do two jobs. */
const STAND_IN_INFO = "githost stand-in v1";

/** Where the certificate Cloudflare makes for an intercept is, in a container (trust-intercept.sh). */
const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** The system's list, once trust-intercept.sh has added that certificate to it. */
const SYSTEM_CAS = "/etc/ssl/certs/ca-certificates.crt";

/**
 * How programs with a list of their own are told to use the system's: Node adds one file to its own;
 * OpenSSL, curl, git, Python's requests, pip and Deno read the system's. Set only where there's an
 * intercept: elsewhere Node would warn, at every start, of a file that isn't there.
 */
const TRUST_ENV: Readonly<Record<string, string>> = {
  NODE_EXTRA_CA_CERTS: INTERCEPT_CA,
  SSL_CERT_FILE: SYSTEM_CAS,
  CURL_CA_BUNDLE: SYSTEM_CAS,
  GIT_SSL_CAINFO: SYSTEM_CAS,
  REQUESTS_CA_BUNDLE: SYSTEM_CAS,
  PIP_CERT: SYSTEM_CAS,
  DENO_TLS_CA_STORE: "system,mozilla",
};

/** A variable a program may read a key from: letters, digits and `_`, not starting with a digit. */
const SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Whether a key may be set under `name` in a container. Whoever gives an agent a key chooses its name, and
 * needn't be its owner, so a name that means something to the container, a shell or a program's loader is
 * refused: by keys-store's one list (lib's key-names.ts), which refused it already as the key was saved, and
 * again here in case a row was written otherwise (rev-authority, 2026-12-15).
 */
const isKeyName = (name: string): boolean =>
  SHAPE.test(name) && refusedName(name) === null;

/** A host name a certificate can be made for: no port, no wildcard, at least one dot. */
const HOST =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A key the agent may use, as api lists it: never its value. */
interface HeldKey {
  readonly key: string;
  readonly name: string;
  readonly shape: StandIn.Shape;
  readonly hosts: readonly string[];
}

/** What a start adds to a container for its keys. Empty when it holds none. */
interface AgentKeys {
  /** The stand-ins by the names programs look for, and the variables that make them trust the intercept. */
  readonly env: Readonly<Record<string, string>>;
  /** Each host to intercept, with the stand-ins that go there. */
  readonly hosts: ReadonlyMap<string, readonly KeySwap.StandIn[]>;
}

const NONE: AgentKeys = { env: {}, hosts: new Map() };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

/**
 * Whose container uses the keys: an agent's (container-domain.ts), or one CI job's (job-domain.ts), whose
 * keys repo's ci pump chose and wrote in the keys object as it started the job.
 */
type KeyCaller =
  | { readonly kind: "agent"; readonly of: AgentGithost.Of }
  | { readonly kind: "job"; readonly repoId: number; readonly jobId: number }
  /** A repository's mirror: githost's own push from its engine container (crates/engine push.rs). */
  | { readonly kind: "mirror"; readonly repoId: number };

/** The caller a stand-in is made for, whole: another's is worth nothing. */
const callerOf = (caller: KeyCaller): string =>
  caller.kind === "agent"
    ? "agent/" + String(caller.of.agentId)
    : caller.kind === "mirror"
      ? "mirror/" + String(caller.repoId)
      : "job/" + String(caller.repoId) + "/" + String(caller.jobId);

/** For the record and the logs. */
const whoOf = (caller: KeyCaller): string =>
  caller.kind === "agent"
    ? "agent " + String(caller.of.agentId)
    : caller.kind === "mirror"
      ? "the mirror of repository " + String(caller.repoId)
      : "job " + String(caller.repoId) + "/" + String(caller.jobId);

/**
 * The headers of a call about the caller's keys: the engine's claim, for a minute. For an agent, for the
 * agent; for a job, anonymous, with the job named in the body, which the keys object checks against the row
 * the pump wrote for it.
 */
async function keyClaim(
  githost: AgentGithost.Githost,
  caller: KeyCaller,
): Promise<Readonly<Record<string, string>>> {
  const key = await importSigningKey(githost.serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  const now = Date.now();
  const claim = await signClaims(
    key,
    {
      sub:
        caller.kind === "agent"
          ? { kind: "service", purpose: "key", for: caller.of.agentId }
          : caller.kind === "mirror"
            ? { kind: "service", purpose: "mirror-key", anonymous: true }
            : { kind: "service", purpose: "job-key", anonymous: true },
      aud: ["api", "repo"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
  return { authorization: "Bearer " + claim };
}

async function askApi(
  githost: AgentGithost.Githost,
  caller: KeyCaller,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await githost.send(
    new Request(new URL(path, githost.origin), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(await keyClaim(githost, caller)),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
    }),
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(path + ": " + String(response.status));
  }
  return await response.json();
}

/** One listed key, or undefined for one this engine can't make a stand-in for or put anywhere. */
function heldOf(item: unknown): HeldKey | undefined {
  if (!isRecord(item)) return undefined;
  const { key, name, shape, hosts } = item;
  if (
    typeof key !== "string" ||
    typeof name !== "string" ||
    !isRecord(shape) ||
    typeof shape.prefix !== "string" ||
    typeof shape.length !== "number" ||
    (shape.alphabet !== "base64url" &&
      shape.alphabet !== "base62" &&
      shape.alphabet !== "hex") ||
    !isStrings(hosts)
  )
    return undefined;
  const made: StandIn.Shape = {
    prefix: shape.prefix,
    length: shape.length,
    alphabet: shape.alphabet,
  };
  return StandIn.isShape(made) ? { key, name, shape: made, hosts } : undefined;
}

/** The keys the agent may use now, across its repositories: api's list, read with care. */
async function heldKeys(
  githost: AgentGithost.Githost,
  of: AgentGithost.Of,
): Promise<readonly HeldKey[]> {
  const answer = await askApi(
    githost,
    { kind: "agent", of },
    "/api/runner/keys",
  );
  const keys: unknown = isRecord(answer) ? answer.keys : undefined;
  if (!Array.isArray(keys)) throw new Error("/api/runner/keys: no list");
  return listedKeys(keys);
}

/** The keys in a list (api's for an agent, repo's in a job), each read with care; past MAX_HELD, none. */
function listedKeys(items: readonly unknown[]): HeldKey[] {
  const held: HeldKey[] = [];
  for (const item of items.slice(0, MAX_HELD)) {
    const one = heldOf(item);
    if (one === undefined)
      console.error("agent-keys: a key listed that can't be used, left out");
    else held.push(one);
  }
  return held;
}

/**
 * The secret stand-ins are made under: HKDF of KEYS_PRIVATE_KEYS's first entry, for stand-ins only. The
 * same for as long as that ring's first key is, so an agent finds the same stand-ins after a restart;
 * after a rotation they change, and the old ones are worth nothing.
 */
async function standInSecret(opens: string): Promise<StandIn.Key> {
  const ring: unknown = JSON.parse(opens);
  const first: unknown = Array.isArray(ring) ? ring[0] : undefined;
  const jwk: unknown = isRecord(first) ? first.privateJwk : undefined;
  const d: unknown = isRecord(jwk) ? jwk.d : undefined;
  if (typeof d !== "string" || d === "")
    throw new Error("KEYS_PRIVATE_KEYS: no first private key");
  const ikm = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(d),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(STAND_IN_INFO),
    },
    ikm,
    256,
  );
  const hex = [...new Uint8Array(bits)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return await StandIn.standInKey(hex);
}

/**
 * What a start adds for `held`: a stand-in under each key's name, and each of its hosts intercepted,
 * except `taken` hosts, which something else answers already (githost's own, Claude's). A name already
 * given, or one the container needs for itself, is skipped with the key, so a key is never half there.
 */
async function keysFor(
  opens: string,
  caller: KeyCaller,
  held: readonly HeldKey[],
  taken: ReadonlySet<string>,
): Promise<AgentKeys> {
  const secret = await standInSecret(opens);
  const env: Record<string, string> = {};
  const hosts = new Map<string, KeySwap.StandIn[]>();
  for (const key of held) {
    const name = key.name;
    // One rule with the keys object's, which refuses such a name as the key is saved.
    if (!isKeyName(name) || Object.hasOwn(env, name)) {
      console.error(
        "agent-keys: a key's name can't be a variable here, left out",
      );
      continue;
    }
    const goes = [...new Set(key.hosts.map((h) => h.toLowerCase()))].filter(
      (h) => HOST.test(h) && !taken.has(h),
    );
    if (goes.length === 0) {
      console.error(
        "agent-keys: a key with no host it can go to here, left out",
      );
      continue;
    }
    if (hosts.size + goes.filter((h) => !hosts.has(h)).length > MAX_HOSTS) {
      console.error(
        "agent-keys: more hosts than a container intercepts, left out",
      );
      continue;
    }
    const standIn = await StandIn.standInOf(
      secret,
      callerOf(caller),
      key.key,
      key.shape,
    );
    env[name] = standIn;
    for (const host of goes)
      hosts.set(host, [...(hosts.get(host) ?? []), { key: key.key, standIn }]);
  }
  if (hosts.size === 0) return NONE;
  return { env: { ...env, ...TRUST_ENV }, hosts };
}

/**
 * The start's keys for the agent, or none: without KEYS_PRIVATE_KEYS, holding none, or when the list
 * can't be had (logged; the agent's programs then fail as they would with no key).
 */
async function agentKeys(
  githost: AgentGithost.Githost,
  of: AgentGithost.Of,
  opens: string | undefined,
  taken: ReadonlySet<string>,
): Promise<AgentKeys> {
  if (opens === undefined || opens.trim() === "") return NONE;
  try {
    const held = await heldKeys(githost, of);
    return held.length === 0
      ? NONE
      : await keysFor(opens, { kind: "agent", of }, held, taken);
  } catch (error) {
    console.error(
      "agent-keys: started without keys",
      whoOf({ kind: "agent", of }),
      error,
    );
    return NONE;
  }
}

/** One verdict, read with care: anything else is no answer, and the key isn't sent. */
function verdictOf(v: unknown): KeyEgress.Answer {
  if (!isRecord(v)) throw new Error("/api/runner/keys/use: no verdict");
  if (v.may === false && typeof v.message === "string")
    return { may: false, message: v.message };
  const where = v.where;
  if (v.may !== true || typeof v.box !== "string" || !isRecord(where))
    throw new Error("/api/runner/keys/use: a verdict of no known form");
  const { hosts, headers } = where;
  const read: KeyPlace.Header[] = [];
  for (const h of Array.isArray(headers) ? headers : [undefined]) {
    const header: unknown = isRecord(h) ? h.header : undefined;
    const how: unknown = isRecord(h) ? h.how : undefined;
    if (typeof header !== "string" || !KeyPlace.isForm(how))
      throw new Error("/api/runner/keys/use: a verdict of no known form");
    read.push({ header, how });
  }
  if (!isStrings(hosts))
    throw new Error("/api/runner/keys/use: a verdict of no known form");
  // A restored key's: the id its box was sealed under, which must read as a key's id.
  const sealedAs = v.sealedAs;
  if (
    sealedAs !== undefined &&
    (typeof sealedAs !== "string" ||
      KeyPlace.parseKeyId(sealedAs) === undefined)
  )
    throw new Error("/api/runner/keys/use: a verdict of no known form");
  return {
    may: true,
    box: v.box,
    where: { hosts, headers: read },
    ...(sealedAs === undefined ? {} : { sealedAs }),
  };
}

/**
 * May the caller use this key for this call now: one use, asked by itself. A job is named in the body. A held-back
 * codespace secret's stand-in (`<scope>:<NAME>`) is an agent's only, asked by secret-use.ts of
 * /api/runner/secrets/use on the container's own claim, with its answer cached for seconds.
 */
async function askUse(
  githost: AgentGithost.Githost,
  caller: KeyCaller,
  question: KeyEgress.Question,
): Promise<KeyEgress.Answer> {
  if (SecretUse.isSecretId(question.key)) {
    if (caller.kind !== "agent")
      return {
        may: false,
        message: "a held-back secret is an agent's machine's only",
      };
    const { of } = caller;
    return await SecretUse.askSecretUse(of, question, async (secret) => {
      const response = await AgentGithost.callAs(
        githost,
        of,
        "POST",
        "/api/runner/secrets/use",
        { secret },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error("/api/runner/secrets/use: " + String(response.status));
      }
      return await response.json();
    });
  }
  const answer = await askApi(
    githost,
    caller,
    "/api/runner/keys/use",
    caller.kind === "agent"
      ? { uses: [question] }
      : caller.kind === "mirror"
        ? // The mirror's repository: its keys object answers only for that repository's own key given to the
          // mirror, and refuses a use that names another.
          { mirror: caller.repoId, uses: [question] }
        : {
            // Its id in its repository: the keys object asked is that repository's alone (the key's id says).
            job: caller.jobId,
            uses: [question],
          },
  );
  const answers: unknown = isRecord(answer) ? answer.answers : undefined;
  if (!Array.isArray(answers) || answers.length !== 1)
    throw new Error("/api/runner/keys/use: not one answer");
  return verdictOf(answers[0]);
}

/**
 * What a KeyDoor (index.ts) is given for one host: whose container calls it, and the stand-ins that go there.
 * A running container's intercept keeps these across a deploy, so a field added here must be optional, with
 * its absence meaning what the door did before it (KeyDoor.fetch says why).
 */
interface KeyDoorProps {
  readonly caller: KeyCaller;
  readonly host: string;
  readonly standIns: readonly KeySwap.StandIn[];
  /**
   * The container speaks plain HTTP to `host` and the door sends it on as HTTPS (the mirror's push:
   * the engine has no TLS client, and the hop to the door never leaves the machine).
   */
  readonly upgrade?: true;
}

/** The KeyDoor entrypoint, from `exports` (a Durable Object's ctx.exports), with these props. */
function keyDoor(exports: unknown, props: KeyDoorProps): Fetcher {
  const door: unknown = Reflect.get(Object(exports), "KeyDoor");
  const fetcher: unknown =
    typeof door === "function"
      ? Reflect.apply(door, undefined, [{ props }])
      : door;
  if (
    (typeof fetcher !== "object" && typeof fetcher !== "function") ||
    fetcher === null ||
    typeof Reflect.get(fetcher, "fetch") !== "function"
  )
    throw new Error("no KeyDoor in ctx.exports");
  return fetcher as Fetcher;
}

/**
 * Hosts a key never takes: githost's own (`origins`), which its programs call with their own credential,
 * and Claude's, which ContainerEgress answers. An intercept there would be a second door.
 */
function answeredElsewhere(origins: readonly string[]): ReadonlySet<string> {
  const hosts = new Set<string>(["api.anthropic.com"]);
  for (const origin of origins)
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // not set here: nothing to keep out
    }
  return hosts;
}

/** githost's own hosts, which programs call with their own credential: never a held-back secret's. */
function githostHosts(origins: readonly string[]): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const origin of origins)
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // not set here: nothing to keep out
    }
  return hosts;
}

/** Two starts' keys as one: each host's stand-ins together, so a host has one door; past MAX_HOSTS, the rest left out. */
function together(a: AgentKeys, b: AgentKeys): AgentKeys {
  if (b.hosts.size === 0) return a;
  if (a.hosts.size === 0) return b;
  const hosts = new Map<string, KeySwap.StandIn[]>();
  for (const [host, standIns] of [...a.hosts, ...b.hosts]) {
    if (!hosts.has(host) && hosts.size >= MAX_HOSTS) {
      console.error(
        "agent-keys: more hosts than a container intercepts, left out",
      );
      continue;
    }
    hosts.set(host, [...(hosts.get(host) ?? []), ...standIns]);
  }
  return { env: { ...a.env, ...b.env }, hosts };
}

export type { AgentKeys, HeldKey, KeyCaller, KeyDoorProps };
export {
  INTERCEPT_CA,
  answeredElsewhere,
  githostHosts,
  together,
  keyDoor,
  MAX_HOSTS,
  TRUST_ENV,
  agentKeys,
  askUse,
  callerOf,
  isKeyName,
  keysFor,
  listedKeys,
  standInSecret,
  whoOf,
};
