// Commit search's index (main's search/consumer.ts commit walk and search/repo.ts addCommitPage, on
// the Repo's own queue): HEAD's branch's history in commit_index, read from git a page at a time.
//
// - A walk is wanted (pack_work's `commits` mark) when a push moves HEAD's branch (noteTip, in the
//   push's transaction, WALK_DELAY_MS on, so a burst of pushes walks once), and when a query finds
//   the index behind (ask, at most once per ASK_MS).
// - packs/commits takes one step: one engine `log` call for at most PAGE commits newest first, from
//   the walk's frontier, hiding what's already indexed. The commits it adds join the index, and the
//   frontier becomes the old one plus their parents, less everything indexed. So a step costs one
//   page however deep the history, and indexing N commits takes N/PAGE steps.
// - The indexed commits are closed under ancestry once a walk ends, so hiding the indexed tip hides
//   them all, and a push walks only its new commits. A force push walks the new tip down to what it
//   shares with the index; commits that left the branch stay searchable, as main's did.
// - A step that fails (the engine's log can't page it, a timeout, an engine away) keeps its place
//   and isn't tried again for RETRY_MS by failures in a row, 1 h, 6 h, then each 24 h, whatever pushes
//   or queries come meanwhile: each try fills the repository's packs whole, 2 GiB and 40 s on llvm,
//   whose log can't page at any tip, and a busy repository's pushes would start one each. A transient
//   failure heals within the hour; a hard one costs a fill a day (plat-git, 2026-12-17). Nothing here
//   holds a call inside a transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeActions, CodeEngineCommit } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantFor } from "../git/git-fetch.ts";
import { lazyFor } from "../packs/readable-ops.ts";
import type { CommitsMessage } from "../packs/jobs.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as CommitsSql from "./commits-sql.ts";
import { parseCommitQuery } from "./commits-query.ts";

/** pack_work's mark for a wanted walk step. */
const COMMITS = "commits";
/**
 * Commits one step reads: a step of the longest messages took 558 ms at 500 (commit-search.test.ts,
 * on GitHub), and a step is held to a fraction of a second (MECHANISMS.md §5).
 */
const PAGE = 250;
/**
 * The rows one step may read and write, as the row meter counts them (packs-actor's packs/commits
 * ceiling): a fixed part (the walk's row, pack_work's mark, the queue's) and a part for each commit it
 * adds, up to PAGE: its commit_index row, that table's three indexes, and full-text search's rows
 * for its message, which grow with the message, to MAX_MESSAGE. How many commits a step adds is how
 * many landed since the last (pushes inside WALK_DELAY_MS walk once), so a ceiling read off one run
 * holds only until a slower machine batches one more push: the step is priced per commit instead.
 * The per-commit part is the worst case (commit-search.test.ts: a page of messages of MAX_MESSAGE
 * distinct words, into an index already a page deep): the cursors count about 4 read and 5 written a
 * commit (its row and commit_index's three indexes), and full-text search writes its shadow tables
 * beneath the statement, where no cursor counts them, 10.7 more at 64,000-byte pages
 * (0004-commits-pages.sql; 57 at FTS5's default): 3,927 written in a step of 250, about 15.7 a
 * commit. Priced with them, whether billed or not, and a little room (MECHANISMS.md §5, rule 1).
 */
const STEP_ROWS = { read: 60, written: 40 };
const COMMIT_ROWS = { read: 5, written: 17 };
const WALK_ROWS = {
  read: STEP_ROWS.read + PAGE * COMMIT_ROWS.read,
  written: STEP_ROWS.written + PAGE * COMMIT_ROWS.written,
};
/** A push's walk waits this long, so a burst of pushes walks once. */
const WALK_DELAY_MS = 10_000;
/** A query that finds the index behind asks for a walk at most this often. */
const ASK_MS = 10 * 60_000;
/** After the nth failure in a row, no step for RETRY_MS[n - 1], or RETRY_LAST_MS past them. */
const RETRY_MS: readonly number[] = [60 * 60_000, 6 * 60 * 60_000];
const RETRY_LAST_MS = 24 * 60 * 60_000;
/** As GitHub: only the first 1,000 results of a search are available. */
const MAX_RESULTS = 1000;
const PER_PAGE = 30;
const MAX_PER_PAGE = 100;

