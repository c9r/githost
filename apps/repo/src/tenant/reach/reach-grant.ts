// An agent's grant, read: from the Account stream's account/grant, and back from this Tenant's own
// row. Held to the caps a token's limits are (lib's claims), so a grant can't be wider in what it
// lists than a token could be. Anything off its shape is undefined: the stream event is refused,
// and a stored row that doesn't parse reads as no grant row (fail closed).
import { utf8Length } from "@githost/lib/bytes";
import {
  GRANT_PERMISSIONS,
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  MAX_NORMALIZED_PATTERN,
  MAX_PATH,
} from "@githost/lib/claims";
import { tokenMakesRepos } from "@githost/lib/grant";
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject, isStr } from "../tenant-parse.ts";
import type * as Reach from "./reach.ts";

const PERMISSIONS: readonly string[] = GRANT_PERMISSIONS;

function scopesOf(
  v: unknown,
): Readonly<Record<string, "read" | "write">> | undefined {
  if (!isObject(v)) return undefined;
  const out: Record<string, "read" | "write"> = {};
  for (const [name, level] of Object.entries(v)) {
    if (!PERMISSIONS.includes(name)) return undefined;
    if (level !== "read" && level !== "write") return undefined;
    out[name] = level;
  }
  return out;
}

function reposOf(
  v: unknown,
  most: number,
): readonly number[] | "all" | undefined {
  if (v === "all") return "all";
  return Array.isArray(v) &&
    v.length <= most &&
    v.every((id) => isInt(id) && id > 0)
    ? v
    : undefined;
}

/** A list of strings of at most `count` entries, each 1 to `bytes` UTF-8 bytes; null passes. */
function listOf(
  v: unknown,
  count: number,
  bytes: number,
): readonly string[] | null | undefined {
  if (v === null) return null;
  return Array.isArray(v) &&
    v.length <= count &&
    v.every((s) => isStr(s) && s !== "" && utf8Length(s) <= bytes)
    ? v
    : undefined;
}

/**
 * A grant from JSON: the grant, null for an unrestricted agent, or undefined when `v` is neither.
 * `stored`: this home's own row, whose list holds the repositories the agent made besides what
 * auth sent, so it isn't held to MAX_GRANT_REPOS.
 */
function grantOf(
  v: unknown,
  stored = false,
): Reach.AgentGrant | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const scopes = scopesOf(v.scopes);
  const repos = reposOf(
    v.repos,
    stored ? Number.MAX_SAFE_INTEGER : MAX_GRANT_REPOS,
  );
  const refs = listOf(v.refs, MAX_GRANT_REFS, MAX_NORMALIZED_PATTERN);
  const paths = listOf(v.paths, MAX_GRANT_PATHS, MAX_PATH);
  const expiresAt =
    v.expiresAt === null || isInt(v.expiresAt) ? v.expiresAt : undefined;
  // Left out by an auth from before it was a choice: what such a grant could do then.
  const makesRepos =
    v.makesRepos === undefined
      ? repos !== undefined &&
        scopes !== undefined &&
        tokenMakesRepos({ repos, scopes })
      : typeof v.makesRepos === "boolean"
        ? v.makesRepos
        : undefined;
  if (
    scopes === undefined ||
    repos === undefined ||
    refs === undefined ||
    paths === undefined ||
    expiresAt === undefined ||
    makesRepos === undefined
  )
    return undefined;
  return { scopes, repos, refs, paths, expiresAt, makesRepos };
}

/**
 * An agent's stop from JSON: null for none, undefined when `v` is neither. A fact without one was
 * recorded by an auth from before agents could be stopped, and queued since: there was none.
 */
/** Most characters of a stop's why (auth's Stop.MAX_WHY). */
const MAX_STOP_WHY = 500;

function stopOf(v: unknown): Reach.AgentStop | null | undefined {
  if (v === null || v === undefined) return null;
  if (!(isObject(v) && isInt(v.at) && isStr(v.by) && v.by !== ""))
    return undefined;
  // A why past MAX_STOP_WHY is cut, never the grant's refusal: it's words for the page alone.
  return isStr(v.why)
    ? { at: v.at, by: v.by, why: v.why.slice(0, MAX_STOP_WHY) }
    : { at: v.at, by: v.by };
}

/** What auth tells the home of an agent revoked or retired: a grant of nothing. */
const isNoGrant = (grant: Reach.AgentGrant): boolean =>
  grant.repos !== "all" &&
  grant.repos.length === 0 &&
  Object.keys(grant.scopes).length === 0;

/** A stored row's `limits` column: its JSON, or NULL for unrestricted. */
function storedGrant(
  limits: string | null,
): Reach.AgentGrant | null | undefined {
  if (limits === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(limits);
  } catch {
    return undefined;
  }
  return v === null ? undefined : grantOf(v, true);
}

/**
 * May the agent do nothing but save its work: stopped, or with a grant that allows nothing, which is
 * what its home is told while it's revoked or retired. One that doesn't read allows nothing either.
 */
function isCutOff(held: {
  readonly grant: Reach.AgentGrant | null | undefined;
  readonly stopped: Reach.AgentStop | null;
}): boolean {
  const { grant, stopped } = held;
  return (
    stopped !== null ||
    grant === undefined ||
    (grant !== null && grant.repos !== "all" && grant.repos.length === 0)
  );
}

/**
 * 403 `no-grant`: the agent's home holds no grant for it. auth delivers every agent's grant at its
 * construction, so a missing one is refused, never read as unrestricted (fail closed). Every Domain
 * that acts for an agent refuses with this one error.
 */
function noGrant(): never {
  throw new HttpError({
    status: 403,
    type: "no-grant",
    message:
      "This agent's grant hasn't reached its home yet, so it may do nothing: retry shortly, or ask its owner to save its grant again",
  });
}

export { grantOf, isCutOff, isNoGrant, noGrant, stopOf, storedGrant };
