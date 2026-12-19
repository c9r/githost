// The merge queue's actor messages (queue.ts's conventions):
// - merge-queue/build {number, gen}: build the entry's group through MergePath (the engine's merge
//   and the push hooks, as the enqueuer), then record it. Stale (another gen) is a no-op. An agent
//   stopped since it entered it leaves the queue instead (merge-arranged.ts).
// - merge-queue/land {number, gen}: the first entry, and those locked behind it to land with it (at
//   most MergeQueueOps.MAX_LAND_TOGETHER): MergePath's prepare re-judges each enqueuer in turn
//   (pulls:merge, path grants, hooks), stopping at a refusal, then one transaction lands them in
//   order through MergePath's apply.
// - merge-queue/tick {base, due}: the base's next deadline (timeouts, stalls, the minimum wait).
// All three may be dropped: a step whose message is lost is queued again by the tick (its entry's
// step time is past the stall), and a tick's mark is cleared as it runs, so the next change arms
// another.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as MergeQueueOps from "./merge-queue-ops.ts";
import * as Path from "./merge-queue-path.ts";
import * as MergeArranged from "./merge-arranged.ts";

interface BuildMessage {
  readonly type: "merge-queue/build";
  readonly number: number;
  readonly gen: number;
}

interface LandMessage {
  readonly type: "merge-queue/land";
  readonly number: number;
  readonly gen: number;
}

interface TickMessage {
  readonly type: "merge-queue/tick";
  readonly base: string;
  readonly due: number;
}

type MergeQueueMessage = BuildMessage | LandMessage | TickMessage;

async function receiveWith(
  path: Path.Path,
  access: Repo.ContextAccess,
  message: MergeQueueMessage,
): Promise<void> {
  switch (message.type) {
    case "merge-queue/build": {
      const ref = { number: message.number, gen: message.gen };
      if (MergeQueueOps.buildAsk(access, ref) === null) return;
      // No group is built, and no CI run started on it, for an agent stopped since it entered it.
      await MergeArranged.settle(access, path, message.number);
      const ask = MergeQueueOps.buildAsk(access, ref);
      if (ask === null) return;
      const answer = await path.group(access, ask);
      MergeQueueOps.built(access, path, ref, answer, Date.now());
      return;
    }
    case "merge-queue/land": {
      const ref = { number: message.number, gen: message.gen };
      const asks = MergeQueueOps.landAsks(access, ref);
      if (asks.length === 0) return;
      // In turn, not at once: a refusal stops the run (those behind it hold the refused change), and
      // the prepares after it would be spent for nothing.
      const verdicts: Path.LandVerdict[] = [];
      try {
        for (const ask of asks) {
          const verdict = await path.prepareLand(access, ask);
          verdicts.push(verdict);
          if (verdict.ok) continue;
          // Refused for its enqueuer's stop: it leaves saying so, and tells the agent, before `land`.
          if (verdict.refused === "merge")
            await MergeArranged.settle(access, path, ask.number);
          break;
        }
        MergeQueueOps.land(access, path, asks, ref, verdicts, Date.now());
      } finally {
        // What each prepare kept and no apply used (a run that stopped partway, a stale step, a throw).
        for (const ask of asks.slice(0, verdicts.length)) path.forgetLand(ask);
      }
      return;
    }
    case "merge-queue/tick":
      MergeQueueOps.tick(access, path, message.base, message.due, Date.now());
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

function receiveMergeQueueMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: MergeQueueMessage,
): Promise<void> {
  return receiveWith(
    Path.domainPath,
    { context: receive.context, claims: undefined, iss: undefined },
    message,
  );
}

const mergeQueuePolicies: Queue.Policies<MergeQueueMessage> = {
  "merge-queue/build": {
    kind: "may-be-dropped",
    why: "One group build at a time, ordered behind the change that started it. A lost build leaves its entry building past the stall time, and the base's tick queues it again. MergePath's engine merge and push hooks, or when the engine finds a githost token the refusal's owner login and leaked-queue send (2). Before them, whether the agents that arranged the merge were stopped since (merge-arranged.ts, ≤2).",
    cost: 8,
  },
  "merge-queue/land": {
    kind: "may-be-dropped",
    why: "Lands the first entries whose groups passed, at most MAX_LAND_TOGETHER (5) whatever the rule's max_entries_to_merge. A lost landing leaves its first entry locked past the stall time, and the base's tick queues it again. MergePath's prepare for each (LAND_SUBREQUESTS_PER_ENTRY, 6): can() for the enqueuer, its changed paths when path-limited (2), the hooks it registers (2), and the enqueuer's login.",
    cost: MergeQueueOps.LAND_SUBREQUESTS,
  },
  "merge-queue/tick": {
    kind: "may-be-dropped",
    why: "Scheduled at the base's next deadline (a check timeout, a stalled step, the minimum wait). Its mark clears as it runs, and every change to the queue arms the next, so a lost tick is replaced by the next change's. Local SQL only.",
    cost: 0,
  },
};

export type {
  MergeQueueMessage as Message,
  BuildMessage,
  LandMessage,
  TickMessage,
};
export {
  receiveWith,
  receiveMergeQueueMessage as receive,
  mergeQueuePolicies as policies,
};
