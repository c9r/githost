// The overlap aspect's ops (program notebooks/overlap.md, witnessed.md; the gateway's
// overlap/store.ts): two agents changing one file learn of each other at push, before either opens
// a pull request.
//
// - The index holds active work only: branches here other than the default (the merge queue's
//   groups aside) and refs/pull/<n>/head. A ref update (RefsOps.apply, inside its transaction)
//   writes one pending row and arms overlap/fold; a deleted branch's rows go at once.
// - overlap/fold folds ≤ STEP_ROWS pushes: their paths join the ref's rows (≤ REF_PATHS), the ones
//   set back to the default branch leave, and each other ref that now shares paths it didn't when
//   last told is told of, once: the agents on both sides get a notice on the outbox (people see it
//   on the pull request page). Two refs that are one line of work (one is the other's pull
//   request's base) are never an overlap.
// - Once a pull request exists, its head's paths are what it changes against its base: merge/compute
//   asks the engine for them in the call it makes anyway (+0), and `measured` replaces the rows. A
//   push of the measured commit folded later adds nothing the measure left out.
// - A pull request closed or merged forgets its head's rows (IssuesOps.setState); a branch with no
//   push for STALE_MS is swept, a page at a time.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as Overlap from "./overlap.ts";
import * as OverlapSql from "./overlap-sql.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
const PULL_REF = /^refs\/pull\/(\d+)\/head$/;
/** Pushes one fold step takes. */
const STEP_ROWS = 4;
/** Rows a fold reads to find the other refs on its paths. */
const LOOKUP_ROWS = 200;
/** Shared paths read per other ref. */
const SHARED_ROWS = 200;
/** Other refs checked for one line of work per question; past it, a ref counts as separate work. */
const LINE_REFS = 50;
/** Refs one sweep step forgets (each ≤ REF_PATHS rows). */
const STALE_REFS = 20;

type Context = Repo.Context;

const pullOfRef = (ref: string): number | undefined => {
  const m = PULL_REF.exec(ref);
  return m === null ? undefined : Number(m[1]);
};

/** A ref as a person types it: a branch's name, else the whole ref. */
const shortRef = (ref: string): string =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;

/** A ref as the API names it: a full ref, or a branch's name. */
function fullRef(r: string): string {
  return r.startsWith("refs/") ? r : HEADS + r;
}

/** Active work the index takes: a branch here other than the default and the queue's, or a pull's head ref. */
function indexed(context: Context, ref: string): boolean {
  if (PULL_REF.test(ref)) return true;
  return (
    ref.startsWith(HEADS) &&
    ref !== HEADS + context.entity.defaultBranch &&
    !ref.startsWith(QUEUE_REFS)
  );
}

/** A pull request's own ref: its branch when its head is here, else refs/pull/<n>/head. */
function ownRefOf(context: Context, row: PullsSql.PullRow): string {
  return row.headRepoId === context.entity.repoId
    ? HEADS + row.headRef
    : "refs/pull/" + String(row.number) + "/head";
}

const isOpen = (context: Context, number: number): boolean =>
  IssuesSql.selectRow(context.sql, number)?.state === "open";

/** A ref's open pull request here: refs/pull/<n>/head's own, or the newest from the branch. One indexed read. */
function prOf(context: Context, ref: string): number | null {
  const n = pullOfRef(ref);
  if (n !== undefined) return n;
  if (!ref.startsWith(HEADS)) return null;
  const open = PullsSql.selectOpenPullsWithHead(
    context.sql,
    context.entity.repoId,
    ref.slice(HEADS.length),
    10,
  );
  return open.at(-1) ?? null;
}

/** The base refs of `ref`'s open pull requests here. At most two indexed reads. */
function basesOf(context: Context, ref: string): string[] {
  const n = pullOfRef(ref);
  const numbers =
    n !== undefined
      ? isOpen(context, n)
        ? [n]
        : []
      : ref.startsWith(HEADS)
        ? PullsSql.selectOpenPullsWithHead(
            context.sql,
            context.entity.repoId,
            ref.slice(HEADS.length),
            10,
          )
        : [];
  return numbers.flatMap((k) => {
    const row = PullsSql.selectRow(context.sql, k);
    return row === undefined ? [] : [HEADS + row.baseRef];
  });
}

/**
 * Whether another ref is one line of work with `ref` rather than separate work: one is the base of
 * the other's open pull request, so their shared paths are the work building on itself. Cached per
 * question; at most LINE_REFS other refs are looked up.
 */
function lineOf(context: Context, ref: string): (other: string) => boolean {
  const mine = new Set(basesOf(context, ref));
  const seen = new Map<string, boolean>();
  return (other) => {
    if (mine.has(other)) return true;
    let v = seen.get(other);
    if (v === undefined) {
      v = seen.size < LINE_REFS && basesOf(context, other).includes(ref);
      seen.set(other, v);
    }
    return v;
  };
}

