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
// Code search's index builds are the same: a build stores its new segments (`search/<repo>/<name>.seg`)
// before its report names them, and a build whose report never came leaves them in no manifest.
//
// So each job start marks a pass due (noteWriter) two ages on, when what it stored is past the age:
// packs/orphans then lists one page (≤ 1,000 keys) a step, one subrequest (EngineService list),
// pages on at once, and ends at the last page; then the same over the search segments (the
// `orphans-search` mark, its own cursor). A job started while a pass was due marks the next, so a
// busy repository lists its packs and segments once per two ages at most. A segment is named by the
// manifest or a garbage row; a build still running can't own one past the age, since the age is
// well past a job's deadline and its swap follows its report at once.
import type { ListPage } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import * as SearchSql from "../search/search-sql.ts";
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

/**
 * Arm the mark for `at`, and its message for the same time: the mark may move later, and a message
 * that ran before it would find it not yet due and arm nothing, so the message keeps the mark's time
 * exactly (replace) rather than the earliest asked.
 */
function armAt(sql: SqlStorage, at: number): void {
  PacksSql.setWork(sql, "orphans", at);
  QueueSql.replace<PacksOrphansMessage>(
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

/**
 * A pack's key under `repo`'s prefix, as a job stores one (`<repo>/<id>.pack`), or a part of a cover
 * built as a flight (`<repo>/cover-<id>/<n>`).
 */
function isPackOf(repo: string, key: string): boolean {
  if (!key.startsWith(repo + "/")) return false;
  const rest = key.slice(repo.length + 1);
  return /^[A-Za-z0-9-]+\.pack$/.test(rest) || COVER_PART.test(rest);
}

/** A cover part's name below the repository's prefix: the cover's own name, then the part's index. */
const COVER_PART = /^(cover-[A-Za-z0-9-]+)\/[0-9]+$/;

/**
 * The cover a part belongs to (`<repo>/cover-<id>`), which is the key its row and its listing name,
 * or undefined for a key that isn't a part.
 */
function coverOfPart(repo: string, key: string): string | undefined {
  if (!key.startsWith(repo + "/")) return undefined;
  const name = COVER_PART.exec(key.slice(repo.length + 1))?.[1];
  return name === undefined ? undefined : `${repo}/${name}`;
}

/** A code search segment's key under `repo`'s prefix, as an index build stores one. */
function isSegmentOf(repo: string, key: string): boolean {
  const own = `search/${repo}/`;
  return (
    key.startsWith(own) && /^[A-Za-z0-9-]+\.seg$/.test(key.slice(own.length))
  );
}

/** The mark the pass over the search segments keeps while it runs, with its own cursor. */
const SEARCH = "orphans-search";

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
      PacksSql.clearWork(sql, SEARCH);
      return undefined;
    }
    const searching = PacksSql.selectWork(sql, SEARCH) !== undefined;
    return {
      searching,
      from: PacksSql.selectWorkCursor(sql, searching ? SEARCH : "orphans"),
    };
  });
  if (step === undefined) return;
  const { searching } = step;
  const repo = storageKey(context.entity.repoId);
  let page: ListPage;
  try {
    page = searching
      ? await context.ports.engine.listPacks(repo, step.from, "search")
      : await context.ports.engine.listPacks(repo, step.from);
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
      searching
        ? SearchSql.select(sql).segments.map((x) => x.key)
        : collect === undefined
          ? []
          : [collect.key, ...collect.extras],
    );
    const aged = objects
      .filter(
        (o) =>
          o.uploaded < old &&
          (searching ? isSegmentOf(repo, o.key) : isPackOf(repo, o.key)),
      )
      .map((o) => o.key)
      .filter((k) => !kept.has(k));
    // A cover's part is named by its cover: its row, a listing or the garbage keep the prefix.
    const covers = new Map<string, string>();
    for (const k of aged) {
      const cover = coverOfPart(repo, k);
      if (cover !== undefined) covers.set(k, cover);
    }
    const named = PacksSql.selectNamed(sql, [
      ...aged,
      ...new Set(covers.values()),
    ]);
    const orphans = aged.filter((k) => {
      if (named.has(k)) return false;
      const cover = covers.get(k);
      return cover === undefined || !named.has(cover);
    });
    // Already past the grace: nothing has read it for a day, so the next collect takes it.
    for (const k of orphans)
      PacksSql.insertGarbage(
        sql,
        k,
        searching
          ? "an orphan: a segment no manifest names"
          : "an orphan: stored, never listed",
        at - PacksSql.COLLECT_GRACE_MS,
      );
    if (orphans.length > 0)
      console.log(
        `packs: ${repo} orphan sweep: ${String(orphans.length)} unlisted ${searching ? "segments" : "packs"} to collect (${orphans.slice(0, 3).join(", ")}${orphans.length > 3 ? ", …" : ""})`,
      );
    if (next !== null) {
      PacksSql.setWorkCursor(sql, searching ? SEARCH : "orphans", next);
      armAt(sql, at);
      return;
    }
    if (!searching) {
      // The packs are done: the search segments next, from their first page.
      PacksSql.setWorkCursor(sql, "orphans", null);
      PacksSql.setWork(sql, SEARCH, at);
      PacksSql.setWorkCursor(sql, SEARCH, null);
      armAt(sql, at);
      return;
    }
    // The pass is done. A job started since it was marked may have stored a pack too young for it.
    PacksSql.clearWork(sql, SEARCH);
    PacksSql.setWorkCursor(sql, SEARCH, null);
    const last = PacksSql.selectWork(sql, "orphans-last");
    PacksSql.clearWork(sql, "orphans-last");
    if (last !== undefined) armAt(sql, last + 2 * ORPHAN_AGE_MS);
    else PacksSql.clearWork(sql, "orphans");
  });
}

export type { PacksOrphansMessage as OrphansMessage };
export { ORPHAN_AGE_MS, noteWriter, sweep };
