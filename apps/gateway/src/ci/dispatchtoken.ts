// The runner's credentials, so the runner never holds INTERNAL_SECRET (the key to every
// repository, R2 and every /internal route). A job that escapes its sandbox finds only these.
//
// A dispatch token, sent with each dispatch and used by the runner on /internal/ci/* for it:
//
//   ghr_<b64url(JSON claims)>.<b64url(HMAC-SHA256(k, "ghr_" + b64url(claims)))>
//
// Claims name the repository (its Repo DO name) and the dispatch, with an expiry. The gateway
// takes them as the only reach of the request: the path's repository must be the token's, and
// the Repo DO checks that the job, run or artifact the request names belongs to that dispatch,
// and that the dispatch is still live (dispatchScope in store.ts). Stateless: checked with no call.
//
// The runner's own door (POST /dispatch, /cancel) takes a second, derived secret, so a stolen
// copy of it can send a runner work but opens nothing in the gateway.
//
// Both keys derive from INTERNAL_SECRET by HMAC with a fixed label; scripts/serve.ts derives the
// runner's secret the same way. Rotating INTERNAL_SECRET rotates both.

import { b64url, unb64url } from "../auth/jobtoken";
import { type Env, repoStub } from "../env";

export const DISPATCH_TOKEN_PREFIX = "ghr_";
/** At most this long, whatever the dispatch's jobs; the Repo DO also ends it with the dispatch. */
export const MAX_DISPATCH_TOKEN_MS = 24 * 3600_000;
const TOKEN_LABEL = "githost/ci/dispatch-token/v1";
const RUNNER_LABEL = "githost/ci/runner-inbound/v1";

export interface DispatchClaims {
  v: 1;
  /** The repository's Repo DO name (owner/name, as repoDoName gives it). */
  repo: string;
  /** The dispatch id. */
  d: string;
  /** Expiry, ms since the epoch. */
  exp: number;
}

const enc = new TextEncoder();
const derived = new Map<string, Promise<CryptoKey>>();

async function hmac(secret: string, label: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(label)));
}

function tokenKey(secret: string): Promise<CryptoKey> {
  let p = derived.get(secret);
  if (p === undefined) {
    p = hmac(secret, TOKEN_LABEL).then((raw) =>
      crypto.subtle.importKey(
        "raw",
        raw,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      ),
    );
    derived.set(secret, p);
  }
  return p;
}

/**
 * The secret the runner's own door takes (its GITHOST_RUNNER_SECRET); "" without INTERNAL_SECRET.
 * With `dispatchId` (a Runner container, which serves that one dispatch): that dispatch's own, so
 * what a job might read in its container opens no other runner's door.
 */
export async function runnerSecret(
  env: Pick<Env, "INTERNAL_SECRET">,
  dispatchId?: string,
): Promise<string> {
  const secret = internalSecret(env);
  if (secret === undefined) return "";
  return b64url(
    await hmac(
      secret,
      dispatchId === undefined ? RUNNER_LABEL : `${RUNNER_LABEL}/${dispatchId}`,
    ),
  );
}

export const isDispatchToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(DISPATCH_TOKEN_PREFIX);

/** INTERNAL_SECRET, read once: unset and empty both mean there is none (no tokens to sign or check). */
export function internalSecret(
  env: Pick<Env, "INTERNAL_SECRET">,
): string | undefined {
  const s = env.INTERNAL_SECRET;
  return s === undefined || s === "" ? undefined : s;
}

/** Sign a token for dispatch `d` of repository `repo` (its Repo DO name); undefined without INTERNAL_SECRET. */
export async function mintDispatchToken(
  env: Pick<Env, "INTERNAL_SECRET">,
  repo: string,
  d: string,
  now = Date.now(),
): Promise<string | undefined> {
  const secret = internalSecret(env);
  if (secret === undefined) return undefined;
  const claims: DispatchClaims = {
    v: 1,
    repo: repo.toLowerCase(),
    d,
    exp: now + MAX_DISPATCH_TOKEN_MS,
  };
  const body =
    DISPATCH_TOKEN_PREFIX + b64url(enc.encode(JSON.stringify(claims)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", await tokenKey(secret), enc.encode(body)),
  );
  return `${body}.${b64url(mac)}`;
}

/** The claims of a valid, unexpired token, else undefined. Pure: no calls. Liveness is the Repo DO's. */
export async function verifyDispatchToken(
  env: Pick<Env, "INTERNAL_SECRET">,
  token: string,
  now = Date.now(),
): Promise<DispatchClaims | undefined> {
  const secret = internalSecret(env);
  if (secret === undefined || !isDispatchToken(token) || token.length > 2048)
    return undefined;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return undefined;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const raw = unb64url(body.slice(DISPATCH_TOKEN_PREFIX.length));
  if (mac === undefined || raw === undefined) return undefined;
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await tokenKey(secret),
      mac,
      enc.encode(body),
    ))
  )
    return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
  const c = claimsOf(parsed);
  return c !== undefined && c.exp > now ? c : undefined;
}

/** A signed body's claims, if it has their shape: anything else (null, an array, another version) is none. */
export function claimsOf(v: unknown): DispatchClaims | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const c = v as Record<string, unknown>;
  return c.v === 1 &&
    typeof c.repo === "string" &&
    typeof c.d === "string" &&
    c.d !== "" &&
    typeof c.exp === "number" &&
    Number.isSafeInteger(c.exp)
    ? { v: 1, repo: c.repo, d: c.d, exp: c.exp }
    : undefined;
}

/**
 * What a runner's request may reach: undefined for the gateway's own callers (INTERNAL_SECRET: the
 * engine, tests), else the dispatch. Every /internal/ci handler passes it to scopeArgs.
 */
export type DispatchScope = DispatchClaims | undefined;

/** The fields a Repo DO ci() call carries for a scoped request: the dispatch and what it names. */
export function scopeArgs(
  scope: DispatchScope,
  names: {
    job?: number | undefined;
    run?: number | undefined;
    artifact?: number | undefined;
    register?: true | undefined;
  },
): Record<string, unknown> {
  if (scope === undefined) return {};
  return {
    $dispatch: scope.d,
    ...(names.job !== undefined ? { $job: names.job } : {}),
    ...(names.run !== undefined ? { $run: names.run } : {}),
    ...(names.artifact !== undefined ? { $artifact: names.artifact } : {}),
    ...(names.register === true ? { $register: true } : {}),
  };
}

/** What a runner's request names, checked against its dispatch: required on every scoped call. */
export type ScopeNames = Parameters<typeof scopeArgs>[1];

/**
 * The Repo DO's `ci` for a request on the runner's door: every call carries the dispatch's scope,
 * so a handler can't run unscoped by forgetting it. A call that names nothing (`{}`) with a scope
 * set is refused by the Repo DO (dispatchScope), so forgetting what to name fails closed too.
 */
export function scopedCi(env: Env, doName: string, scope: DispatchScope) {
  const stub = repoStub(env, doName);
  return (op: string, args: Record<string, unknown>, names: ScopeNames) =>
    stub.ci(op, { ...args, ...scopeArgs(scope, names) });
}

/** Is `doName` (the path's repository) the one the scope names? Always, for the gateway's own callers. */
export const scopeCovers = (scope: DispatchScope, doName: string) =>
  scope === undefined || scope.repo === doName.toLowerCase();
