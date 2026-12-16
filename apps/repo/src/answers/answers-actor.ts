// The answers aspect's actor messages (queue.ts's conventions): answers/late, an answer a rebuild
// found changed (AnswersOps.late); and answers/mark, one belief. The agent's
// home keeps its statuses, and the repository whose issue one named keeps a copy, so each says which
// guesses were answered: whoever reads them isn't shown an answered guess as an open one. What's
// marked is read when the message runs, not when it was queued, so a repeat or an answer that changed
// meanwhile ends the same.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as SaidOps from "../said/said-ops.ts";
import * as AnswersOps from "./answers-ops.ts";
import * as AnswersSql from "./answers-sql.ts";
import * as Answers from "./answers.ts";

type AnswersMessage = Answers.MarkMessage | Answers.LateMessage;

/** Attempts in all; the first retry a minute on, doubling. */
const MARK_TRIES = 6;
const MARK_RETRY_MS = 60_000;

async function mark(context: Repo.Context, belief: string): Promise<void> {
  const guess = Answers.parseBelief(belief);
  if (guess === undefined) return;
  const login = guess.owner + "/" + guess.agent;
  const ids = await context.ports.directory.ids([guess.owner, login]);
  const homeId = ids.get(guess.owner);
  const agentId = ids.get(login);
  // Nobody by that name is at work: a retired agent's statuses are read as history.
  if (homeId === undefined || agentId === undefined) return;
  const given = AnswersSql.selectAnswering(context.sql, belief);
  const answer =
    given === undefined ? null : { at: given.at, byId: given.byId };
  await context.ports.tenant.markAnswered(homeId, guess.statusId, {
    repoId: context.entity.repoId,
    agentId,
    n: guess.n,
    answer,
  });
  SaidOps.answered(
    context,
    { homeId, statusId: guess.statusId },
    { agentId, n: guess.n },
    given === undefined
      ? null
      : { at: given.at, path: given.path, byId: given.byId },
    false,
  );
}

/** Never throws: a refusal is logged and dropped, a failure that may pass is tried by a copy of itself. */
async function receiveMark(
  context: Repo.Context,
  message: Answers.MarkMessage,
): Promise<void> {
  try {
    await mark(context, message.belief);
  } catch (error) {
    const refused = error instanceof HttpError && error.status < 500;
    if (refused || message.tries + 1 >= MARK_TRIES) {
      console.error("answers/mark: " + message.belief + " not marked", error);
      return;
    }
    console.error("answers/mark: " + message.belief + " again later", error);
    QueueSql.enqueue(
      context.sql,
      { ...message, tries: message.tries + 1 } satisfies Answers.MarkMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + MARK_RETRY_MS * 2 ** message.tries,
      },
    );
  }
}

async function receiveAnswersMessage(
  { context }: Queue.ReceiveAccess<Repo.Context>,
  message: AnswersMessage,
): Promise<void> {
  switch (message.type) {
    case "answers/mark":
      return receiveMark(context, message);
    case "answers/late":
      return AnswersOps.late(context, message.path, Date.now());
  }
}

const answersPolicies: Queue.Policies<AnswersMessage> = {
  "answers/mark": {
    kind: "must-not-be-lost",
    why: "Lost, a guess someone answered would be shown as open wherever the agent's statuses are. The receiver never throws: a refusal is logged and dropped, a failure that may pass is retried by a copy of itself, backing off, MARK_TRIES in all. The directory's ids of the agent and its owner 1, the agent's home 1 (which tells the repository whose issue the status named, when that's another).",
    cost: 2,
  },
  "answers/late": {
    kind: "may-be-dropped",
    why: "An answer that a rebuild of the record's index found changed. Dropped only after its attempts all failed; the file's next change tells it. The directory's ids of the agent 2, and whether they're at work still 1.",
    cost: 3,
  },
};

export type { AnswersMessage as Message };
export {
  MARK_TRIES,
  receiveAnswersMessage as receive,
  answersPolicies as policies,
};
