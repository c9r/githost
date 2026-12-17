// A container's disk, as its githostd reports it each minute: when free space drops past a mark (15%,
// then 5%), the agent and whoever made it hear it, while there's still room to act (keys-lead's filled
// unseen, 2026-12-16, and then nothing in it could run, `rm` included). Told once on the way down past
// each mark, and forgotten only once there's clearly room again (RECOVER), so a disk hovering at a mark
// isn't told about every minute. auth words it and delivers it (session-ops.ts tellDisk).
//
// - await ports.sendDisk: one queue send, only on a report that crosses a mark. A send that fails is
//   tried again on the next report, a minute on: nothing is marked told until it's sent.

import { AGENT_SIZE_DISK, DEFAULT_AGENT_SIZE } from "@githost/lib/agent-size";
import type * as Ctx from "../runner-queue-context.ts";
import * as RunnerSql from "../runner-queue-sql.ts";

/** The marks, as fractions of the disk free: under the first is low, under the second nearly full. */
const MARKS = [0.15, 0.05] as const;
/** The free fraction above which a mark told is forgotten: clearly clear of it. */
const RECOVER = [0.2, 0.08] as const;

/** How many marks `free` is under, going down. */
function markOf(free: number, total: number): number {
  return MARKS.filter((m) => free < total * m).length;
}

/** The marks still told once `free` is back up: one forgotten only past its RECOVER. */
function stillTold(told: number, free: number, total: number): number {
  return Math.min(told, RECOVER.filter((r) => free < total * r).length);
}

/**
 * A container's report said `free` bytes of `reported` (the filesystem's own size, when githostd could
 * read it): tell the agent if that crossed a mark (1 send). The size's nominal disk stands in for a
 * total not reported, or one smaller than what's free, which can't be the disk's.
 */
async function noteFree(
  context: Ctx.Context,
  free: number,
  reported: number | undefined,
  now: number,
): Promise<void> {
  const runner = context.entity;
  if (runner.kind !== "container" || runner.agentId === null) return;
  const total =
    reported !== undefined && reported > 0 && reported >= free
      ? reported
      : AGENT_SIZE_DISK[runner.size ?? DEFAULT_AGENT_SIZE];
  const told = RunnerSql.selectDiskTold(context.sql);
  const mark = markOf(free, total);
  if (mark <= told) {
    const still = stillTold(told, free, total);
    if (still !== told) RunnerSql.setDiskTold(context.sql, still);
    return;
  }
  try {
    await context.ports.sendDisk({
      kind: "runner/disk",
      agentId: runner.agentId,
      runner: runner.runnerId,
      free,
      total,
      at: now,
    });
  } catch (error) {
    console.error("runner " + runner.runnerId + ": telling its disk", error);
    return;
  }
  RunnerSql.setDiskTold(context.sql, mark);
}

export { MARKS, RECOVER, markOf, noteFree, stillTold };