/** Still active work: the branch exists, or the pull request is open. */
function live(context: Context, ref: string): boolean {
  const n = pullOfRef(ref);
  if (n !== undefined) return isOpen(context, n);
  return RefsSql.select(context.sql, ref) !== undefined;
}

function enqueue(
  context: Context,
  type: "overlap/fold" | "overlap/sweep",
  at?: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type },
    at === undefined
      ? { priority: Queue.PRIORITY_BACKGROUND }
      : { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * A ref moved (RefsOps.apply, inside its transaction). An indexed ref deleted forgets its rows
 * (≤ REF_PATHS); one that moved writes one pending row and arms overlap/fold. O(1) otherwise.
 */
function refMoved(
  access: Repo.ContextAccess,
  write: Refs.Write,
  command: Refs.Command,
  now: number,
): void {
  const { context } = access;
  if (!indexed(context, command.name)) return;
  if (command.new === ZERO_OID) {
    OverlapSql.forgetRef(context.sql, command.name);
    return;
  }
  const changed = command.changed ?? null;
  const reverted = new Set(changed?.reverted ?? []);
  OverlapSql.insertPending(context.sql, {
    ref: command.name,
    oid: command.new,
    paths:
      changed === null
        ? null
        : changed.paths
            .filter((p) => !reverted.has(p))
            .slice(0, Overlap.REF_PATHS),
    reverted: [...reverted],
    actor: Acts.actorOf(write.act),
    at: now,
  });
  if (OverlapSql.armFold(context.sql)) enqueue(context, "overlap/fold");
}

/** One push into the index: fresh, its set-back paths gone, its paths in (≤ REF_PATHS); what it holds of them. */
function fold(
  context: Context,
  row: OverlapSql.PendingRow,
  paths: readonly string[] | null,
): string[] {
  const { sql } = context;
  OverlapSql.touchRef(sql, row.ref, row.at);
  const reverted = OverlapSql.strings(row.reverted);
  if (reverted.length > 0) OverlapSql.deletePaths(sql, row.ref, reverted);
  if (paths === null || paths.length === 0) return [];
  const known = OverlapSql.selectKnown(sql, row.ref, paths);
  const room = Math.max(
    0,
    Overlap.REF_PATHS - OverlapSql.countRef(sql, row.ref),
  );
  const added = paths.filter((p) => !known.has(p)).slice(0, room);
  const held = [...known, ...added];
  OverlapSql.upsertPaths(
    sql,
    row.ref,
    held,
    { agentId: row.actor, ownerId: row.actorOwner },
    row.at,
  );
  return held.toSorted();
}

/** "pull request #12", "fix/geo (pull request #11)", or a branch alone. */
function whereOf(ref: string, pr: number | null): string {
  const n = pullOfRef(ref);
  if (n !== undefined) return "pull request #" + String(n);
  return (
    shortRef(ref) + (pr === null ? "" : " (pull request #" + String(pr) + ")")
  );
}

/** Where a notice points: the API's overlaps for the told side's own ref (its thread, too). */
const overlapsUrl = (repoId: number, ref: string): string =>
  "/repos/" +
  String(repoId) +
  "/overlaps?ref=" +
  encodeURIComponent(shortRef(ref)).replace(/%2F/g, "/");

/**
 * Tell of each other ref (≤ NOTICE_REFS) that now shares paths with `ref` it didn't when last
 * told: one notice to each agent on either side, never a person (they see the pull request page),
 * never when one agent is on both sides. Local SQL and outbox puts.
 */
function announce(
  context: Context,
  row: OverlapSql.PendingRow,
  paths: readonly string[],
  now: number,
): void {
  const { sql, entity } = context;
  const sameLine = lineOf(context, row.ref);
  const others = [
    ...new Set(
      OverlapSql.selectOthersOn(sql, row.ref, paths, LOOKUP_ROWS).map(
        (r) => r.ref,
      ),
    ),
  ]
    .filter((o) => !sameLine(o))
    .slice(0, Overlap.NOTICE_REFS);
  if (others.length === 0) return;
  const box = ReplicationOps.inboxOutbox(context, entity, now);
  const repo: Inbox.RepoRef = {
    repoId: entity.repoId,
    tenantId: entity.tenantId,
    visibility: entity.visibility,
  };
  const pr = prOf(context, row.ref);
  const actorRef = (
    agentId: number | null,
    ownerId: number | null,
  ): Inbox.ActorRef | null =>
    agentId === null
      ? null
      : {
          accountId: agentId,
          kind: ownerId === null ? "User" : "Bot",
          ownerId,
        };
  const tell = (
    accountId: number,
    title: string,
    url: string,
    actor: Inbox.ActorRef | null,
    event: string,
  ): void => {
    const delivery: Inbox.Delivery = {
      event,
      repo,
      subject: { type: "Commit", title, url },
      reason: "subscribed",
      involved: null,
      actor,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: row.at,
    };
    box.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: row.at,
      delivery,
    });
  };
  for (const [i, other] of others.entries()) {
    const shared = OverlapSql.selectShared(sql, row.ref, other, SHARED_ROWS);
    const first = shared[0];
    if (first === undefined) continue;
    // One agent's (or person's) own branches overlapping: nobody else to tell.
    if (shared.every((s) => s.agentId === row.actor)) continue;
    const [a, b] = row.ref < other ? [row.ref, other] : [other, row.ref];
    const before = OverlapSql.selectSeen(sql, a, b);
    if (shared.every((s) => before.has(s.path))) continue;
    OverlapSql.putSeen(
      sql,
      a,
      b,
      shared.map((s) => s.path),
      now,
    );
    const lead =
      first.path +
      (shared.length > 1 ? " and " + String(shared.length - 1) + " more" : "");
    const event =
      "r" + String(entity.repoId) + ".o" + String(row.seq) + "." + String(i);
    // The pusher, if an agent, hears of the other ref, in its own ref's thread.
    if (row.actor !== null && row.actorOwner !== null)
      tell(
        row.actor,
        lead + " also changed on " + whereOf(other, prOf(context, other)),
        overlapsUrl(entity.repoId, row.ref),
        actorRef(first.agentId, first.ownerId),
        event,
      );
    // The other ref's agents hear of the push, in theirs.
    const agents = new Set(
      shared
        .filter(
          (s) =>
            s.ownerId !== null && s.agentId !== null && s.agentId !== row.actor,
        )
        .map((s) => s.agentId),
    );
    for (const agentId of agents)
      if (agentId !== null)
        tell(
          agentId,
          lead + " also changed on " + whereOf(row.ref, pr),
          overlapsUrl(entity.repoId, other),
          actorRef(row.actor, row.actorOwner),
          event,
        );
  }
}

