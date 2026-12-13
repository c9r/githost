// A job's GITHUB_TOKEN (docs/using/ci.md): stateless, signed, checked with no call.
//
//   ghs_<b64url(JSON claims)>.<b64url(HMAC-SHA256(key[kid], "ghs_" + b64url(claims)))>
//
// Claims name the repository by key (r<id>, so a repository recreated under the same name
// refuses old tokens), the run, job and attempt (authorize asks the Repo DO, in the policy()
// call it makes anyway, whether that job is still running), the permissions (capped: never
// secrets, hooks or administration) and an expiry. Keys: the JOB_TOKEN_KEYS secret, a JSON list
// of {kid, key (base64)}; the first signs, all verify, so rotation is add, deploy, drop the old.
// Without keys no token is minted and none verifies.

import type { Env } from "../env";

/** What signing and verifying read of the environment: the keys. */
type KeysEnv = Pick<Env, "JOB_TOKEN_KEYS">;

/** What a job token may carry: write at most; never secrets, repository_hooks, administration. */
export const JOB_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "metadata",
] as const;
export type JobPerm = (typeof JOB_PERMISSIONS)[number];
export type JobPerms = Partial<Record<JobPerm, "read" | "write">>;

export interface JobClaims {
  v: 1;
  kid: string;
  /** The repository's key, r<id>. */
  r: string;
  /** owner/name, for messages only; authorization goes by `r`. */
  repo: string;
  run: number;
  job: number;
  att: number;
  perms: JobPerms;
  /** Expiry, ms since the epoch. */
  exp: number;
}

/** At most this long, whatever the job's timeout. */
export const MAX_JOB_TOKEN_MS = 24 * 3600_000;
export const JOB_TOKEN_PREFIX = "ghs_";
/** The Bot account a job token acts as: the ref log's agent, events' actor; its pushes start no workflows. */
export const JOB_ACTOR = "github-actions";
export const isJobToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(JOB_TOKEN_PREFIX);

const enc = new TextEncoder();
export const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export function unb64url(s: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    const bin = atob(
      s.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (s.length % 4)) % 4),
    );
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

interface Keys {
  first: { kid: string; key: CryptoKey } | undefined;
  byKid: Map<string, CryptoKey>;
}
const cache = new Map<string, Promise<Keys>>();

function keys(env: KeysEnv): Promise<Keys> {
  const raw = env.JOB_TOKEN_KEYS ?? "";
  let p = cache.get(raw);
  if (p === undefined) {
    p = (async () => {
      const out: Keys = { first: undefined, byKid: new Map() };
      let list: unknown;
      try {
        list = raw !== "" ? JSON.parse(raw) : [];
      } catch {
        list = [];
      }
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
        const bytes = unb64url(
          e.key.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
        );
        if (bytes === undefined || bytes.length < 32 || out.byKid.has(e.kid))
          continue;
        const key = await crypto.subtle.importKey(
          "raw",
          bytes,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"],
        );
        out.byKid.set(e.kid, key);
        out.first ??= { kid: e.kid, key };
      }
      return out;
    })();
    cache.set(raw, p);
  }
  return p;
}

/** Keep only what a job token may carry. */
export function capPerms(p: unknown): JobPerms {
  const out: JobPerms = {};
  if (p === null || typeof p !== "object" || Array.isArray(p)) return out;
  for (const k of JOB_PERMISSIONS) {
    const v = (p as Record<string, unknown>)[k];
    if (v === "read" || v === "write") out[k] = v;
  }
  return out;
}

/** Sign a token for a job; undefined when there are no keys (JOB_TOKEN_KEYS unset). */
export async function mintJobToken(
  env: KeysEnv,
  c: Omit<JobClaims, "v" | "kid">,
  now = Date.now(),
): Promise<string | undefined> {
  const k = (await keys(env)).first;
  if (k === undefined) return undefined;
  const claims: JobClaims = {
    v: 1,
    kid: k.kid,
    r: c.r,
    repo: c.repo,
    run: c.run,
    job: c.job,
    att: c.att,
    perms: capPerms(c.perms),
    exp: Math.min(c.exp, now + MAX_JOB_TOKEN_MS),
  };
  const body = JOB_TOKEN_PREFIX + b64url(enc.encode(JSON.stringify(claims)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", k.key, enc.encode(body)),
  );
  return `${body}.${b64url(mac)}`;
}

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** The claims of a valid, unexpired token, else undefined. Pure: no calls. Liveness is the caller's. */
export async function verifyJobToken(
  env: KeysEnv,
  token: string,
  now = Date.now(),
): Promise<JobClaims | undefined> {
  if (!isJobToken(token) || token.length > 4096) return undefined;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return undefined;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const json = unb64url(body.slice(JOB_TOKEN_PREFIX.length));
  if (mac === undefined || json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(json));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const c = parsed as Record<string, unknown>;
  const kid = c.kid;
  if (c.v !== 1 || typeof kid !== "string") return undefined;
  const key = (await keys(env)).byKid.get(kid);
  if (key === undefined) return undefined;
  if (!(await crypto.subtle.verify("HMAC", key, mac, enc.encode(body))))
    return undefined;
  const { r, repo, run, job, att, exp } = c;
  if (typeof r !== "string" || !/^r\d+$/.test(r) || typeof repo !== "string")
    return undefined;
  if (!isCount(run) || !isCount(job) || !isCount(att) || !isCount(exp))
    return undefined;
  if (exp <= now) return undefined;
  return { v: 1, kid, r, repo, run, job, att, perms: capPerms(c.perms), exp };
}
