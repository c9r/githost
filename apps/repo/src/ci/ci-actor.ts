// The ci aspect's messages. ci/dispatch: plan the due dispatches and register their runs, a few a step
// (ci-dispatch-ops.ts). One is queued at a time (ci_dispatch_armed), so a burst of pushes is one step.
// ci/step: what a run does next (ci-step-ops.ts), one queued for each run. ci/pump: start, watch and
// stop the jobs' containers, a few a pump (ci-pump-ops.ts), one queued for the repository.
// ci/charge: a finished run attempt's CI minutes, to the payer's Tenant (ci-charge-ops.ts).
// ci/prune: expired CI logs and logs ZIPs deleted from the engine's bucket, a batch a step
// (ci-retention-ops.ts). One is queued at a time (ci_prune_armed), at most daily unless a step found
// a full batch or the retention was shortened.
// ci/drop-parts: a job's live log parts deleted, a while after its whole log replaced them (ci-logs-ops.ts).
// ci/expire-artifacts: artifacts past their expiry retired, their bytes queued for deletion
// (ci-artifacts-ops.ts), queued for each artifact's expiry as it's reserved.
// ci/abandon-artifact, ci/abandon-cache: an upload still open once nothing can finish it is failed
// and its R2 upload aborted, queued for each as it's reserved.
// ci/learn: what the default branch's workflows listen for, read when it moves; ci/trigger: an issue's
// or a comment's event starting them; ci/schedule: the schedules due (ci-default-ops.ts). Each
// repository's are in its own object, so no object holds everyone's schedules.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as CiArtifactsOps from "./ci-artifacts-ops.ts";
import * as CiCachesOps from "./ci-caches-ops.ts";
import * as CiChargeOps from "./ci-charge-ops.ts";
import * as CiDefaultOps from "./ci-default-ops.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import * as CiLogsOps from "./ci-logs-ops.ts";
import type * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiPumpOps from "./ci-pump-ops.ts";
import * as CiRetentionOps from "./ci-retention-ops.ts";
import * as CiStepOps from "./ci-step-ops.ts";

interface CiDispatchMessage {
  readonly type: "ci/dispatch";
}

interface CiPruneMessage {
  readonly type: "ci/prune";
}

type CiMessage =
  | CiDispatchMessage
  | CiPlansSql.StepMessage
  | CiPlansSql.PumpMessage
  | CiPruneMessage
  | CiDefaultOps.Message
  | CiChargeOps.ChargeMessage
  | CiLogsOps.DropPartsMessage
  | CiArtifactsOps.ExpireArtifactsMessage
  | CiArtifactsOps.AbandonArtifactMessage
  | CiCachesOps.AbandonCacheMessage;

function receiveCiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: CiMessage,
): Promise<void> {
  switch (message.type) {
    case "ci/dispatch":
      return CiDispatchOps.sendDue(access.context, Date.now());
    case "ci/step":
      return CiStepOps.step(access.context, message, Date.now());
    case "ci/pump":
      return CiPumpOps.pump(access.context, Date.now());
    case "ci/learn":
      return CiDefaultOps.receiveLearn(access.context, message, Date.now());
    case "ci/trigger":
      return CiDefaultOps.receiveTrigger(access.context, message, Date.now());
    case "ci/schedule":
      CiDefaultOps.fireDue(access.context, message, Date.now());
      return Promise.resolve();
    case "ci/charge":
      return CiChargeOps.sendCharge(access.context, message);
    case "ci/prune":
      return CiRetentionOps.prune(access.context, Date.now());
    case "ci/drop-parts":
      return CiLogsOps.dropParts(access.context, message);
    case "ci/expire-artifacts":
      return CiArtifactsOps.receiveExpiry(access.context, Date.now());
    case "ci/abandon-artifact":
      return CiArtifactsOps.receiveAbandon(access.context, message, Date.now());
    case "ci/abandon-cache":
      return CiCachesOps.receiveAbandon(access.context, message, Date.now());
    default:
      return Queue.unknownMessage(message);
  }
}

