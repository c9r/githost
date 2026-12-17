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
import { isStray } from "./plan.ts";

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

/**
 * The roots a clone may reach (program design/clone-carries.md, step 2): what the advertisement
 * shows (git-sql.ts selectAdvertised), every ref but review refs, and the heads of pull requests
 * whose head is here, but not one a removal let go of. Every other root only keeps what it reaches: kept tips, review refs, other
 * pulls' heads, bases and merge commits, the queue, open decisions, drafts, objects made through
 * the API. Reclaim copies
 * them first, so a root that's both is visible.
 */
// visibleAmong asks the same roots per id: a change here is a change there.
const visibleQueries = (repoId: number): readonly string[] => [
  "SELECT rowid AS k, oid FROM refs WHERE name NOT LIKE 'refs/reviews/%'",
  "SELECT rowid AS k, peeled AS oid FROM refs WHERE peeled IS NOT NULL AND name NOT LIKE 'refs/reviews/%'",
  `SELECT rowid AS k, head_oid AS oid FROM pulls WHERE head_repo_id = ${String(Math.trunc(repoId))} AND let_go_at IS NULL`,
];

/**
 * Of `oids`, the roots a clone may reach already (visibleQueries). What one reaches is in packs a
 * clone is given, or in a hidden pack marked since a ref came to reach into it: a ref write that
 * points only at them, or builds only on their trees and what it stores itself, takes no ref into
 * an unmarked hidden pack (Refs.Write.visibleOnly). One query.
 */
function visibleAmong(
  context: Repo.Context,
  oids: readonly string[],
): Set<string> {
  const asked = [...new Set(oids)];
  if (asked.length === 0) return new Set();
  // visibleQueries' roots, asked per id through refs_oid, refs_peeled and pulls_head_oid: a probe
  // each, so a ref write costs the tips it sets, never the repository's every ref.
  return new Set(
    context.sql
      .exec<{ oid: string }>(
        `SELECT j.value AS oid FROM json_each(?1) j WHERE
          EXISTS (SELECT 1 FROM refs WHERE oid = j.value AND name NOT LIKE 'refs/reviews/%')
          OR EXISTS (SELECT 1 FROM refs WHERE peeled = j.value AND name NOT LIKE 'refs/reviews/%')
          OR EXISTS (SELECT 1 FROM pulls WHERE head_oid = j.value AND head_repo_id = ?2 AND let_go_at IS NULL)`,
        JSON.stringify(asked),
        context.entity.repoId,
      )
      .toArray()
      .map((r) => r.oid),
  );
}

/**
 * The packs a read that names `ids` is granted: every listed pack but the hidden ones, which hold
 * only what no visible root reaches (clone-carries.md, step 2), unless the read may need one. A
 * grant's packs are what a cold engine downloads before it answers, so a hidden pack (a forced
 * rewrite's old history, for the restore window) costs every read that lists it.
 * The read may need a hidden pack when:
 * - a hidden pack is marked: a ref moved since the last scan, and may reach into it (a restore, a
 *   branch made at an old commit); or
 * - an id isn't a visible root's: a kept tip, a review ref, the queue, or a read by id, whose reach
 *   the Repo DO can't tell without a walk.
 * A push's own check never takes them (git-receive.ts), so no pushed ref reaches into one unmarked.
 */
function packsFor(
  context: Repo.Context,
  ids: Iterable<string>,
  packs: readonly PacksSql.Val[] = PacksSql.select(context.sql),
): readonly PacksSql.Val[] {
  if (!packs.some((p) => p.hidden)) return packs;
  if (packs.some((p) => p.hidden && isStray(p))) return packs;
  const asked = [...new Set([...ids].map((id) => id.toLowerCase()))];
  const visible = PacksSql.selectRootsAmong(
    context.sql,
    visibleQueries(context.entity.repoId),
    asked,
  );
  if (asked.some((id) => !visible.has(id))) return packs;
  return packs.filter((p) => !p.hidden);
}

/**
 * Of `packs`, those a code read fills only if it names an object the others lack (code.rs
 * view_for): the hidden packs packsFor leaves out when asked with no ids, so none while a hidden
 * pack is marked or stray. They hold only what no visible root reaches, and nothing visible comes
 * to depend on one unmarked (a push's check never takes them, a repack never merges one, and every
 * other ref write marks them `moved`), so an object in the others reaches only the others.
 */
function lazyFor(
  context: Repo.Context,
  packs: readonly PacksSql.Val[],
): readonly string[] {
  const filled = new Set(packsFor(context, [], packs).map((p) => p.key));
  return packs.filter((p) => !filled.has(p.key)).map((p) => p.key);
}

export { isOwn, lazyFor, packsFor, readableFor, visibleAmong, visibleQueries };