/**
 * overlap/fold: ≤ STEP_ROWS pushes folded, with their notices, in one transaction; the next step
 * queued while any wait, else the mark clears. The stale sweep is armed by the index's oldest push.
 */
function foldStep(access: Repo.ContextAccess, now: number): boolean {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    for (const row of OverlapSql.selectPending(sql, STEP_ROWS)) {
      OverlapSql.deletePending(sql, row.seq);
      if (!live(context, row.ref)) continue;
      let paths = row.paths === null ? null : OverlapSql.strings(row.paths);
      // Its pull request's pass already measured this commit against its base: keep to those paths.
      if (
        paths !== null &&
        OverlapSql.selectMeasured(sql, row.ref) === row.oid
      ) {
        const kept = OverlapSql.selectKnown(sql, row.ref, paths);
        paths = paths.filter((p) => kept.has(p));
      }
      const held = fold(context, row, paths);
      if (held.length > 0) announce(context, row, held, now);
    }
    const oldest = OverlapSql.selectOldestPush(sql);
    if (oldest !== null && OverlapSql.armSweep(sql, oldest + Overlap.STALE_MS))
      enqueue(context, "overlap/sweep", oldest + Overlap.STALE_MS);
    const more = OverlapSql.anyPending(sql);
    if (more) enqueue(context, "overlap/fold");
    else OverlapSql.clearFold(sql);
    return more;
  });
}

/**
 * Pull request `number`'s paths as merge/compute measured them at `head` (merge base..head, ≤
 * REF_PATHS, sorted): they replace its own ref's rows, so the branch is measured against the base
 * its pull request states. Kept rows keep their pusher; new ones take the ref's last pusher, else
 * the pull's author. A truncated measure leaves the next push of `head` free to add. Only for an open pull request still at `head`. In the caller's transaction.
 */
function measured(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  paths: readonly string[],
  truncated: boolean,
  now: number,
): void {
  const { context } = access;
  const row = PullsSql.selectRow(context.sql, number);
  const issue = IssuesSql.selectRow(context.sql, number);
  if (
    row === undefined ||
    issue === undefined ||
    issue.state !== "open" ||
    row.headOid !== head
  )
    return;
  const ref = ownRefOf(context, row);
  const like = OverlapSql.selectRefPusher(context.sql, ref) ?? {
    agentId: issue.authorId,
    ownerId: issue.authorOwnerId,
    pushedAt: now,
  };
  OverlapSql.replaceRef(
    context.sql,
    ref,
    paths.slice(0, Overlap.REF_PATHS),
    like,
    like.pushedAt,
  );
  // A truncated measure isn't the whole change: later pushes of `head` may still add to it.
  if (truncated) OverlapSql.forgetMeasured(context.sql, ref);
  else OverlapSql.setMeasured(context.sql, ref, head);
}

