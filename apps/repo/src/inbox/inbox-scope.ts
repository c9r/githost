// A narrowed token's scope as SQL (design/inbox.md): a token limited to some repositories sees
// only their notifications, in every owner route and the channel alike.
import type * as Inbox from "./inbox.ts";

/** A SQL term and its arguments. */
interface ScopeTerm {
  readonly sql: string;
  readonly args: readonly number[];
}

/**
 * The scope as a term on a `repo_id` column: everything for null, nothing for an empty list, else
 * those repositories. A line with no repository is never in a narrowed scope.
 */
function scopeTerm(scope: Inbox.RepoScope, column: string): ScopeTerm {
  if (scope === null) return { sql: "1", args: [] };
  if (scope.length === 0) return { sql: "0", args: [] };
  return {
    sql: column + " IN (" + scope.map(() => "?").join(", ") + ")",
    args: scope,
  };
}

/** Whether a slot key (`<repoId>|…`, `0|…`, `account|…`) is within the scope. */
function keyInScope(scope: Inbox.RepoScope, key: string): boolean {
  if (scope === null) return true;
  const repoId = Number(key.slice(0, key.indexOf("|")));
  return Number.isSafeInteger(repoId) && repoId > 0 && scope.includes(repoId);
}

export type { ScopeTerm };
export { keyInScope, scopeTerm };
