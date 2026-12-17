// What a narrowed credential sees of an Inbox, as one SQL term every read and write of its lines
// takes, so a list, a count, a take and an acknowledgment can't disagree. Two things narrow: a
// fine-grained token, by its repositories and permissions, and an agent's grant, by the same. A
// line asks for the permission its subject's own page asks for (events/event-permissions.ts, shared
// with the event feed). On a public repository permissions and a grant's repositories don't matter,
// as any visitor reads it.
import { needed } from "../events/event-permissions.ts";
import type { AgentGrant } from "../tenant/reach/reach.ts";
import type { Principal } from "@githost/lib/claims";
import { isInt, isObject, isStrs } from "../tenant/tenant-parse.ts";
import type * as Inbox from "./inbox.ts";

/**
 * The event area whose permission a line about each subject asks for; null where the subject isn't
 * anything of a repository's. A new subject type doesn't compile until it's placed.
 */
const AREAS: Readonly<Record<Inbox.SubjectType, string | null>> = {
  Issue: "issues.opened",
  Discussion: "issues.opened",
  PullRequest: "pulls.opened",
  Commit: "refs.updated",
  File: "record.changed",
  Hook: "refs.updated",
  Release: "releases.published",
  CheckSuite: "suites.completed",
  AccountNotice: null,
  Session: null,
  Message: null,
  RepositoryInvitation: null,
  OrganizationInvitation: null,
  // Addressed to the one person who may give it, or to the agent that asked: no event area covers keys, and the line
  // carries a name and hosts, never a value.
  KeyAsk: null,
};

const NEEDS: readonly (readonly [string, readonly string[]])[] = Object.entries(
  AREAS,
).map(([type, kind]) => [type, kind === null ? [] : needed(kind, {})]);

/** Every permission a line may ask for. */
const PERMISSIONS: readonly string[] = [
  ...new Set(NEEDS.flatMap(([, needs]) => needs)),
].toSorted();

/** What an answer calls the lines with no repository (notices and messages), when it leaves them out. */
const ACCOUNT = "account";

/** Nothing at all: what a channel whose own scope can't be read is given. */
const NOTHING: Inbox.Scope = {
  repos: [],
  granted: [],
  lacks: PERMISSIONS,
  own: false,
};

/**
 * What `principal`'s credential may see; null when nothing narrows it. `grant` is an agent's, as its
 * home holds it now (null: none, so no limit). An agent's grant never holds back its own
 * mail; a token that narrows does, an agent's as a person's (a helper's isn't the agent). An
 * agent's session and full token carry no `token`.
 */
function scopeOf(
  principal: Principal | undefined,
  grant: AgentGrant | null,
  now: number,
): Inbox.Scope | null {
  if (principal === undefined) return null;
  const { token } = principal;
  if (token === null && grant === null) return null;
  const ended =
    grant !== null && grant.expiresAt !== null && grant.expiresAt <= now;
  const held = [
    ...(token === null ? [] : [token.scopes]),
    ...(grant === null ? [] : [ended ? {} : grant.scopes]),
  ];
  return {
    repos: token === null || token.repos === "all" ? null : token.repos,
    granted: ended
      ? []
      : grant === null || grant.repos === "all"
        ? null
        : grant.repos,
    lacks: PERMISSIONS.filter((p) => held.some((s) => s[p] === undefined)),
    own: principal.kind === "agent" && token === null,
  };
}

/** A scope as it was kept (a channel's, an agent's); undefined when it doesn't read as one. */
function parseScope(v: unknown): Inbox.Scope | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const ids = (x: unknown): readonly number[] | null | undefined =>
    x === null
      ? null
      : Array.isArray(x) && x.every((n) => isInt(n))
        ? x.filter((n) => isInt(n))
        : undefined;
  const repos = ids(v.repos);
  const granted = ids(v.granted);
  return repos === undefined ||
    granted === undefined ||
    !isStrs(v.lacks) ||
    typeof v.own !== "boolean"
    ? undefined
    : { repos, granted, lacks: v.lacks, own: v.own };
}

