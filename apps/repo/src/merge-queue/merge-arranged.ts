// A merge an agent arranged to happen later, by turning auto-merge on or entering a merge queue, ends
// with the agent's stop. Nothing is told of a stop: whatever is about to act for the agent, and the
// pages that show what it arranged, ask its home (can.ts arrangementEnded) and put down what ended, so
// a pull request doesn't look as if it will merge, its place in the queue goes to the next, and the
// agent is told. The merge itself is refused anyway, judged as its agent stands now (can.ts canStill).
import { isAgentId } from "@githost/directory/read";
import type * as Issues from "../issues/issues.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import { arrangementEnded } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as MergeQueueOps from "./merge-queue-ops.ts";
import type * as Path from "./merge-queue-path.ts";
import * as MergeQueueSql from "./merge-queue-sql.ts";
import { MAX_PAGE_ASKS } from "./merge-queue-routes.ts";

/** One thing arranged: pull `number`'s auto-merge or its place in a queue, by whom and when. */
interface Arranged {
  readonly kind: "auto" | "entry";
  readonly number: number;
  readonly by: Repo.Actor;
  readonly at: Repo.Millis;
}

function arrangedOn(sql: Repo.Context["sql"], number: number): Arranged[] {
  const auto = MergeSql.selectAutoMerge(sql, number);
  const enabledAt = MergeSql.selectEnabledAt(sql, number);
  const entry = MergeQueueSql.selectEntry(sql, number);
  return [
    ...(auto === null || enabledAt === undefined
      ? []
      : [{ kind: "auto", number, by: auto.enabledBy, at: enabledAt } as const]),
    ...(entry === undefined ? [] : [arrangedEntry(entry)]),
  ];
}

const arrangedEntry = (entry: {
  readonly number: number;
  readonly enqueuer: Repo.Actor;
  readonly enqueuedAt: Repo.Millis;
}): Arranged => ({
  kind: "entry",
  number: entry.number,
  by: entry.enqueuer,
  at: entry.enqueuedAt,
});

/** Put down one thing arranged, unless it was arranged anew while its agent's home was asked. */
function putDown(
  access: Repo.ContextAccess,
  path: Path.Path,
  was: Arranged,
  stopped: Issues.StoppedAgent,
  now: number,
): void {
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    const is = arrangedOn(sql, was.number).find((a) => a.kind === was.kind);
    if (is?.by.accountId !== was.by.accountId || is.at !== was.at) return;
    if (was.kind === "auto")
      MergeOps.standDownAutoMerge(access, was.number, stopped, now);
    else {
      MergeQueueOps.remove(
        access,
        path,
        was.number,
        { code: "MANUAL", detail: null, by: null, keepAuto: true, stopped },
        now,
      );
      // An auto-merge somebody else turned on still stands: it's tried now, and enters the queue as them.
      if (MergeSql.selectAutoMerge(sql, was.number) !== null)
        MergeOps.requestAttempt(access, was.number, now);
    }
  });
}

/**
 * Before pull `number`'s merge goes on as whoever arranged it: what an agent stopped since arranged on
 * it is put down. A call for each agent (≤ 2: its auto-merge's, its entry's). Throws when a home can't
 * be asked, so nothing goes on unchecked.
 */
async function settle(
  access: Repo.ContextAccess,
  path: Path.Path,
  number: number,
): Promise<void> {
  for (const was of arrangedOn(access.context.sql, number)) {
    const stopped = await arrangementEnded(access, was.by, was.at);
    if (stopped !== undefined) putDown(access, path, was, stopped, Date.now());
  }
}

/**
 * The same for a page about to show what's arranged, on answers up to a minute old, and at most
 * MAX_PAGE_ASKS of them fresh. A home that can't be asked leaves it shown as it is.
 */
async function settleShown(
  access: Repo.ContextAccess,
  path: Path.Path,
  arranged: readonly Arranged[],
): Promise<void> {
  const asked = new Set<Repo.AccountId>();
  const byAgents = arranged.filter(({ by }) => {
    if (!isAgentId(by.accountId)) return false;
    if (asked.size >= MAX_PAGE_ASKS && !asked.has(by.accountId)) return false;
    asked.add(by.accountId);
    return true;
  });
  for (const was of byAgents) {
    let stopped: Issues.StoppedAgent | undefined;
    try {
      stopped = await arrangementEnded(access, was.by, was.at, true);
    } catch (error) {
      console.warn(
        `pull ${String(was.number)}: couldn't ask whether the agent that arranged its merge was stopped:`,
        error instanceof Error ? error.message : String(error),
      );
      continue;
    }
    if (stopped !== undefined) putDown(access, path, was, stopped, Date.now());
  }
}

/** settleShown for pull `number`'s page. */
async function settlePull(
  access: Repo.ContextAccess,
  path: Path.Path,
  number: number,
): Promise<void> {
  await settleShown(access, path, arrangedOn(access.context.sql, number));
}

/** settleShown for `base`'s queue's page. */
async function settleQueue(
  access: Repo.ContextAccess,
  path: Path.Path,
  base: string,
): Promise<void> {
  await settleShown(
    access,
    path,
    MergeQueueSql.selectBase(access.context.sql, base).map(arrangedEntry),
  );
}

export { settle, settlePull, settleQueue };