/** HEAD's branch's commit, or undefined when there are no branches. */
function headTip(sql: SqlStorage, defaultBranch: string): string | undefined {
  const head = RefsSql.selectHead(sql, defaultBranch);
  return head === undefined ? undefined : RefsSql.select(sql, head)?.oid;
}

/** Want a step by `at`, and send packs/commits for it, unless one is wanted sooner. */
function mark(sql: SqlStorage, at: number): void {
  const due = PacksSql.selectWork(sql, COMMITS);
  if (due !== undefined && due <= at) return;
  PacksSql.setWork(sql, COMMITS, at);
  stepAt(sql, at);
}

/** Have a packs/commits run by `at`: one brought forward that ran too early comes back by this. */
function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<CommitsMessage>(
    sql,
    { type: "packs/commits" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** A push moved HEAD's branch: a walk, a little later. In the push's transaction. */
function noteTip(sql: SqlStorage, now: number): void {
  mark(sql, now + WALK_DELAY_MS);
}

/** Whether the index is behind HEAD's branch: a walk in progress, or a tip it hasn't reached. */
function behindOf(sql: SqlStorage, tip: string | undefined): boolean {
  const w = CommitsSql.selectWalk(sql);
  return w.walkTip !== null || (tip !== undefined && tip !== w.indexedTip);
}

/** When a step may be tried after `failures` in a row, from `now`. */
function retryAfter(failures: number, now: number): number {
  return now + (RETRY_MS[failures - 1] ?? RETRY_LAST_MS);
}

/** The step's plan, decided in one transaction: what to read, or nothing. */
type Plan = {
  readonly walkTip: string;
  readonly frontier: readonly string[];
  readonly hide: readonly string[];
};

/** The walk in progress, or a new one toward `tip`; undefined when the index is at the tip. */
function planOf(sql: SqlStorage, tip: string | undefined): Plan | undefined {
  const w = CommitsSql.selectWalk(sql);
  const hide = w.indexedTip === null ? [] : [w.indexedTip];
  if (w.walkTip !== null)
    return { walkTip: w.walkTip, frontier: w.frontier, hide };
  if (tip === undefined || tip === w.indexedTip) return undefined;
  const fresh: CommitsSql.Walk = { ...w, walkTip: tip, frontier: [tip] };
  CommitsSql.setWalk(sql, fresh);
  return { walkTip: tip, frontier: fresh.frontier, hide };
}

/**
 * packs/commits: one step of the walk, one engine call. Nothing due yet, or the index at HEAD's
 * branch: nothing; a step due before a failure's retryAt is put off to it. Never throws: a failed
 * step is put off by RETRY_MS.
 */
async function walk(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const plan = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, COMMITS);
    if (due === undefined || context.entity.state !== "live") return undefined;
    if (due > now) {
      stepAt(sql, due);
      return undefined;
    }
    PacksSql.clearWork(sql, COMMITS);
    const { retryAt } = CommitsSql.selectWalk(sql);
    if (retryAt !== undefined && retryAt > now) {
      mark(sql, retryAt);
      return undefined;
    }
    return {
      plan: planOf(sql, headTip(sql, context.entity.defaultBranch)),
      packs: PacksSql.select(sql),
    };
  });
  if (plan?.plan === undefined) return;
  const { walkTip, frontier, hide } = plan.plan;
  let commits: CodeEngineCommit[];
  try {
    const answer = await context.ports.engine.code<CodeEngineCommit[]>(
      {
        ...(await grantFor(context, "code", null, plan.packs)),
        lazy: lazyFor(context, plan.packs),
      },
      "log",
      { start: [...frontier], hide: [...hide], limit: PAGE, after: null },
    );
    if (!answer.ok)
      throw new Error("the engine's log answered " + String(answer.status));
    commits = answer.value;
  } catch (error) {
    const failed = Date.now();
    const w = context.storage.transactionSync(() => {
      const was = CommitsSql.selectWalk(sql);
      const failures = was.failures + 1;
      const next = { ...was, failures, retryAt: retryAfter(failures, failed) };
      CommitsSql.setWalk(sql, next);
      mark(sql, next.retryAt);
      return next;
    });
    console.warn(
      `search: commit walk of r${String(context.entity.repoId)} failed (${String(w.failures)} in a row): ${error instanceof Error ? error.message : String(error)}; tried again in ${String(Math.round((w.retryAt - failed) / 3_600_000))} h`,
    );
    return;
  }
  context.storage.transactionSync(() => {
    const w = CommitsSql.selectWalk(sql);
    // Another step moved the walk meanwhile: it carries on from there.
    if (w.walkTip !== walkTip) return;
    const added = CommitsSql.insertCommits(sql, commits);
    const candidates = [
      ...new Set([...w.frontier, ...added.flatMap((c) => c.parents)]),
    ];
    const indexed = CommitsSql.selectIndexed(sql, candidates);
    const next = candidates.filter((o) => !indexed.has(o));
    // A page that added nothing leaves nothing it could read: the walk is as done as it can be.
    const done = next.length === 0 || added.length === 0;
    CommitsSql.setWalk(
      sql,
      done
        ? {
            indexedTip: walkTip,
            walkTip: null,
            frontier: [],
            failures: 0,
            retryAt: undefined,
          }
        : { ...w, frontier: next, failures: 0, retryAt: undefined },
    );
    const tip = headTip(sql, context.entity.defaultBranch);
    if (!done || (tip !== undefined && tip !== walkTip)) mark(sql, Date.now());
  });
}

