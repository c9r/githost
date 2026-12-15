// "Closes #n" (the gateway's issues/refs.ts and pulls consumer's commitRefs, ported): when the
// default branch moves, the commits it gained close the issues their messages name with a closing
// keyword ("Fixes #3, closes #4"), and a merged pull whose merge commit is among them closes what
// its body names. Only this repository's issues (`#n`, or `owner/name#n` naming this one), never a
// pull request; the closer is credited: the pull's merger, else whoever moved the branch.
//
// RefsOps.applyRefs arms it in the move's transaction (armClosing): a range `old..new` for its pusher
// (issue_closing), an unstarted range of the same pusher widened rather than a second one. Each
// issues/closes step reads one page of `new ^old` (the engine's log, at most CLOSING_PAGE commits,
// so a force-push reads only what's new and a long push never grows one step), closes locally, and
// enqueues the next page or ends. Subrequests per step: the engine 1, and the directory 1 when a
// commit names an `owner/name#n` (to know this repository's owner's login). Must not be lost: a
// failed read is counted and retried later, and a range that keeps failing is dropped, logged.
import { canStill } from "../repo/can.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { CodeEngineCommit } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import type * as Issues from "./issues.ts";

/** Commits one step reads. */
const CLOSING_PAGE = 100;
/** A failed read is tried again this much later. */
const CLOSING_RETRY_MS = 60_000;
/** Failed reads in a row before a range is dropped. */
const CLOSING_ATTEMPTS = 5;

/** A closing reference: `#n` (repo null) or `owner/name#n`. */
interface ClosingRef {
  readonly repo: string | null;
  readonly number: number;
}