/** Pull request `number` closed or merged (IssuesOps.setState): its own ref's rows go. In the caller's transaction. */
function pullClosed(access: Repo.ContextAccess, number: number): void {
  const { context } = access;
  OverlapSql.forgetRef(context.sql, "refs/pull/" + String(number) + "/head");
  const row = PullsSql.selectRow(context.sql, number);
  if (row !== undefined && row.headRepoId === context.entity.repoId)
    OverlapSql.forgetRef(context.sql, HEADS + row.headRef);
}

/** overlap/sweep: forget ≤ STALE_REFS refs with no push for STALE_MS; the next due time, or null. */
function sweep(access: Repo.ContextAccess, now: number): number | null {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const cutoff = now - Overlap.STALE_MS;
    for (const ref of OverlapSql.selectStaleRefs(
      sql,
      cutoff,
      Overlap.REF_PATHS,
    ).slice(0, STALE_REFS))
      OverlapSql.forgetRef(sql, ref);
    const oldest = OverlapSql.selectOldestPush(sql);
    const next =
      oldest === null
        ? null
        : oldest < cutoff
          ? now
          : oldest + Overlap.STALE_MS;
    OverlapSql.setSweepDue(sql, next);
    if (next !== null) enqueue(context, "overlap/sweep", next);
    return next;
  });
}

// --- reads ---

/** Rows with their pull requests, newest push first (one indexed read per distinct ref, ≤ API_ROWS). */
function hitsOf(
  context: Context,
  rows: readonly OverlapSql.PathRow[],
): Overlap.Hit[] {
  const prs = new Map<string, number | null>();
  for (const r of rows)
    if (!prs.has(r.ref)) prs.set(r.ref, prOf(context, r.ref));
  return rows
    .map((r) => ({ ...r, pull: prs.get(r.ref) ?? null }))
    .toSorted((a, b) =>
      a.pushedAt !== b.pushedAt
        ? b.pushedAt - a.pushedAt
        : a.ref !== b.ref
          ? a.ref < b.ref
            ? -1
            : 1
          : a.path < b.path
            ? -1
            : a.path > b.path
              ? 1
              : 0,
    );
}

/** `GET /overlaps?ref=` (optionally one `path` of it): other work on its paths, its own line left out. */
function byRef(
  access: Repo.ContextAccess,
  ref: string,
  path: string | null,
): Overlap.Page {
  const { context } = access;
  const full = fullRef(ref);
  const rows = OverlapSql.selectOthersOfRef(
    context.sql,
    full,
    path,
    Overlap.API_ROWS + 1,
  );
  const more = rows.length > Overlap.API_ROWS;
  const sameLine = lineOf(context, full);
  const kept = rows.slice(0, Overlap.API_ROWS).filter((r) => !sameLine(r.ref));
  return { hits: hitsOf(context, kept), more };
}

/** `GET /overlaps?path=`: every piece of active work changing `path`. */
function byPath(access: Repo.ContextAccess, path: string): Overlap.Page {
  const rows = OverlapSql.selectOnPath(
    access.context.sql,
    path,
    Overlap.API_ROWS + 1,
  );
  return {
    hits: hitsOf(access.context, rows.slice(0, Overlap.API_ROWS)),
    more: rows.length > Overlap.API_ROWS,
  };
}

/** `GET /overlaps?pull=`: the pull page's "Also changing these files", one group per other ref. */
function forPull(access: Repo.ContextAccess, number: number): Overlap.Groups {
  const { context } = access;
  const row = PullsSql.selectRow(context.sql, number);
  if (row === undefined) return { groups: [] };
  const groups = new Map<string, Overlap.Group & { paths: string[] }>();
  for (const h of byRef(access, ownRefOf(context, row), null).hits) {
    if (h.pull === number) continue;
    const g = groups.get(h.ref) ?? {
      ref: h.ref,
      branch: h.ref.startsWith(HEADS) ? h.ref.slice(HEADS.length) : null,
      pull: h.pull,
      agentId: h.agentId,
      ownerId: h.ownerId,
      pushedAt: h.pushedAt,
      paths: [],
    };
    g.paths.push(h.path);
    groups.set(h.ref, g);
  }
  return {
    groups: [...groups.values()].map((g) => ({
      ...g,
      paths: g.paths.toSorted(),
    })),
  };
}

export {
  indexed,
  refMoved,
  foldStep,
  measured,
  pullClosed,
  sweep,
  byRef,
  byPath,
  forPull,
};
