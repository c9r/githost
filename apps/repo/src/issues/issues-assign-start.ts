// Assigning is handing over (program#393 journey 4): an issue or a pull request assigned to an
// agent starts that agent with it as its goal, as the assigner, within what they could start by hand.
// githost's default, with no setting: someone who doesn't want an agent started doesn't assign it,
// or narrows that agent (program projects/platform/notebooks/assign-starts.md has the decisions).
//
// `recorded`, from the issue's own write (issues-ops emit), in its transaction, with no call: only an
// assignment by a writer here acting as themselves on a credential that could start an agent by hand
// (a mod's act, a credential that can't push, a fine-grained token, a connector: none of these start an
// agent), to an agent other than the assigner, queues one `issues/assign-start`. An issue file's
// assignee line starts nothing: anyone can write one. Several agents assigned at once are a message each, so nothing fans out.
// `issues/assign-start`: the owner's and assigner's logins (directory 1), then the start on
// githost-mod-start (1) for auth to check at the agent and answer the assigner if it can't.
import { isAgentId } from "@githost/directory/read";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";

/** Tries of one start when a call it makes doesn't answer: as a hook's start (pushhooks-events.ts). */
const TRIES = 11;

/** When a message tried `attempt` times goes again: a minute on, doubling, at most half an hour. */
const againAt = (attempt: number): number =>
  Date.now() + Math.min(60_000 * 2 ** (attempt - 1), 1_800_000);

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface AssignStartMessage {
  readonly type: "issues/assign-start";
  /** The assignment's event in the repository's log: what keys the start. */
  readonly seq: number;
  readonly number: number;
  readonly pull: boolean;
  readonly agentId: number;
  /** The assigner, and whether they're an agent (an account with an owner). */
  readonly by: number;
  readonly byAgent: boolean;
  readonly at: number;
  readonly attempt: number;
}

/**
 * An event was recorded: an assignment of an agent by a writer queues its start. Local SQL only.
 * The agent itself (an agent assigning itself is running already), githost's own acts and CI jobs'
 * (no account), a retired agent's work handed back, and anyone whose act a hook would hear only as a
 * stranger's, a mod's or a credential's that can't push start nothing. Nor does a credential that
 * couldn't start an agent by hand (a fine-grained token, a connector, however wide): it mustn't reach
 * further through an assignment than it could directly (rev-auth on githost#137).
 */
function recorded(
  sql: SqlStorage,
  seq: number,
  event: Events.Def,
  /** A writer here acting as themselves, on a credential that could start an agent by hand. */
  starts: boolean,
  now: number,
): void {
  if (event.type !== "issues.assigned" && event.type !== "pulls.assigned")
    return;
  if (!starts) return;
  const { actor, subject } = event;
  if (actor === null || actor.accountId <= 0) return;
  // A retired agent's work handed back to whoever it answered to is theirs to take up, not a start.
  if (event.payload["handedFrom"] !== undefined) return;
  const assignee = event.payload["assignee"];
  if (
    typeof assignee !== "number" ||
    !isAgentId(assignee) ||
    assignee === actor.accountId
  )
    return;
  if (
    (subject.kind !== "issue" && subject.kind !== "pull") ||
    !/^[1-9][0-9]*$/.test(subject.id)
  )
    return;
  QueueSql.enqueue<AssignStartMessage>(
    sql,
    {
      type: "issues/assign-start",
      seq,
      number: Number(subject.id),
      pull: subject.kind === "pull",
      agentId: assignee,
      by: actor.accountId,
      byAgent: actor.ownerId !== null,
      at: now,
      attempt: 1,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Where a start goes: the port's, else the queue auth consumes. */
async function send(
  context: Repo.Context,
  message: Inbound.AssignStartMessage,
): Promise<void> {
  if (context.ports.starts !== undefined)
    return context.ports.starts.send(message);
  await context.env.ModStartQueue.send(message);
}

/** issues/assign-start: the logins it names, then the start to auth. Retries itself; never throws. */
async function receiveAssignStart(
  context: Repo.Context,
  m: AssignStartMessage,
): Promise<void> {
  const { entity } = context;
  try {
    const logins = await context.ports.directory.logins([
      ...new Set([entity.ownerId, m.by]),
    ]);
    const owner = logins.get(entity.ownerId);
    const by = logins.get(m.by);
    if (owner === undefined)
      throw new Error("the repository's owner has no login");
    // An assigner since gone answers for nothing: there's no one to start it as, or to tell.
    if (by === undefined) return;
    await send(context, {
      kind: "assign-start",
      key: `a${String(entity.repoId)}.${String(m.seq)}`,
      agentId: m.agentId,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        name: `${owner}/${entity.name}`,
      },
      issue: m.number,
      pull: m.pull,
      by: { id: m.by, kind: m.byAgent ? "agent" : "user", login: by },
      at: m.at,
    });
  } catch (error) {
    if (m.attempt < TRIES)
      context.storage.transactionSync(() => {
        QueueSql.enqueue<AssignStartMessage>(
          context.sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
          },
        );
      });
    else
      console.error(
        `issues/assign-start: #${String(m.number)}'s start of agent ${String(m.agentId)} failed after ${String(TRIES)} tries: ${messageOf(error)}`,
      );
  }
}

const assignStartPolicies: Queue.Policies<AssignStartMessage> = {
  "issues/assign-start": {
    kind: "must-not-be-lost",
    why: "An assignment of an agent, off the write that made it: the owner's and assigner's logins, then the start on githost-mod-start for auth to check at the agent. Schedules its own retry; never throws.",
    // The directory 1, the queue 1.
    cost: 2,
  },
};

export type { AssignStartMessage as Message };
export {
  assignStartPolicies as policies,
  receiveAssignStart as receive,
  recorded,
};