const CLOSING =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b:?\s+((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#\d{1,9})\b/gi;

/** Text outside code: fenced blocks and inline spans are ignored, as GitHub does. */
function prose(text: string | null): string {
  return (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** The references a closing keyword names ("Fixes #3, closes #4" → 3, 4), once each. */
function closingReferences(text: string | null): ClosingRef[] {
  const out = new Map<string, ClosingRef>();
  for (const m of prose(text).matchAll(CLOSING)) {
    const ref = m[1];
    if (ref === undefined) continue;
    const hash = ref.indexOf("#");
    const repo = ref.slice(0, hash);
    const number = Number(ref.slice(hash + 1));
    if (!(number > 0)) continue;
    const key = repo.toLowerCase() + "#" + String(number);
    if (!out.has(key))
      out.set(key, { repo: repo === "" ? null : repo, number });
  }
  return [...out.values()];
}

interface ClosesMessage {
  readonly type: "issues/closes";
  /** The issue_closing range. */
  readonly id: number;
}

/**
 * The default branch moved from `old` to `new` (RefsOps.applyRefs, in its transaction): arm a range
 * for its pusher. A branch created or deleted closes nothing.
 */
function armClosing(
  access: Repo.ContextAccess,
  by: Repo.Actor | null,
  old: Repo.Oid,
  next: Repo.Oid,
  now: number,
): void {
  const { sql } = access.context;
  const { id, created } = IssuesSql.putClosing(sql, by, old, next);
  if (created)
    QueueSql.enqueue(
      sql,
      { type: "issues/closes", id } satisfies ClosesMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now,
      },
    );
}

/** Whether `ref` names this repository: `#n`, or `owner/name#n` with this one's owner and name. */
function isLocal(
  ref: ClosingRef,
  context: Repo.Context,
  ownerLogin: string | null,
): boolean {
  if (ref.repo === null) return true;
  if (ownerLogin === null) return false;
  return (
    ref.repo.toLowerCase() ===
    (ownerLogin + "/" + context.entity.name).toLowerCase()
  );
}

/** Close `number` as whoever did `act`, if it's an open issue (not a pull request) here. */
function closeOne(
  access: Repo.ContextAccess,
  act: Acts.Def,
  number: number,
  commitOid: Repo.Oid,
  pull: number | null,
  now: number,
): boolean {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined || row.isPull !== 0 || row.state !== "open")
    return false;
  const acting: Issues.Acting | null =
    by === null ? null : { actor: by, role: null, relation: "none" };
  IssuesOps.setState(
    access,
    acting,
    row,
    {
      state: "closed",
      stateReason: "completed",
      commitOid,
      ...(pull === null ? {} : { pull }),
    },
    now,
  );
  return true;
}

/**
 * issues/closes: one page of a range. Never lets a throw out: a failed read is counted and retried
 * later; the range is dropped after CLOSING_ATTEMPTS in a row.
 */
async function closesStep(
  access: Repo.ContextAccess,
  message: ClosesMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const range = IssuesSql.selectClosing(sql, message.id);
  if (range === undefined) return;
  let commits: CodeEngineCommit[];
  try {
    const answer = await context.ports.engine.code<CodeEngineCommit[]>(
      await codeGrant(context, null),
      "log",
      {
        start: [range.new],
        hide: [range.old],
        limit: CLOSING_PAGE,
        after: range.after,
      },
    );
    if (!answer.ok) {
      if (answer.status < 500) {
        // Refused (the engine's caps): nothing more can be read of this range.
        console.error(
          "issues/closes: the engine refused the range " +
            range.old +
            ".." +
            range.new +
            ": " +
            answer.message,
        );
        IssuesSql.deleteClosing(sql, range.id);
        return;
      }
      throw new Error(answer.message);
    }
    commits = answer.value;
  } catch (error) {
    const attempts = IssuesSql.failClosing(sql, range.id);
    if (attempts >= CLOSING_ATTEMPTS) {
      console.error(
        "issues/closes: dropping the range " +
          range.old +
          ".." +
          range.new +
          " after " +
          String(attempts) +
          " failed reads: " +
          (error instanceof Error ? error.message : String(error)),
      );
      IssuesSql.deleteClosing(sql, range.id);
      return;
    }
    QueueSql.enqueue(sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + CLOSING_RETRY_MS,
    });
    return;
  }
  const merged = new Map(
    PullsSql.selectMergedBy(
      sql,
      commits.map((c) => c.oid),
    ).map((p) => [p.mergedOid, p]),
  );
  const named = commits.map((c) => {
    const pull = merged.get(c.oid);
    return {
      commit: c,
      pull,
      refs: [
        ...closingReferences(c.message),
        ...(pull === undefined ? [] : closingReferences(pull.body)),
      ],
    };
  });
  // This repository's owner's login, only when a reference is qualified: one directory read.
  let ownerLogin: string | null = null;
  if (named.some((n) => n.refs.some((r) => r.repo !== null))) {
    try {
      ownerLogin =
        (await context.ports.directory.codeOwners(context.entity.ownerId, []))
          .owner?.login ?? null;
    } catch {
      // Unknown: qualified references are left alone this page.
    }
  }
  const moved = ActsSql.select(sql, range.act);
  context.storage.transactionSync(() => {
    // Oldest first, as the commits landed.
    for (const n of [...named].reverse()) {
      const by: Repo.Actor | null =
        n.pull === undefined
          ? pusher
          : { accountId: n.pull.mergedById, ownerId: n.pull.mergedByOwnerId };
      for (const ref of n.refs)
        if (isLocal(ref, context, ownerLogin))
          closeOne(
            access,
            act,
            ref.number,
            n.commit.oid,
            n.pull?.number ?? null,
            now,
          );
    }
    const last = commits.at(-1);
    if (commits.length < CLOSING_PAGE || last === undefined) {
      IssuesSql.deleteClosing(sql, range.id);
      return;
    }
    IssuesSql.advanceClosing(sql, range.id, last.oid);
    QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
  });
}

export type { ClosesMessage, ClosingRef };
export { CLOSING_PAGE, armClosing, closesStep, closingReferences };
