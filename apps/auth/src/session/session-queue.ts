// The session aspect's Workers Queue consumers (backend-queue): what repo tells Account by queue
// (lib's Inbound; repo never calls auth). Ported from the gateway's src/runners/wake-consumer.ts.
//
// githost-wake: the agent's Inbox has a delivery waiting and nothing takes it (`wake`), something
// took again after one (`took`), nothing has listened for a while (`gone`), or lines only others
// asked for wait (`cover`: let in when a budget covers the agent, POST /session/covered then the
// Inbox's POST /let-in). Per wake: the agent's Account says whether its session wakes (POST
// /session/wake-check), whoever caused it; then the runner's RunnerQueue gets the wake. ≤ 2 calls a
// message; a took or a gone is 1 (POST /session/heard).
//
// githost-session-moved: a runner moved a session; the agent's Account applies it if its seq is
// newer (POST /session/moved, which tells the agent's Inbox of a move to asleep). 1 call a message.
//
// Each message is acked or retried on its own. A message no consumer accepts, or a refusal that
// will answer the same next time (a 4xx: the agent is gone, the runner refused), is acked and
// logged. Anything else (a 408 or 429 among them) is retried after 2, 10, then 30 s, and past the queue's max_retries goes to
// githost-dead (resources.ts), which logs it.
//
// The auth Worker's queue() (src/index.ts) routes each batch here by its queue.
import type { MessageBatch } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as InboxClient from "@githost/repo/inbox";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import * as SessionClient from "./session-client.ts";

/** What one wake message came to (tests read it). */
type WakeOutcome =
  | { readonly woke: string; readonly job: string }
  | { readonly heard: true }
  | { readonly letIn: true }
  | { readonly skipped: string };

/**
 * A refusal that answers the same however often it's asked: acked, not retried. A timeout (408) or
 * a throttle (429) is a 4xx that may pass later, so it's retried.
 */
const isFinal = (error: unknown): error is HttpError =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/** auth's service seal for a consumer's call, acting for the agent. */
async function sealFor(
  env: Env,
  purpose: string,
  aud: "auth" | "repo",
  agentId: number,
): Promise<string> {
  return await signService({
    keys: env.SERVICE_KEYS,
    purpose,
    aud: [aud],
    acting: { for: agentId },
    rid: crypto.randomUUID(),
  });
}

/** One githost-wake message: judged at the agent, and the wake queued on its runner. */
async function wakeOne(
  env: Env,
  message: Inbound.WakeQueueMessage,
): Promise<WakeOutcome> {
  const ref = { accountId: message.agentId };
  const access = {
    AccountDomain: env.AccountDomain,
    token: await sealFor(env, "inbox/wake", "auth", message.agentId),
  };
  if (message.kind === "took" || message.kind === "gone") {
    await SessionClient.sessionHeard(access, ref, {
      at: message.at,
      ...(message.kind === "gone" ? { gone: true } : {}),
    });
    return { heard: true };
  }
  if (message.kind === "cover") {
    if (!(await SessionClient.covered(access, ref)).covered)
      return { skipped: "no budget" };
    await InboxClient.letIn(
      {
        InboxDomain: env.InboxDomain,
        token: await sealFor(env, "let-in", "repo", message.agentId),
      },
      ref,
    );
    return { letIn: true };
  }
  const check = await SessionClient.wakeCheck(access, ref, {
    authors: message.authors,
    from: message.from,
    asked: message.asked,
    at: message.at,
  });
  if (!check.wake) return { skipped: check.why };
  const queue = {
    RunnerQueueDomain: env.RunnerQueueDomain,
    token: await sealFor(env, "wake", "repo", message.agentId),
  };
  try {
    const queued = await RunnerQueueClient.enqueue(
      queue,
      { runnerId: check.runner },
      {
        spec: { kind: "wake", agent: check.agent, session: check.session },
        agentId: message.agentId,
        ownerId: check.ownerId,
      },
    );
    return { woke: check.session, job: queued.jobId };
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return { skipped: "the runner refused: " + (error.type ?? "refused") };
    throw error;
  }
}

/** One githost-session-moved message: its agent's Account applies it, a move, a disk's mark, its machine's state or a remove's answer. */
async function moveOne(env: Env, message: RunnerMessage): Promise<void> {
  const access = {
    AccountDomain: env.AccountDomain,
    token: await sealFor(env, "runner-queue/moved", "auth", message.agentId),
  };
  const ref = { accountId: message.agentId };
  if (message.kind === "runner/disk")
    await SessionClient.runnerDisk(access, ref, message);
  else if (message.kind === "runner/machine")
    await SessionClient.runnerMachine(access, ref, message);
  else if (message.kind === "runner/removed")
    await SessionClient.runnerRemoved(access, ref, message);
  else await SessionClient.sessionMoved(access, ref, message);
}

/** What a runner's queue puts on githost-session-moved. */
type RunnerMessage =
  | Inbound.SessionMovedMessage
  | Inbound.RunnerDiskMessage
  | Inbound.RunnerMachineMessage
  | Inbound.RunnerRemovedMessage;

const isRunnerMessage = (v: unknown): v is RunnerMessage =>
  Inbound.isSessionMovedMessage(v) ||
  Inbound.isRunnerDiskMessage(v) ||
  Inbound.isRunnerMachineMessage(v) ||
  Inbound.isRunnerRemovedMessage(v);

const RETRY_DELAYS = [2, 10, 30];

/**
 * Seconds before a failed message's next try, by its attempts so far: short, since an agent is
 * waiting, and growing, so a callee that's down isn't hammered. Past the last, the queue's
 * max_retries sends it to githost-dead.
 */
function retryDelay(attempts: number): number {
  return (
    RETRY_DELAYS[Math.min(Math.max(attempts, 1), RETRY_DELAYS.length) - 1] ?? 2
  );
}

/** What a consumer does with one accepted message. */
type Handle<M> = (env: Env, message: M) => Promise<unknown>;

/** A batch: each message on its own, acked when done or refused for good, else retried. */
async function consume<M>(
  env: Env,
  batch: MessageBatch<unknown>,
  accepts: (body: unknown) => body is M,
  handle: Handle<M>,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!accepts(body)) {
      console.error(batch.queue + ": a message no consumer accepts");
      message.ack();
      continue;
    }
    try {
      await handle(env, body);
      message.ack();
    } catch (error) {
      if (isFinal(error)) {
        // The status and type, which an HttpError's message alone leaves out: a refusal names itself.
        console.error(
          batch.queue + ": refused",
          error instanceof HttpError
            ? String(error.status) + " " + (error.type ?? "-")
            : "",
          error,
        );
        message.ack();
      } else {
        console.error(batch.queue + ": failed", error);
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }
  }
}

/** githost-wake's batch. */
async function consumeWakes(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isWakeQueueMessage, wakeOne);
}

/** githost-session-moved's batch. */
async function consumeSessionMoves(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, isRunnerMessage, moveOne);
}

export type { WakeOutcome };
export {
  consume,
  consumeSessionMoves,
  consumeWakes,
  moveOne,
  retryDelay,
  wakeOne,
};
