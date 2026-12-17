// The facts aspect's ops (search-ranking.md, "Writes"): the Tenant's public repositories' search
// facts, written to the fact store it records, from its own queue. Ingest marks a repository when
// a repo event changes what search shows (its name, visibility, description, branch, push, or its
// listing), and marks all an owner's repositories to rewrite when its account arrives, is renamed or
// goes. facts/write forgets what's gone or rewritten (FactsD1.forgetFacts, 1), then sends a page of
// marks as one coalesced batch (FactsD1.indexFacts, 1). Each row carries its Repo stream's version (epoch
// and seq), so the store keeps the newest whatever order writes land in, across a transfer too.
//
// A Tenant records its store at its first write and keeps it: today the one store, `facts`
// (NEW_STORE). The first write also starts the backfill, which marks every repository this Tenant
// lists a page at a time, so the ones from before the writer get rows. Its marks rewrite (forget,
// then index), so running it again rebuilds the Tenant's rows even at the versions already written.
import type { SqlStorage } from "@cloudflare/workers-types";
import { reads, type Writer } from "@githost/directory/d1";
import * as FactsD1 from "@githost/directory/facts";
import { factStoresOf } from "../../fact-stores.ts";
import { FACTS_MIGRATIONS } from "@githost/directory/schema";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as IngestSql from "../ingest/ingest-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as FactsSql from "./facts-sql.ts";

/** Repositories one facts/write sends (indexFacts takes them in one statement each way). */
const FACTS_PAGE = 100;
/** Repositories one backfill step marks. */
const BACKFILL_PAGE = 200;
/** The store a Tenant records at its first write: the one taking new Tenants. */
const NEW_STORE = 0;
/** Search facts yield to every other piece of the Tenant's queued work: they're the least urgent. */
const FACTS_PRIORITY = Queue.PRIORITY_BACKGROUND + 1;
/** How long a mark waits for others before its write: a burst of changes goes in one batch. */
const COALESCE_MS = 2_000;
/** A seq's room in a version: epoch × 2³² + seq stays a safe integer to epoch 2²⁰. */
const EPOCH_SHIFT = 2 ** 32;

/** The repo events that change what search shows of a repository. */
const SEARCHED: ReadonlySet<string> = new Set([
  "repo/created",
  "repo/renamed",
  "repo/visibility",
  "repo/facts",
  "repo/deleted",
  "repo/removed",
]);

/** The account events that change what search shows of the account's repositories. */
const OWNER_EVENTS: ReadonlySet<string> = new Set([
  "account/created",
  "account/renamed",
  "account/deleted",
]);

/** A repository's version: its stream's epoch and the seq applied, rising across a transfer. */
function versionOf(epoch: number, seq: number): number {
  return epoch * EPOCH_SHIFT + seq;
}

/** Queue facts/write for `at` unless one is; in the caller's transaction. */
function queueWrite(sql: SqlStorage, at: number): void {
  if (FactsSql.selectState(sql).queued) return;
  FactsSql.setQueued(sql, true);
  QueueSql.enqueue(
    sql,
    { type: "facts/write" },
    { priority: FACTS_PRIORITY, scheduled: at },
  );
}

/**
 * At a wake: a Tenant that has written, with a backfill pending and no write queued (a migration
 * restarts one, as tenant-facts 0002 does), gets its write now, so its rows fill without waiting
 * for its next change. A fetch or an alarm arms the alarm after.
 */
function resume(context: Tenant.Context, now: number): void {
  const state = FactsSql.selectState(context.sql);
  if (state.store !== null && state.backfillAfter !== null)
    queueWrite(context.sql, now);
}

/**
 * Ingest applied `type` at `seq` of repository `repoId`'s stream (epoch `epoch`): mark it when
 * search shows the change. In ingest's transaction.
 */
function changed(
  context: Tenant.Context,
  type: string,
  repoId: number,
  epoch: number,
  seq: number,
  now: number,
): void {
  if (!SEARCHED.has(type)) return;
  FactsSql.markChanged(context.sql, repoId, versionOf(epoch, seq));
  queueWrite(context.sql, now + COALESCE_MS);
}

/**
 * Ingest applied an owner's account/created, renamed or deleted: its repositories here are
 * written afresh, since no repository version records an owner's login (a row sent before its
 * owner arrived was forgotten; a renamed owner's rows hold the old login). In ingest's transaction.
 */
