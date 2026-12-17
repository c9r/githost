// Pack grants, verified (program design/repo-packs.md, "Authority"): every call EngineDomain and
// EngineService take carries one, a claims v2 seal of kind "packs" that repo alone issues, beside
// its scope (the lists the seal's `digest` binds). Nothing is read, started or written before it
// verifies. Pure: no calls and no state, so what interleaves at its crypto awaits can't change
// the answer.

import { canonicalJson, openClaims, sealExpiry } from "@githost/lib/claims";
import type { IssuerKeys, Packs } from "@githost/lib/claims";
import { b64url } from "@githost/lib/bytes";
import { HttpError } from "@githost/lib/http-error";
import type { GrantScope, Purpose } from "./engine.ts";
import { FOLLOW_CAP_MS } from "./flight-bounds.ts";

/** How far out a grant for one call (not a job) may expire: the engine's check, past the verifier's 6 h cap. */
export const CALL_GRANT_MS = 10 * 60_000;

/** Most entries in any one scope list: a page's repositories, a repository's live packs. */
export const MAX_SCOPE_LIST = 10_000;

/** A verified grant: its claim, and the scope its digest binds. */
export interface Verified {
  claim: Packs;
  scope: GrantScope;
}

const enc = new TextEncoder();

/**
 * The digest a grant's seal carries for `scope`: b64url (no padding) of SHA-256 over the scope's
 * canonical JSON (lib's canonicalJson: keys sorted, lists in their order). repo computes the same
 * when it issues.
 */
export async function scopeDigest(scope: GrantScope): Promise<string> {
  const json = canonicalJson({
    forget: scope.forget,
    keys: scope.keys,
    read: scope.read,
  });
  return b64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(json))),
  );
}

const refused = (status: 401 | 403, type: string, message: string) =>
  new HttpError({ status, type, message });

const isList = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length <= MAX_SCOPE_LIST &&
  v.every((s) => typeof s === "string");

/**
 * `body`'s grant, verified for one of `purposes` at `now`: its claim and scope, or an HttpError
 * thrown. 401 `claims-*` (lib's openClaims: not a seal, a bad signature, expired, another
 * audience), 401 `grant-invalid` (not repo's, not a pack grant, a scope its digest doesn't match,
 * a call's grant expiring past CALL_GRANT_MS), 403 `grant-purpose` (a purpose this route doesn't
 * take).
 */
export async function verifyGranted(
  body: unknown,
  keys: IssuerKeys,
  purposes: readonly Purpose[],
  now = Date.now(),
): Promise<Verified> {
  if (typeof body !== "object" || body === null)
    throw refused(401, "grant-invalid", "The call carries no grant");
  const grant: unknown = Reflect.get(body, "grant");
  const scope: unknown = Reflect.get(body, "scope");
  if (typeof grant !== "string")
    throw refused(401, "grant-invalid", "The call carries no grant");
  if (typeof scope !== "object" || scope === null)
    throw refused(401, "grant-invalid", "The grant has no scope");
  const read: unknown = Reflect.get(scope, "read");
  const keyList: unknown = Reflect.get(scope, "keys");
  const forget: unknown = Reflect.get(scope, "forget");
  if (!isList(read) || !isList(keyList) || !isList(forget))
    throw refused(401, "grant-invalid", "The grant's scope isn't three lists");
  const opened = await openClaims(grant, { keys, self: "engine", now });
  if (opened.iss !== "repo" || opened.claims.kind !== "packs")
    throw refused(401, "grant-invalid", "Not a pack grant from repo");
  const claim = opened.claims;
  const verified: GrantScope = { read, keys: keyList, forget };
  if ((await scopeDigest(verified)) !== claim.digest)
    throw refused(401, "grant-invalid", "The scope isn't the one granted");
  if (!purposes.includes(claim.purpose))
    throw refused(
      403,
      "grant-purpose",
      `A ${claim.purpose} grant can't make this call`,
    );
  // A job's lives for the job (the verifier's 6 h cap); a follow's for the follow (FOLLOW_CAP_MS),
  // since its reopens come long after the call that started it; any other for one call.
  if (claim.purpose !== "job") {
    const cap = claim.purpose === "follow" ? FOLLOW_CAP_MS : CALL_GRANT_MS;
    const exp = sealExpiry(grant);
    if (exp === undefined || exp > now + cap)
      throw refused(
        401,
        "grant-invalid",
        `A ${claim.purpose} grant lasts at most ${String(cap / 60_000)} minutes`,
      );
  }
  return { claim, scope: verified };
}
