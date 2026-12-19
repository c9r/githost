// A container's machine, which is its agent's codespace (MECHANISMS.md §8): its state told to the
// agent's Account on a transition, and never again while nothing changes.
//
// What says what it is: the boot's ask (`Starting`), a githostd's report (`Available`, or what it says
// itself), and the engine's word that the container is gone (`Shutdown`, or `Failed` when nobody asked
// it to end). The runner row keeps what was last told, held in memory as `context.entity`, so a report
// that changes nothing reads and writes nothing for it.
//
// - await ports.sendMachine: one queue send, only on a transition. It's recorded once it's sent. One
//   that fails is recorded and queued as `machine/tell`, retried with backoff: the Account orders by
//   `at`, so one arriving after a newer transition changes nothing.
//
// Interleaving: requests run during the send. The caller's next word is compared with what's recorded,
// so two sends of one transition can cross; the second changes nothing at the Account.
import type * as Inbound from "@githost/lib/inbound";
import type { MachineState } from "@githost/lib/machine-state";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "./runner-queue-context.ts";
import type * as RunnerQueue from "./runner-queue.ts";
import * as RunnerSql from "./runner-queue-sql.ts";

interface MachineMessage {
  readonly type: "machine/tell";
  readonly told: Inbound.RunnerMachineMessage;
  readonly attempt: number;
}

const FIRST_MS = 2_000;
const MAX_MS = 10 * 60_000;

const retryIn = (attempt: number): number =>
  Math.min(MAX_MS, FIRST_MS * 2 ** attempt);

/** The machine is `state` as of `now`: told and kept if that's a transition. Never throws. */
async function noteMachine(
  context: Ctx.Context,
  state: MachineState,
  idleMinutes: number | null,
  now: number,
): Promise<void> {
  const { kind, agentId, runnerId, machineState, machineIdleMinutes } =
    context.entity;
  if (kind !== "container" || agentId === null) return;
  if (state === machineState && idleMinutes === machineIdleMinutes) return;
  const told: Inbound.RunnerMachineMessage = {
    kind: "runner/machine",
    agentId,
    runner: runnerId,
    state,
    idleMinutes,
    at: now,
  };
  let sent = true;
  try {
    await context.ports.sendMachine(told);
  } catch (error) {
    console.error("runner " + runnerId + ": telling its machine", error);
    sent = false;
  }
  context.storage.transactionSync(() => {
    const entity = RunnerSql.setMachine(context.sql, state, idleMinutes);
    if (entity !== undefined)
      context.entity = {
        ...context.entity,
        machineState: entity.machineState,
        machineIdleMinutes: entity.machineIdleMinutes,
      };
    if (!sent)
      QueueSql.enqueue<MachineMessage>(
        context.sql,
        { type: "machine/tell", told, attempt: 0 },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: now + retryIn(0),
        },
      );
  });
}

/** Its container was asked up: Starting, unless it's up already. */
async function noteAsked(context: Ctx.Context, now: number): Promise<void> {
  if (context.entity.machineState === "Available") return;
  await noteMachine(
    context,
    "Starting",
    context.entity.machineIdleMinutes,
    now,
  );
}

/**
 * Its githostd reported: what it says of its machine, or that it's up. Once its container is gone
 * (Shutdown or Failed), no report counts until it's asked up again (noteAsked, the only way a
 * container starts): a gone githostd's last report can reach here after the engine's word that it's
 * gone, and a retried one later still, and neither may bring it back (githostd-edge on #471).
 */
async function noteReport(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
): Promise<void> {
  const { machineState } = context.entity;
  if (machineState === "Shutdown" || machineState === "Failed") return;
  await noteMachine(
    context,
    report.machine?.state ?? "Available",
    report.machine?.idle_timeout_minutes ?? null,
    now,
  );
}

/** Its container is gone, or never came: Failed when nobody asked for that. */
async function noteGone(
  context: Ctx.Context,
  failed: boolean,
  now: number,
): Promise<void> {
  await noteMachine(
    context,
    failed ? "Failed" : "Shutdown",
    context.entity.machineIdleMinutes,
    now,
  );
}

async function receiveMachineMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: MachineMessage,
): Promise<void> {
  const { context } = access;
  try {
    await context.ports.sendMachine(message.told);
  } catch (error) {
    console.error(
      "runner " + context.entity.runnerId + ": telling its machine",
      error,
    );
    const attempt = message.attempt + 1;
    QueueSql.enqueue<MachineMessage>(
      context.sql,
      { ...message, attempt },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + retryIn(attempt),
      },
    );
  }
}

const machinePolicies: Queue.Policies<MachineMessage> = {
  "machine/tell": {
    kind: "must-not-be-lost",
    why: "A transition never told leaves the agent's codespace showing the wrong state until its next one. Queued only when the send itself failed.",
    cost: 1,
    // A send that fails again queues its successor (1 R, 2 W: the row and its index); one that lands writes nothing.
    rows: { read: 2, written: 2 },
  },
};

export type { MachineMessage as Message };
export {
  machinePolicies as policies,
  noteAsked,
  noteGone,
  noteReport,
  receiveMachineMessage as receive,
};
