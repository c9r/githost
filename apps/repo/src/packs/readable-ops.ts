// What a read by id may be given (program design/clone-carries.md, steps 3 and 4). The packs can
// hold objects nothing in the repository reaches, and a read that names one by its id (a fetch's
// want, the git database API, a commit or blob page) is answered as if it had never been pushed.
// What a ref, a kept tip, a pull request or a made object is at is vouched for here; any other id
// goes to the engine with the check (engine.ts Readable), which looks it up in the last scan's
// reachable set and in the packs listed since: a lookup, never a walk, however long the history.
import type { Readable } from "@githost/engine/contract";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as PacksSql from "./packs-sql.ts";

/**
 * Whether a ref, a kept tip, a pull request or a made object is at `oid` itself. Not a kept tip being
 * removed (RefsSql.REMOVING_ROOTS): a commit made on it would hold what the removal is listing.
 */
function isOwn(context: Repo.Context, oid: Repo.Oid): boolean {
  return (
    ObjectsSql.isMade(context.sql, oid) ||
    PacksSql.isRoot(context.sql, [...RefsSql.ROOTS, ...PullsSql.ROOTS], oid)
  );
}

/**
 * The check for a read that named `ids`, or undefined when there's nothing to check: every one of
 * them is the repository's own. `always`: the check even then, for a read that finds ids of its
 * own (markdown's commit references).
 */
function readableFor(
  context: Repo.Context,
  ids: Iterable<string>,
  always = false,
): Readable | undefined {
  const asked = [...new Set([...ids].map((id) => id.toLowerCase()))];
  const own = new Set([
    ...ObjectsSql.selectMade(context.sql, asked),
    ...PacksSql.selectRootsAmong(
      context.sql,
      [...RefsSql.ROOTS, ...PullsSql.ROOTS],
      asked,
    ),
  ]);
  const named = asked.filter((id) => !own.has(id));
  if (named.length === 0 && !always) return undefined;
  return { ...PacksSql.selectReadable(context.sql), ids: named.sort() };
}

export { isOwn, readableFor };