const ciPolicies: Queue.Policies<CiMessage> = {
  "ci/dispatch": {
    kind: "must-not-be-lost",
    why: "It is the only planner of pending dispatches: lost, the armed mark stays set, nothing arms another, and every run asked for from then on waits forever.",
    cost: CiDispatchOps.DISPATCH_COST,
    rows: { read: 40, written: 7 },
  },
  "ci/step": {
    kind: "must-not-be-lost",
    why: "It is what starts a run's next jobs once those they need are over, and lets the next of its concurrency group go: lost, the run waits until something else of it changes, which may be never. It's queued because it calls the planner. Its receiver never throws: a failed call arms its own retry.",
    cost: CiStepOps.STEP_COST,
  },
  "ci/pump": {
    kind: "must-not-be-lost",
    why: "It is the only starter, watcher and stopper of jobs' containers: lost, the mark (ci_pump) stays set, nothing arms another for a later time, jobs wait for good and those that are over keep their places. It's queued because it's scheduled and calls out. Its receiver never throws: what fails is tried again at its own time.",
    cost: CiPumpOps.PUMP_COST,
  },
  "ci/learn": {
    kind: "must-not-be-lost",
    why: "It is what puts a new schedule on the clock and takes a deleted one off: lost, a schedule waits for the next push to the default branch. Its receiver never throws: a failed read queues its own retry, for 6 hours.",
    // The engine's read of the workflow files.
    cost: 1,
    rows: { read: 40, written: 5 },
  },
  "ci/trigger": {
    kind: "must-not-be-lost",
    why: "It is the only thing that starts an issue's or a comment's workflows: lost, the run never happens and nothing says so. Its receiver never throws: a failed call queues its own retry, for 6 hours.",
    // The engine's read, when ci/learn hasn't made it yet, and the names in the event's body.
    cost: 2,
  },
  "ci/schedule": {
    kind: "must-not-be-lost",
    why: "It is the repository's clock: lost, its armed mark stays set and no schedule runs again until one is added. SQL only, so it has nothing to fail on.",
    cost: 0,
  },
  "ci/charge": {
    kind: "must-not-be-lost",
    why: "It is the only record of a finished attempt's minutes: lost, the payer is never charged for them and the plan's CI cap and its notices never see them.",
    // The Tenant's charge.
    cost: 1,
  },
  "ci/prune": {
    kind: "must-not-be-lost",
    why: "It is the only deleter of expired CI logs and logs ZIPs: lost, the armed mark stays set, nothing arms another, and expired bytes stay in R2 for good. It's queued because it's scheduled: for the oldest kept log's expiry, at most daily unless a step found a full batch. Its receiver never throws: a failed delete arms its own retry.",
    // One EngineService /logs/delete of at most PRUNE_BATCH keys.
    cost: 1,
  },
  "ci/drop-parts": {
    kind: "may-be-dropped",
    why: "The parts are a copy of the whole log, read only while the job ran: lost, they stay in R2 until the bucket's lifecycle rule on ci/ takes them, and no reader sees a difference. Its receiver never throws.",
    // One EngineService /logs/delete of at most MAX_LOG_PARTS keys.
    cost: 1,
  },
  "ci/expire-artifacts": {
    kind: "must-not-be-lost",
    why: "One waits for the repository, for the next artifact to expire, and each step queues the next: lost, nothing expires until another artifact is uploaded, and what's past its expiry stays downloadable and billed. Its bytes go through releases/delete-objects, which retries. Its receiver never throws.",
    // SQL only: the deletes and settles are queued.
    cost: 0,
  },
  "ci/abandon-artifact": {
    kind: "must-not-be-lost",
    why: "Scheduled for when the job's claims are dead: the only thing that fails an artifact upload nobody finished and aborts it in R2 before its retention runs out. Lost, its multipart upload stays open until the bucket's abort rule. Its receiver never throws.",
    // R2's abort.
    cost: 1,
  },
  "ci/abandon-cache": {
    kind: "must-not-be-lost",
    why: "Scheduled for STALE_UPLOAD_MS after the reservation: the only thing that fails a cache upload nobody finished, gives its hold back and aborts it in R2. Lost, its multipart upload stays open until the bucket's abort rule. Its receiver never throws.",
    // R2's abort.
    cost: 1,
  },
};

export type {
  CiMessage as Message,
  CiDispatchMessage as DispatchMessage,
  CiPruneMessage as PruneMessage,
};
export { receiveCiMessage as receive, ciPolicies as policies };