function ownerChanged(
  context: Tenant.Context,
  type: string,
  accountId: number,
  now: number,
): void {
  if (!OWNER_EVENTS.has(type)) return;
  if (FactsSql.markOwned(context.sql, accountId, EPOCH_SHIFT) > 0)
    queueWrite(context.sql, now + COALESCE_MS);
}

/** The fact store `store`'s writer: only the one store exists today. */
function writerOf(env: Tenant.Context["env"], store: number): Writer {
  return {
    reads: reads(factStoresOf(env).store(store)),
    expected: FACTS_MIGRATIONS.length,
  };
}

/**
 * One facts/write: the store recorded (and the backfill started) at the first; a backfill page
 * marked if one runs; then a page of marks sent (≤ 2 subrequests: the forgotten, then the indexed)
 * and cleared unless they changed again meanwhile. A public row to rewrite is forgotten and then
 * indexed afresh; a private one carries no names to refresh. A private repository's name and owner
 * are never sent: its row stays only as the mark that stops an older publicize. Throws on a failed
 * write, and the drain tries again; what's left queues the next.
 */
async function write(context: Tenant.Context): Promise<void> {
  const { sql } = context;
  const tenant = context.entity.tenantId;
  context.storage.transactionSync(() => {
    FactsSql.recordStore(sql, NEW_STORE);
    const { backfillAfter } = FactsSql.selectState(sql);
    if (backfillAfter === null) return;
    const ids = FactsSql.repoIdsAfter(sql, backfillAfter, BACKFILL_PAGE);
    for (const repoId of ids) {
      const s = IngestSql.selectStream(sql, { kind: "repo", id: repoId });
      FactsSql.markRewrite(sql, repoId, versionOf(s.epoch, s.ackedSeq));
    }
    FactsSql.setBackfill(
      sql,
      ids.length < BACKFILL_PAGE ? null : (ids.at(-1) ?? null),
    );
  });
  const { store } = FactsSql.selectState(sql);
  const page = FactsSql.pageChanged(sql, FACTS_PAGE);
  const facts: FactsD1.RepoFacts[] = [];
  const gone: number[] = [];
  for (const change of page) {
    const repo = DirectorySql.selectRepoFull(sql, change.repoId);
    const owner =
      repo === undefined
        ? undefined
        : DirectorySql.selectAccount(sql, repo.ownerId);
    if (repo === undefined || owner === undefined) {
      gone.push(change.repoId);
      continue;
    }
    const isPublic = repo.visibility === "public";
    if (isPublic && change.rewrite === 1) gone.push(change.repoId);
    facts.push({
      id: repo.repoId,
      tenant,
      owner: isPublic ? owner.login : "",
      name: isPublic ? repo.name : "",
      createdAt: repo.createdAt,
      stateV: change.version,
      visSeq: change.version,
      public: isPublic,
      description: isPublic ? (repo.description ?? undefined) : undefined,
      defaultBranch: isPublic ? (repo.defaultBranch ?? undefined) : undefined,
      pushedAt: isPublic && repo.pushedAt > 0 ? repo.pushedAt : undefined,
      // What a search result shows beyond the text, as the Tenant's own entry has it (directory-ops).
      entry: isPublic
        ? {
            ownerId: repo.ownerId,
            parentId: repo.parentId,
            updatedAt: repo.updatedAt,
            lastPush:
              repo.lastPushRef === null
                ? null
                : { accountId: repo.lastPushId, ref: repo.lastPushRef },
            refs: repo.refs,
            openPulls: repo.openPulls,
            archived: repo.archived === 1,
          }
        : undefined,
    });
  }
  if (page.length > 0 && store !== null) {
    const w = writerOf(context.env, store);
    await FactsD1.forgetFacts(w, tenant, gone);
    await FactsD1.indexFacts(w, facts);
  }
  context.storage.transactionSync(() => {
    FactsSql.clearChanged(sql, page);
    FactsSql.setQueued(sql, false);
    // More to send goes on at once; what changed meanwhile waits its window.
    const at = Date.now();
    if (
      FactsSql.selectState(sql).backfillAfter !== null ||
      page.length === FACTS_PAGE
    )
      queueWrite(sql, at);
    else if (FactsSql.pageChanged(sql, 1).length > 0)
      queueWrite(sql, at + COALESCE_MS);
  });
}

export { FACTS_PAGE, changed, ownerChanged, resume, versionOf, write };
