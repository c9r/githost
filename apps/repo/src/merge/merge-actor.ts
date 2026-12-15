// The merge aspect's actor messages (queue.ts's conventions):
// - merge/compute: one pull's mergeability and code owners, from the engine at (head, base tip),
//   coalesced per pull by its mark. At most 3 subrequests: the engine, the directory's one batch,
//   and the Tenant's team lookup.
// - merge/base: a base branch moved; pages its open pulls into merge/compute.
// - merge/auto: a pull with auto-merge may be ready; merges it through plat-actors' MergePath.
// - merge/sweep: auto-merge's kept versions past the restore window, a bounded page a step.
//
// The engine fails two ways (engine-port.ts): a refusal is an answer, recorded and shown; a
// transient failure throws, and the queue retries it. A throw records nothing, so the pull's facts
// stay empty ("checking…") rather than guessed.
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergeOwners from "./merge-owners.ts";
import type * as Merge from "./merge.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface MergeComputeMessage {
  readonly type: "merge/compute";
  readonly number: number;
}

interface MergeBaseMessage {
  readonly type: "merge/base";
  readonly baseRef: string;
  /** The last pull number marked; the next page starts after it. */
  readonly after: number;
}

interface MergeAutoMessage {
  readonly type: "merge/auto";
  readonly number: number;
}

interface MergeSweepMessage {
  readonly type: "merge/sweep";
}

type MergeMessage =
  | MergeComputeMessage
  | MergeBaseMessage
  | MergeAutoMessage
  | MergeSweepMessage;

type Mergeability = CodeActions["mergeability"]["answer"];

function methodOf(
  state: Mergeability["merge"],
  why: string,
): Merge.MethodState {
  if (state === undefined)
    return { state: "unavailable", reason: why, conflicts: [] };
  return {
    state: state.state,
    reason: state.reason ?? null,
    conflicts: state.conflicts,
  };
}

/** A refusal (422: the merge base is too far) is recorded as every method unavailable, with why. */
function refusedMethods(message: string): Merge.Methods {
  const no: Merge.MethodState = {
    state: "unavailable",
    reason: message,
    conflicts: [],
  };
  return { merge: no, squash: no, rebase: no };
}

/** The engine's owners resolved through the directory and the Tenant: at most 2 subrequests. */
async function ownersOf(
  context: Repo.Context,
  owners: Mergeability["owners"],
): Promise<Merge.Owners | null> {
  if (owners === undefined) return null;
  const names = MergeOwners.namesToResolve(owners);
  if (names === null) return MergeOwners.unresolvable(owners);
  if (names.length === 0)
    return MergeOwners.resolveOwners(
      owners,
      { owner: null, ids: new Map() },
      [],
    );
  const ownerId = context.entity.ownerId;
  const found = await context.ports.directory.codeOwners(ownerId, names);
  const slugs = MergeOwners.teamSlugs(names, found);
  if (slugs === null) return MergeOwners.unresolvable(owners);
  const teams =
    slugs.length === 0
      ? []
      : await context.ports.tenant.teamIds(ownerId, slugs);
  return MergeOwners.resolveOwners(owners, found, teams);
}

/**
 * merge/compute. May be dropped: its mark is cleared as it starts, so the next cause (a push, a
 * base move) queues another, and a throw (the engine unreachable) leaves the facts unknown.
 */
async function receiveMergeCompute(
  access: Repo.ContextAccess,
  message: MergeComputeMessage,
): Promise<void> {
  const { context } = access;
  const params = MergeOps.computeParams(access, message.number);
  if (params === null) return;
  const answer = await context.ports.engine.code(
    "mergeability",
    {
      ours: params.tip,
      theirs: params.head,
      owners: params.owners,
      size: true,
    },
    "code",
  );
  if (!answer.ok) {
    MergeOps.recordCheck(
      access,
      message.number,
      {
        head: params.head,
        tip: params.tip,
        methods: refusedMethods(answer.message),
        owners: null,
        at: Date.now(),
      },
      null,
    );
    return;
  }
  const value = answer.value;
  const owners = params.owners ? await ownersOf(context, value.owners) : null;
  const why = "not computed";
  MergeOps.recordCheck(
    access,
    message.number,
    {
      head: params.head,
      tip: params.tip,
      methods: {
        merge: methodOf(value.merge, why),
        squash: methodOf(value.squash, why),
        rebase: methodOf(value.rebase, why),
      },
      owners,
      at: Date.now(),
    },
    value.size ?? null,
  );
  // A queue landing that waited on this (code owners for the base's new tip) goes again.
  MergeQueueOps.computed(access, message.number, Date.now());
}

