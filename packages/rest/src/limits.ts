// A fine-grained token's limits and an agent's grant as REST bodies give them, in one shape:
// {permissions, repositories, refs?, paths?, expires_at?}, and an agent's budget_usd, make_repositories, and
// the models and max_effort it may start agents on. Repositories are named; auth takes ids,
// so each is read as the caller reads it (repo's readable, one call): one it can't see is refused as
// one that isn't there. auth checks the rest. Shared by api (POST /user/agents, the tokens) and mcp
// (start_agent), which each pass `readable`, repo's read on their own claim.
import type * as Agents from "@githost/auth/agents";
import { MAX_AMOUNT } from "@githost/auth/budget";
import { MAX_GRANT_REPOS } from "@githost/lib/claims";
import { tokenMakesRepos } from "@githost/lib/grant";
import { HttpError } from "@githost/lib/http-error";
import type * as Reads from "@githost/repo/reads";

/** Which of `names` the caller reads: repo's `POST /reads/readable` on the Worker's claim, 1 call. */
type Readable = (
  names: Reads.ReadableBody["names"],
) => Promise<Reads.ReadableAnswer>;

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
  names: readonly string[],
  readable: Readable,
): Promise<number[]> {
  const found = await readable(
    names.map((n) => {
      const [owner = "", name = ""] = n.split("/");
      return { owner, name };
    }),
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
  "budget_usd",
  "make_repositories",
  "models",
  "max_effort",
];

/** An agent's grant as a body gives it: a token's limits, and what it may spend. */
interface GrantBody extends LimitsBody {
  /** Micro-dollars (auth's unit); null: no budget of its own. */
  readonly budget: number | null;
  /**
   * `make_repositories`: it may make repositories, and reaches those it makes. Null when left out:
   * true only with every repository and administration: write, as such a grant always could.
   */
  readonly makesRepos: boolean | null;
  /** `models`: the models it may start agents on, by name (auth checks them); null: any. */
  readonly models: readonly string[] | null;
  /** `max_effort`: the most effort it may start agents at (auth checks it); null: any. */
  readonly effort: string | null;
}

/** `budget_usd`: US dollars, more than 0, in micro-dollars; null when left out. */
function budgetOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const micro = typeof v === "number" ? Math.round(v * 1_000_000) : Number.NaN;
  if (!(micro >= 1 && micro <= MAX_AMOUNT))
    throw fail(
      422,
      "grant.budget_usd is US dollars, more than 0, at most " +
        String(MAX_AMOUNT / 1_000_000),
    );
  return micro;
}

/**
 * `grant`: what an agent may do at most, in a token's shape; null when left out (its roles alone).
 * `repositories` is required, since "all" by omission would give more than was said.
 */
function parseGrant(v: unknown, now: number): GrantBody | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v))
    throw fail(422, "grant must be {permissions, repositories, …} or null");
  const b: Record<string, unknown> = Object.fromEntries(Object.entries(v));
  requireKnown(b, GRANT_FIELDS, "grant.");
  if (b["repositories"] === undefined)
    throw fail(422, 'grant.repositories is required: "all" or a list');
  const make = b["make_repositories"] ?? null;
  if (make !== null && typeof make !== "boolean")
    throw fail(422, "grant.make_repositories is true or false");
  const effort = b["max_effort"] ?? null;
  if (effort !== null && typeof effort !== "string")
    throw fail(
      422,
      'grant.max_effort is an effort, such as "high", or null for any',
    );
  return {
    ...parseLimits(b, now),
    budget: budgetOf(b["budget_usd"]),
    makesRepos: make,
    models: listOf(b["models"], "grant.models"),
    effort,
  };
}

/**
 * Make something with a parsed grant as auth takes it: `make`, given the grant with its repositories
 * as ids (1 call when it names any). auth knows repositories by id alone, so where its refusal names
 * one ("repos: 502"), the name the caller gave goes back in its place.
 */
async function withGrant<T>(
  body: GrantBody | null,
  readable: Readable,
  make: (given: {
    readonly grant: Agents.Grant | null;
    readonly budget: number | null;
  }) => Promise<T>,
): Promise<T> {
  if (body === null) return await make({ grant: null, budget: null });
  const names = body.repositories === "all" ? [] : body.repositories;
  const ids = names.length === 0 ? [] : await idsOf(names, readable);
  try {
    return await make({
      grant: {
        scopes: body.permissions,
        repos: body.repositories === "all" ? "all" : ids,
        refs: body.refs,
        paths: body.paths,
        expiresAt: body.expiresAt ?? null,
        makesRepos:
          body.makesRepos ??
          tokenMakesRepos({
            repos: body.repositories === "all" ? "all" : ids,
            scopes: body.permissions,
          }),
        ...(body.models === null ? {} : { models: body.models }),
        ...(body.effort === null ? {} : { effort: body.effort }),
      },
      budget: body.budget,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 422) throw error;
    throw new HttpError({
      status: error.status,
      type: error.type,
      message: error.message
        .replace(/\brepos: (\d+)\b/g, (said, id: string) => {
          const name = names[ids.indexOf(Number(id))];
          return name === undefined ? said : "repositories: " + name;
        })
        .replace(/\bmakesRepos: true\b/g, "make_repositories: true"),
    });
  }
}

export { idsOf, parseGrant, parseLimits, requireKnown, withGrant };
export type { GrantBody, LimitsBody, Readable };