/**
 * A channel's scope since it opened, held to what the agent's grant was when it last called
 * (`heard`; null: no limits, or not an agent's), so a narrowed grant reaches an open channel too.
 */
function narrower(
  scope: Inbox.Scope | null,
  heard: Inbox.Scope | null,
): Inbox.Scope | null {
  if (scope === null || heard === null) return scope ?? heard;
  return {
    repos: scope.repos,
    granted: heard.granted ?? scope.granted,
    lacks: PERMISSIONS.filter(
      (p) => scope.lacks.includes(p) || heard.lacks.includes(p),
    ),
    own: scope.own,
  };
}

/** A SQL term and its arguments. */
interface ScopeTerm {
  readonly sql: string;
  readonly args: readonly string[];
}

/** The subject types whose lines the scope's missing permissions hold back. */
const hiddenTypes = (scope: Inbox.Scope): string[] =>
  NEEDS.filter(([, needs]) => needs.some((p) => scope.lacks.includes(p))).map(
    ([type]) => type,
  );

/**
 * The scope as a term on a row with `repo_id`, `repo` and `subject` columns (`alias` names its
 * table). Its visibility is the one the line was told with.
 */
function scopeTerm(scope: Inbox.Scope | null, alias = ""): ScopeTerm {
  if (scope === null) return { sql: "1", args: [] };
  const c = alias === "" ? "" : alias + ".";
  const among = " IN (SELECT value FROM json_each(?))";
  const args: string[] = [];
  const and: string[] = [];
  if (scope.repos !== null) {
    and.push(c + "repo_id" + among);
    args.push(JSON.stringify(scope.repos));
  }
  const held: string[] = [];
  if (scope.granted !== null) {
    held.push(c + "repo_id" + among);
    args.push(JSON.stringify(scope.granted));
  }
  const hidden = hiddenTypes(scope);
  if (hidden.length > 0) {
    held.push("json_extract(" + c + "subject, '$.type') NOT" + among);
    args.push(JSON.stringify(hidden));
  }
  if (held.length > 0)
    and.push(
      "(json_extract(" +
        c +
        "repo, '$.visibility') = 'public' OR (" +
        held.join(" AND ") +
        "))",
    );
  return {
    sql:
      "CASE WHEN " +
      c +
      "repo_id IS NULL THEN " +
      (scope.own ? "1" : "0") +
      " ELSE " +
      (and.length === 0 ? "1" : "(" + and.join(" AND ") + ")") +
      " END",
    args,
  };
}

/** Whether the scope reaches a repository at all, where a row says no more than its id. */
function reaches(scope: Inbox.Scope | null, repoId: number | null): boolean {
  if (scope === null) return true;
  if (repoId === null) return scope.own;
  return (
    (scope.repos === null || scope.repos.includes(repoId)) &&
    (scope.granted === null || scope.granted.includes(repoId))
  );
}

/**
 * Whether a slot key (`<repoId>|<type>|…`, `0|…`, `account|…`) is within the scope. A key doesn't
 * say the repository is public, so it's held to the permission either way.
 */
function keyInScope(scope: Inbox.Scope | null, key: string): boolean {
  if (scope === null) return true;
  const [repo = "", type = ""] = key.split("|", 2);
  const repoId = Number(repo);
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return scope.own;
  return (
    reaches(scope, repoId) &&
    !hiddenTypes(scope).includes(type === "Watch" ? "Commit" : type)
  );
}

/** What the scope holds back, for an answer to say; absent when that's nothing. */
function withheldBy(scope: Inbox.Scope | null): Inbox.Withheld {
  if (scope === null) return {};
  const out = [...scope.lacks, ...(scope.own ? [] : [ACCOUNT])];
  return out.length === 0 ? {} : { withheld: out };
}

export type { ScopeTerm };
export {
  NOTHING,
  keyInScope,
  narrower,
  parseScope,
  reaches,
  scopeOf,
  scopeTerm,
  withheldBy,
};
