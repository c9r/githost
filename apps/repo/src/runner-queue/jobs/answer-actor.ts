// The jobs aspect's message: `jobs/answer`, a remove job's answer told to the agent's Account.
//
// A remove (a folder in the agent's home, asked for by its owner or someone above it) moves no
// session, so nothing else tells anyone how it went. Its answer, or its failure (given up on,
// unanswered), is queued here as the job finishes and sent on githost-session-moved as
// `runner/removed`; Account tells whoever asked, and the agent.
//
// - await ports.sendRemoved: one queue send.
//
// Must not be lost: whoever asked would never hear. A failed send is tried again with backoff.
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as JobsSql from "./jobs-sql.ts";

interface AnswerMessage {
  readonly type: "jobs/answer";
  readonly answer: Inbound.RunnerRemovedMessage;
  readonly attempt: number;
}

const FIRST_MS = 5_000;
const MAX_MS = 10 * 60_000;

/** In the caller's transaction: a remove job finished with `result`. */
function queueAnswer(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  result: RunnerQueue.JobResult,
  now: number,
): void {
  const spec = JobsSql.stored(job).spec;
  QueueSql.enqueue<AnswerMessage>(
    context.sql,
    {
      type: "jobs/answer",
      attempt: 0,
      answer: {
        kind: "runner/removed",
        agentId: job.agentId,
        runner: context.entity.runnerId,
        job: job.id,
        by: spec.by_id ?? null,
        path: spec.path ?? "",
        ok: result.ok,
        bytes: result.ok ? (result.reclaimed?.bytes ?? 0) : null,
        saved: result.ok ? (result.saved ?? true) : null,
        why: (result.ok ? result.why : result.error) ?? null,
        at: now,
      },
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

async function receiveAnswerMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: AnswerMessage,
): Promise<void> {
  const { context } = access;
  try {
    await context.ports.sendRemoved(message.answer);
  } catch (error) {
    console.error(
      "runner " + context.entity.runnerId + ": telling a remove's answer",
      error,
    );
    const now = Date.now();
    QueueSql.enqueue<AnswerMessage>(
      context.sql,
      { ...message, attempt: message.attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + Math.min(MAX_MS, FIRST_MS * 2 ** message.attempt),
      },
    );
  }
}

const answerPolicies: Queue.Policies<AnswerMessage> = {
  "jobs/answer": {
    kind: "must-not-be-lost",
    why: "A remove moves no session: unsent, whoever asked never hears whether the folder went.",
    cost: 1,
  },
};

export type { AnswerMessage as Message };
export {
  answerPolicies as policies,
  queueAnswer,
  receiveAnswerMessage as receive,
};
