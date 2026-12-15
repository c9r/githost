// A fine-grained token's limits and an agent's grant as REST bodies give them, in one shape:
// {permissions, repositories, refs?, paths?, expires_at?}. Repositories are named; auth takes ids,
// so each is read as the caller reads it (repo's readable, one call): one it can't see is refused as
// one that isn't there. auth checks the rest.
import type * as Agents from "@githost/auth/agents";
import { MAX_GRANT_REPOS } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import { serviceClaim } from "../claims/service-claims.ts";
import type { RestCall, RestCaller } from "./rest-ops.ts";

const fail = (status: number, message: string): HttpError =>
  new HttpError({ status, type: "invalid", message });

/** `repositories`: "all" when left out, else at most MAX_GRANT_REPOS `owner/name`s (422). */
function repositoriesOf(v: unknown): readonly string[] | "all" {
  if (v === undefined || v === "all") return "all";
  if (
    Array.isArray(v) &&
    v.length <= MAX_GRANT_REPOS &&
    v.every((x) => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x))
  )
    return [...new Set(v.map(String))];
  throw fail(
    422,
    `repositories must be "all" or a list of at most ${String(MAX_GRANT_REPOS)} "owner/name"`,
  );
}

/** A list field auth checks itself (refs, paths): null when left out. */
function listOf(v: unknown, key: string): readonly string[] | null {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.map(String);
  throw fail(422, `${key} must be a list of strings`);
}

/** `permissions`: an object of read or write (auth checks the names). */
function permissionsOf(v: unknown): Record<string, "read" | "write"> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw fail(
      422,
      'permissions must be an object, e.g. {"contents": "write"}',
    );
  const out: Record<string, "read" | "write"> = {};
  for (const k of Object.keys(v)) {
    const level: unknown = Reflect.get(v, k);
    if (level !== "read" && level !== "write")
      throw fail(422, `permission ${k} must be read or write`);
    out[k] = level;
  }
  return out;
}

/** `expires_at`: an ISO 8601 time (or ms) in the future; null: never; undefined: left out. */
function expiresOf(v: unknown, now: number): number | null | undefined {
  if (v === undefined || v === null) return v;
  const at =
    typeof v === "number"
      ? v
      : typeof v === "string"
        ? Date.parse(v)
        : Number.NaN;
  if (!Number.isFinite(at) || at <= now)
    throw fail(422, "expires_at must be an ISO 8601 time in the future");
  return at;
}

/** The repositories' ids, as the caller reads them: one it can't see is one that isn't there. */
async function idsOf(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
  names: readonly string[],
): Promise<number[]> {
  const claim = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "reads",
      acting: { kind: "on", seal: caller.seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const found = await ReadsClient.readable(
    { RepoService: call.env.RepoService, token: claim },
    {
      names: names.map((n) => {
        const [owner = "", name = ""] = n.split("/");
        return { owner, name };
      }),
    },
  );
  const byAsked = new Map(
    found.found.map((f) => [f.asked.toLowerCase(), f.repo.repoId]),
  );
  const missing = names.filter((n) => !byAsked.has(n.toLowerCase()));
  if (missing.length > 0)
    throw fail(422, `No repository named ${missing.join(", ")}`);
  return names.flatMap((n) => {
    const id = byAsked.get(n.toLowerCase());
    return id === undefined ? [] : [id];
  });
}

/** A body's limits before its repositories are ids: everything that's refused without a call. */
interface LimitsBody {
  readonly permissions: Record<string, "read" | "write">;
  readonly repositories: readonly string[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null | undefined;
}

function parseLimits(b: Record<string, unknown>, now: number): LimitsBody {
  return {
    permissions: permissionsOf(b["permissions"]),
    repositories: repositoriesOf(b["repositories"]),
    refs: listOf(b["refs"], "refs"),
    paths: listOf(b["paths"], "paths"),
    expiresAt: expiresOf(b["expires_at"], now),
  };
}

/**
 * 422 for a field of `body` outside `known`: what a caller asked for and wouldn't get is refused,
 * never dropped. `where`: the object it's in, as a path prefix ("grant.").
 */
function requireKnown(
  body: Record<string, unknown>,
  known: readonly string[],
  where: string,
): void {
  for (const field of Object.keys(body)) {
    if (known.includes(field)) continue;
    if (field === "budget_usd")
      throw fail(
        422,
        where +
          "budget_usd isn't supported when making an agent yet: make it without, then POST /api/v3/users/<agent>/budget",
      );
    throw fail(
      422,
      where + field + " isn't a field here: " + known.join(", ") + " are",
    );
  }
}

const GRANT_FIELDS: readonly string[] = [
  "permissions",
  "repositories",
  "refs",
  "paths",
  "expires_at",
];

/**
 * `grant`: what an agent may do at most, in a token's shape; null when left out (its roles alone).
 * `repositories` is required, since "all" by omission would give more than was said.
 */
function parseGrant(v: unknown, now: number): LimitsBody | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v))
    throw fail(422, "grant must be {permissions, repositories, …} or null");
  const b: Record<string, unknown> = Object.fromEntries(Object.entries(v));
  requireKnown(b, GRANT_FIELDS, "grant.");
  if (b["repositories"] === undefined)
    throw fail(422, 'grant.repositories is required: "all" or a list');
  return parseLimits(b, now);
}

/** A parsed grant as auth takes it. 1 call when it names repositories. */
async function grantOf(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
  body: LimitsBody | null,
): Promise<Agents.Grant | null> {
  if (body === null) return null;
  return {
    scopes: body.permissions,
    repos:
      body.repositories === "all"
        ? "all"
        : await idsOf(call, caller, body.repositories),
    refs: body.refs,
    paths: body.paths,
    expiresAt: body.expiresAt ?? null,
  };
}

export { grantOf, idsOf, parseGrant, parseLimits, requireKnown };
