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
  if (!p) {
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
  if (!env.INTERNAL_SECRET) return "";
  return b64url(
    await hmac(
      env.INTERNAL_SECRET,
      dispatchId === undefined ? RUNNER_LABEL : `${RUNNER_LABEL}/${dispatchId}`,
    ),
  );
}

export const isDispatchToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(DISPATCH_TOKEN_PREFIX);

/** Sign a token for dispatch `d` of repository `repo` (its Repo DO name); null without INTERNAL_SECRET. */
export async function mintDispatchToken(
  env: Pick<Env, "INTERNAL_SECRET">,
  repo: string,
  d: string,
  now = Date.now(),
): Promise<string | null> {
  if (!env.INTERNAL_SECRET) return null;
  const claims: DispatchClaims = {
    v: 1,
    repo: repo.toLowerCase(),
    d,
    exp: now + MAX_DISPATCH_TOKEN_MS,
  };
  const body =
    DISPATCH_TOKEN_PREFIX + b64url(enc.encode(JSON.stringify(claims)));
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await tokenKey(env.INTERNAL_SECRET),
      enc.encode(body),
    ),
  );
  return `${body}.${b64url(mac)}`;
}

/** The claims of a valid, unexpired token, else null. Pure: no calls. Liveness is the Repo DO's. */
export async function verifyDispatchToken(
  env: Pick<Env, "INTERNAL_SECRET">,
  token: string,
  now = Date.now(),
): Promise<DispatchClaims | null> {
  if (!env.INTERNAL_SECRET || !isDispatchToken(token) || token.length > 2048)
    return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const raw = unb64url(body.slice(DISPATCH_TOKEN_PREFIX.length));
  if (!mac || !raw) return null;
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await tokenKey(env.INTERNAL_SECRET),
      mac,
      enc.encode(body),
    ))
  )
    return null;
  let c: DispatchClaims;
  try {
    c = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (
    !c ||
    c.v !== 1 ||
    typeof c.repo !== "string" ||
    typeof c.d !== "string" ||
    !c.d
  )
    return null;
  if (!Number.isSafeInteger(c.exp) || c.exp <= now) return null;
  return c;
}

/**
 * What a runner's request may reach: null for the gateway's own callers (INTERNAL_SECRET: the
 * engine, tests), else the dispatch. Every /internal/ci handler passes it to scopeArgs.
 */
export type DispatchScope = DispatchClaims | null;

/** The fields a Repo DO ci() call carries for a scoped request: the dispatch and what it names. */
export function scopeArgs(
  scope: DispatchScope,
  names: { job?: number; run?: number; artifact?: number; register?: true },
): Record<string, unknown> {
  if (!scope) return {};
  return {
    $dispatch: scope.d,
    ...(names.job !== undefined ? { $job: names.job } : {}),
    ...(names.run !== undefined ? { $run: names.run } : {}),
    ...(names.artifact !== undefined ? { $artifact: names.artifact } : {}),
    ...(names.register ? { $register: true } : {}),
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
    repoCi(stub, op, { ...args, ...scopeArgs(scope, names) });
}

/**
 * One Repo DO `ci` call, typed as what it is: an RPC promise of an unvalidated result (the stub's
 * own type for `ci`'s `Promise<unknown>` is `never`).
 */
export function repoCi(
  stub: { ci(op: string, args: Record<string, unknown>): Promise<unknown> },
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return stub.ci(op, args);
}

/** Is `doName` (the path's repository) the one the scope names? Always, for the gateway's own callers. */
export const scopeCovers = (scope: DispatchScope, doName: string) =>
  !scope || scope.repo === doName.toLowerCase();
