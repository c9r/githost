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
//   and isn't tried again until HEAD's branch moves past the tip it failed at (failed_tip): a query
//   doesn't ask for it either. Each try is a whole fill of the repository's packs, 2 GiB and 40 s on
//   llvm, which every fetch then waited on, every five minutes (plat-git, 2026-12-17). Nothing here holds
//   a call inside a transaction.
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
/** Commits one step reads. */
const PAGE = 500;
/** A push's walk waits this long, so a burst of pushes walks once. */
const WALK_DELAY_MS = 10_000;
/** A query that finds the index behind asks for a walk at most this often. */
const ASK_MS = 10 * 60_000;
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

/** Whether a walk failed at HEAD's branch as it is: none is tried until it moves. */
function failedAt(sql: SqlStorage, tip: string | undefined): boolean {
  const { failedTip } = CommitsSql.selectWalk(sql);
  return failedTip !== null && failedTip === tip;
}

/** The step's plan, decided in one transaction: what to read, or nothing. */
type Plan = {
  readonly walkTip: string;
  readonly frontier: readonly string[];
  readonly hide: readonly string[];
};

/**
 * The walk in progress, or a new one toward `tip`; undefined when the index is at the tip, or a
 * step failed at it. A tip moved past a failure clears it, and the walk goes on from its place.
 */
function planOf(sql: SqlStorage, tip: string | undefined): Plan | undefined {
  const was = CommitsSql.selectWalk(sql);
  if (was.failedTip !== null && was.failedTip === tip) return undefined;
  const w = was.failedTip === null ? was : { ...was, failedTip: null };
  if (w !== was) CommitsSql.setWalk(sql, w);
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
 * branch, or a step failed at it: nothing. Never throws: a failed step records its tip (failedAt).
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
    const tip = context.storage.transactionSync(() => {
      const at = headTip(sql, context.entity.defaultBranch) ?? walkTip;
      CommitsSql.setWalk(sql, { ...CommitsSql.selectWalk(sql), failedTip: at });
      return at;
    });
    console.warn(
      `search: commit walk of r${String(context.entity.repoId)} failed: ${error instanceof Error ? error.message : String(error)}; not tried again until ${tip.slice(0, 12)} moves`,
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
        ? { indexedTip: walkTip, walkTip: null, frontier: [], failedTip: null }
        : { ...w, frontier: next },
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
  if (behind && !failedAt(sql, tip)) {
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

export { noteTip, search, walk };
