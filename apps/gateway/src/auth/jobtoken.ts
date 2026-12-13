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
export function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(
      s.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (s.length % 4)) % 4),
    );
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

interface Keys {
  first: { kid: string; key: CryptoKey } | null;
  byKid: Map<string, CryptoKey>;
}
const cache = new Map<string, Promise<Keys>>();

function keys(env: KeysEnv): Promise<Keys> {
  const raw = env.JOB_TOKEN_KEYS ?? "";
  let p = cache.get(raw);
  if (!p) {
    p = (async () => {
      const out: Keys = { first: null, byKid: new Map() };
      let list: unknown;
      try {
        list = raw ? JSON.parse(raw) : [];
      } catch {
        list = [];
      }
      for (const e of Array.isArray(list) ? list : []) {
        const bytes =
          e && typeof e.kid === "string" && typeof e.key === "string"
            ? unb64url(
                e.key
                  .replace(/\+/g, "-")
                  .replace(/\//g, "_")
                  .replace(/=+$/, ""),
              )
            : null;
        if (!bytes || bytes.length < 32 || out.byKid.has(e.kid)) continue;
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
  if (!p || typeof p !== "object" || Array.isArray(p)) return out;
  for (const k of JOB_PERMISSIONS) {
    const v = (p as Record<string, unknown>)[k];
    if (v === "read" || v === "write") out[k] = v;
  }
  return out;
}

/** Sign a token for a job; null when there are no keys (JOB_TOKEN_KEYS unset). */
export async function mintJobToken(
  env: KeysEnv,
  c: Omit<JobClaims, "v" | "kid">,
  now = Date.now(),
): Promise<string | null> {
  const k = (await keys(env)).first;
  if (!k) return null;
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

/** The claims of a valid, unexpired token, else null. Pure: no calls. Liveness is the caller's. */
export async function verifyJobToken(
  env: KeysEnv,
  token: string,
  now = Date.now(),
): Promise<JobClaims | null> {
  if (!isJobToken(token) || token.length > 4096) return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const json = unb64url(body.slice(JOB_TOKEN_PREFIX.length));
  if (!mac || !json) return null;
  let c: JobClaims;
  try {
    c = JSON.parse(new TextDecoder().decode(json));
  } catch {
    return null;
  }
  if (!c || c.v !== 1 || typeof c.kid !== "string") return null;
  const key = (await keys(env)).byKid.get(c.kid);
  if (!key) return null;
  if (!(await crypto.subtle.verify("HMAC", key, mac, enc.encode(body))))
    return null;
  if (
    typeof c.r !== "string" ||
    !/^r\d+$/.test(c.r) ||
    typeof c.repo !== "string"
  )
    return null;
  if (
    ![c.run, c.job, c.att, c.exp].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return null;
  if (c.exp <= now) return null;
  return { ...c, perms: capPerms(c.perms) };
}
