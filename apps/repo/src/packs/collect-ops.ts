// Collect (design/repo-packs.md, "Collect"): garbage packs leave R2 once their grace has passed. A
// repack's inputs, a rewrite's old pack, a refused job's output, a push never committed: each is a
// pack_garbage row, and every row arms the `collect` mark (PacksSql.insertGarbage), so none is left
// behind. packs/collect, must-not-be-lost, takes a page of at most COLLECT_PAGE keys past their
// grace (packs, and code search's superseded segments), deletes them through EngineService (one subrequest; in a fork network, the ledger's release
// first, as the purge does: a pack a fork still borrows stays until its last borrower lets go), and
// drops their rows once the delete answers. Then it arms itself for the next page, at once if one is
// due, else when the oldest garbage left comes of age. A failed step is retried, doubling from 2 s
// to 5 min, never thrown.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ForksSql from "../forks/forks-sql.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import * as GuardSql from "./guard-sql.ts";
import * as PacksSql from "./packs-sql.ts";

/** Keys one step deletes: EngineService's delete takes 1,000 (R2's deleteMany). */
const COLLECT_PAGE = 1_000;
const COLLECT_FIRST_MS = 2_000;
const COLLECT_MAX_MS = 5 * 60_000;

/** packs/collect: the collect mark is due. Its state is the mark and pack_garbage. */
interface PacksCollectMessage {
  readonly type: "packs/collect";
}

/**
 * Arm the mark for `at`, and its message for the same time: the mark may move later, and a message
 * that ran before it would find it not yet due and arm nothing, so the message keeps the mark's time
 * exactly (replace) rather than the earliest asked.
 */
function armAt(sql: SqlStorage, at: number): void {
  PacksSql.setWork(sql, "collect", at);
  QueueSql.replace<PacksCollectMessage>(
    sql,
    { type: "packs/collect" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** After a step: the next page's time, or the mark cleared when no garbage is left. */
function rearm(sql: SqlStorage, now: number): void {
  const oldest = PacksSql.selectGarbageOldest(sql);
  if (oldest === undefined) PacksSql.clearWork(sql, "collect");
  else armAt(sql, Math.max(now, oldest + PacksSql.COLLECT_GRACE_MS));
}

/** packs/collect: one page of garbage past its grace deleted from R2. Never throws. */
async function collect(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const page = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, "collect");
    if (due === undefined || due > now) return undefined;
    // An old pack was put back (the update's guard): nothing is deleted until a person restarts
    // clean-up, whose restart arms this again, but for a removal someone asks for.
    if (GuardSql.stopped(sql)) return undefined;
    // A deleted repository's purge removes its whole prefix.
    if (context.entity.state !== "live") {
      PacksSql.clearWork(sql, "collect");
      return undefined;
    }
    const keys = PacksSql.selectCollectable(
      sql,
      now - PacksSql.COLLECT_GRACE_MS,
      COLLECT_PAGE,
    );
    if (keys.length === 0) {
      rearm(sql, now);
      return undefined;
    }
    return keys;
  });
  if (page === undefined) return;
  const { repoId } = context.entity;
  const repo = storageKey(repoId);
  // Only this repository's own prefix is its to delete; a row naming another's is dropped. Its code
  // search segments (search-ops.ts) are its own alone: no fork borrows them.
  const own = page.filter((k) => k.startsWith(repo + "/"));
  const segments = page.filter((k) => k.startsWith(`search/${repo}/`));
  if (own.length + segments.length < page.length)
    console.warn(
      `packs: r${String(repoId)} collect: ${String(page.length - own.length - segments.length)} garbage keys outside its prefix dropped`,
    );
  try {
    const networkId = ForksSql.selectNetwork(sql);
    const deletable =
      networkId === undefined
        ? own
        : await context.ports.forks.release(networkId, repoId, own);
    const keys = [...deletable, ...segments];
    if (keys.length > 0) await context.ports.engine.deletePacks(repo, keys);
    context.storage.transactionSync(() => {
      PacksSql.deleteGarbage(sql, page);
      PacksSql.setCount(sql, "collect-failures", 0);
      rearm(sql, Date.now());
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.storage.transactionSync(() => {
      const failures = PacksSql.selectCount(sql, "collect-failures") + 1;
      PacksSql.setCount(sql, "collect-failures", failures);
      console.warn(
        `packs: r${String(repoId)} collect failed (${String(failures)}): ${message}`,
      );
      armAt(
        sql,
        Date.now() +
          Math.min(COLLECT_MAX_MS, COLLECT_FIRST_MS * 2 ** (failures - 1)),
      );
    });
  }
}

export type { PacksCollectMessage as CollectMessage };
export { COLLECT_PAGE, armAt, collect, rearm };
