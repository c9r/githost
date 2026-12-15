// The orphan sweep (the gateway's orphanPage, ported): a pack under the repository's prefix that no
// row names, older than ORPHAN_AGE_MS, is one a Container job stored and repo never listed, and it
// goes to pack_garbage, so collect deletes it (through the network's ledger in a fork network,
// which keeps any key a fork holds).
//
// Every other writer names its key before it stores: a push's receive, a job's output (pack_jobs),
// a rewrite's key while it collects again. What a job stores beyond what it was given is named only
// by its report: a rewrite's extras. A job whose report never came (lost, or past its deadline), or
// whose start answered with an error after the engine took it, can leave those, and nothing else
// would ever delete them.
//
// So each job start marks a pass due (noteWriter) two ages on, when what it stored is past the age:
// packs/orphans then lists one page (≤ 1,000 keys) a step, one subrequest (EngineService list),
// pages on at once, and ends at the last page. A job started while a pass was due marks the next, so
// a busy repository lists its packs once per two ages at most.
import type { ListPage } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import * as PacksSql from "./packs-sql.ts";

/**
 * How old an unnamed pack must be to be an orphan: well past any job's deadline (JOB_DEADLINE_MS)
 * and any push still on its way to the list (the gateway's ORPHAN_AGE_MS).
 */
const ORPHAN_AGE_MS = 24 * 3600_000;

/** After a failed list, the step is tried again this much later. */
const ORPHAN_RETRY_MS = 5 * 60_000;

/** packs/orphans: a page of the sweep is due. Its state is the `orphans` mark and its cursor. */
interface PacksOrphansMessage {
  readonly type: "packs/orphans";
}

/** Arm the `orphans` mark for `at`, with its message (an earlier message finds it not yet due). */
function armAt(sql: SqlStorage, at: number): void {
  PacksSql.setWork(sql, "orphans", at);
  QueueSql.enqueue<PacksOrphansMessage>(
    sql,
    { type: "packs/orphans" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * A job that may store a pack before any row names it is starting, in the caller's transaction: a
 * pass is due two ages on, unless one is due already, when the pass under way marks the next.
 */
function noteWriter(sql: SqlStorage, now: number): void {
  const at = now + 2 * ORPHAN_AGE_MS;
  if (PacksSql.markWork(sql, "orphans", at))
    QueueSql.enqueue<PacksOrphansMessage>(
      sql,
      { type: "packs/orphans" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
    );
  else PacksSql.setWork(sql, "orphans-last", now);
}

/** A pack's key under `repo`'s prefix, as a job stores one (`<repo>/<id>.pack`). */
function isPackOf(repo: string, key: string): boolean {
  return (
    key.startsWith(repo + "/") &&
    /^[A-Za-z0-9-]+\.pack$/.test(key.slice(repo.length + 1))
  );
}

/** packs/orphans: one page of the sweep. Never throws: a failed list is tried again later. */
async function sweep(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const step = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, "orphans");
    if (due === undefined || due > now) return undefined;
    // A deleted repository's purge removes its whole prefix.
    if (context.entity.state !== "live") {
      PacksSql.clearWork(sql, "orphans");
      return undefined;
    }
    return { from: PacksSql.selectWorkCursor(sql, "orphans") };
  });
  if (step === undefined) return;
  const repo = storageKey(context.entity.repoId);
  let page: ListPage;
  try {
    page = await context.ports.engine.listPacks(repo, step.from);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`packs: ${repo} orphan sweep failed: ${message}`);
    context.storage.transactionSync(() => {
      armAt(sql, Date.now() + ORPHAN_RETRY_MS);
    });
    return;
  }
  const { objects, cursor: next } = page;
  context.storage.transactionSync(() => {
    const at = Date.now();
    const old = at - ORPHAN_AGE_MS;
    // The rewrite to collect again keeps its key and its extras so far, stored, for its next start.
    const collect = PacksSql.selectCollect(sql);
    const kept = new Set(
      collect === undefined ? [] : [collect.key, ...collect.extras],
    );
    const aged = objects
      .filter((o) => o.uploaded < old && isPackOf(repo, o.key))
      .map((o) => o.key)
      .filter((k) => !kept.has(k));
    const named = PacksSql.selectNamed(sql, aged);
    const orphans = aged.filter((k) => !named.has(k));
    // Already past the grace: nothing has read it for a day, so the next collect takes it.
    for (const k of orphans)
      PacksSql.insertGarbage(
        sql,
        k,
        "an orphan: stored, never listed",
        at - PacksSql.COLLECT_GRACE_MS,
      );
    if (orphans.length > 0)
      console.log(
        `packs: ${repo} orphan sweep: ${String(orphans.length)} unlisted packs to collect (${orphans.slice(0, 3).join(", ")}${orphans.length > 3 ? ", …" : ""})`,
      );
    if (next !== null) {
      PacksSql.setWorkCursor(sql, "orphans", next);
      armAt(sql, at);
      return;
    }
    // The pass is done. A job started since it was marked may have stored a pack too young for it.
    PacksSql.setWorkCursor(sql, "orphans", null);
    const last = PacksSql.selectWork(sql, "orphans-last");
    PacksSql.clearWork(sql, "orphans-last");
    if (last !== undefined) armAt(sql, last + 2 * ORPHAN_AGE_MS);
    else PacksSql.clearWork(sql, "orphans");
  });
}

export type { PacksOrphansMessage as OrphansMessage };
export { ORPHAN_AGE_MS, noteWriter, sweep };