/**
 * merge/auto. Asks the gate as the auto-merge's enabler; when it passes, the merge goes through
 * plat-actors' MergePath (the gate again, the engine's merge, one transaction for the ref and the
 * pull), which isn't in the Domain yet: until then a due auto-merge waits, logged, for the next
 * cause. A refusal (a hook's lines, or the enabler's path grants) turns auto-merge off with why
 * (MergeOps.autoMergeRefused).
 */
function receiveMergeAuto(
  access: Repo.ContextAccess,
  message: MergeAutoMessage,
): Promise<void> {
  // A base that merges through a queue: auto-merge enters it as its enabler (GitHub's behavior),
  // and the queue judges it (a head behind the base is the queue's to build on, so it isn't held
  // back here). A refusal (not ready yet, full) leaves auto-merge on for the next cause.
  // Turned on by approving a merge decision: only while that decision holds for this head.
  if (!DecisionsOps.autoMergeHolds(access, message.number)) {
    console.info(
      `merge/auto: pull ${String(message.number)} waits: the merge decision behind its auto-merge no longer holds`,
    );
    return Promise.resolve();
  }
  const pull = PullsSql.selectRow(access.context.sql, message.number);
  if (
    pull !== undefined &&
    MergeQueueOps.hasQueue(access.context.sql, pull.baseRef)
  ) {
    const auto = MergeOps.attemptQueued(access, message.number);
    if (auto === null) return Promise.resolve();
    try {
      MergeQueueOps.enqueue(
        access,
        MergeQueuePath.domainPath,
        {
          acting: { actor: auto.enabledBy, role: null, relation: "none" },
          bypass: false,
        },
        message.number,
        { expectedHead: pull.headOid },
        Date.now(),
      );
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      console.info(
        `merge/auto: pull ${String(message.number)} can't enter the queue yet: ${error.message}`,
      );
    }
    return Promise.resolve();
  }
  const due = MergeOps.attemptDue(access, message.number);
  if (due === null) return Promise.resolve();
  // TODO(plat-actors MergePath): `await MergePath.merge(context, acting of due.auto.enabledBy,
  // pull, due.auto.method)`; on a Merge.Refusal (hooks or paths) call MergeOps.autoMergeRefused.
  console.info(
    `merge/auto: pull ${String(message.number)} is ready to merge; MergePath isn't wired yet`,
  );
  return Promise.resolve();
}

/** merge/sweep: one step. Never lets a throw out; the sweep's mark stays set, so it reschedules. */
function receiveMergeSweep(
  access: Repo.ContextAccess,
  message: MergeSweepMessage,
): void {
  const now = Date.now();
  try {
    MergeOps.sweep(access, now);
  } catch (error) {
    console.error(
      "merge/sweep failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(access.context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
    });
  }
}

async function receiveMergeMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: MergeMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "merge/compute":
      return receiveMergeCompute(access, message);
    case "merge/base":
      MergeOps.baseStep(access, message.baseRef, message.after, Date.now());
      return;
    case "merge/auto":
      return receiveMergeAuto(access, message);
    case "merge/sweep":
      receiveMergeSweep(access, message);
      return;
  }
}

const mergePolicies: Queue.Policies<MergeMessage> = {
  "merge/compute": {
    kind: "may-be-dropped",
    why: "Ordered behind the push that queued it and coalesced per pull by its mark, which clears as it starts: a lost compute leaves the pull's mergeability unknown until the next push or base move queues another. Engine, directory batch, Tenant team lookup.",
    cost: 3,
  },
  "merge/base": {
    kind: "may-be-dropped",
    why: "Pages a moved base's open pulls into merge/compute so no step grows with the pulls. Local SQL only; a lost page leaves those pulls' checks at the old tip until their next push or the base's next move.",
    cost: 0,
  },
  "merge/auto": {
    kind: "may-be-dropped",
    why: "Queued when a pull with auto-merge may have become mergeable (a check, a review, a compute), coalesced by its mark: a lost attempt waits for the next such cause. MergePath's engine merge and its push hooks.",
    cost: 2,
  },
  "merge/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
  },
};

export type {
  MergeMessage as Message,
  MergeComputeMessage as ComputeMessage,
  MergeBaseMessage as BaseMessage,
  MergeAutoMessage as AutoMessage,
  MergeSweepMessage as SweepMessage,
};
export { receiveMergeMessage as receive, mergePolicies as policies };