type SearchParams = CodeActions["searchCommits"]["params"];
type SearchAnswer = CodeActions["searchCommits"]["answer"];

/**
 * Commit search over the index: a page, how many match (to MAX_RESULTS), and whether the index is
 * behind (asking for a walk, at most once per ASK_MS). A query it can't read, or a page past the
 * first MAX_RESULTS, is the caller's 422 (`{ invalid }`). In the caller's transaction.
 */
function search(
  context: Repo.Context,
  p: SearchParams,
  now: number,
): SearchAnswer | { readonly invalid: string } {
  const parsed = parseCommitQuery(p.q);
  if (!parsed.ok) return { invalid: parsed.message };
  const page = p.page ?? 1;
  const per = Math.min(p.per_page ?? PER_PAGE, MAX_PER_PAGE);
  if ((page - 1) * per >= MAX_RESULTS)
    return {
      invalid: `only the first ${String(MAX_RESULTS)} search results are available`,
    };
  const { sql } = context;
  const tip = headTip(sql, context.entity.defaultBranch);
  const behind = behindOf(sql, tip);
  const { retryAt } = CommitsSql.selectWalk(sql);
  if (behind && (retryAt === undefined || retryAt <= now)) {
    // No step wanted, or one long overdue (its message dropped): send one now.
    const due = PacksSql.selectWork(sql, COMMITS);
    if (due === undefined || due + ASK_MS <= now) {
      PacksSql.clearWork(sql, COMMITS);
      mark(sql, now);
    }
  }
  const found = CommitsSql.searchCommits(
    sql,
    parsed.query,
    p.sort ?? null,
    p.order ?? "desc",
    (page - 1) * per,
    per,
    MAX_RESULTS,
  );
  return {
    total_count: found.total,
    incomplete_results: behind,
    items: found.items,
    indexed: CommitsSql.selectWalk(sql).indexedTip,
  };
}

export { PAGE, WALK_ROWS, noteTip, search, walk };
