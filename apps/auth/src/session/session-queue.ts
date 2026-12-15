// The session aspect's Workers Queue consumers (backend-queue): what repo tells Account by queue
// (lib's Inbound; repo never calls auth). Ported from the gateway's src/runners/wake-consumer.ts.
//
// githost-wake: the agent's Inbox has a delivery waiting and nothing takes it (`wake`), or something
// took again after one (`took`). Per wake: the agent's Account judges (POST /session/wake-check).
// When its tree doesn't settle it, a teammate in the wake's `writers` wakes it once the agent writes
// in the wake's `repo` too (the gateway's wake consumer since runner-lead's 8de9128e1): the repo's
// Tenant says the agent's own role there (GET /reach/role, S(auth, wake) acting for the agent), and
// at write or above the agent judges again with that writer as trusted. Otherwise at most once an
// author's Account says its chain and owner (GET /tree), and the agent judges again with them (a
// message wakes it from an agent of the same owner, as the gateway's did). Then the runner's
// RunnerQueue gets the wake. ≤ 5 calls a message (check, Tenant, tree, check, enqueue at worst: a
// writer where the agent can't write, then an author below); a took is 1 (POST /session/heard).
//
// githost-session-moved: a runner moved a session; the agent's Account applies it if its seq is
// newer (POST /session/moved, which tells the agent's Inbox of a move to asleep). 1 call a message.
//
// Each message is acked or retried on its own. A message no consumer accepts, or a refusal that
// will answer the same next time (a 4xx: the agent is gone, the runner refused), is acked and
// logged. Anything else (a 408 or 429 among them) is retried after 2, 10, then 30 s, and past the queue's max_retries goes to
// githost-dead (resources.ts), which logs it.
//
// TODO(plat-retire): wire both into the auth Worker's queue() switch on batch.queue (src/index.ts),
// which plat-retire is adding: Inbound.WAKE_QUEUE → consumeWakes, Inbound.SESSION_MOVED_QUEUE →
// consumeSessionMoves.
import type { MessageBatch } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as TenantClient from "@githost/repo/tenant";
import * as AgentsClient from "../agents/agents-client.ts";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import type * as Session from "./session.ts";
import * as SessionClient from "./session-client.ts";

/** What one wake message came to (tests read it). */
type WakeOutcome =
  | { readonly woke: string; readonly job: string }
  | { readonly heard: true }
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

/**
 * An author's chain and owner, as its own Account says them (GET /tree): no chain and no owner for a
 * person or an account with no tree (404), which puts it below nothing and under no one's root.
 */
async function standingOf(
  env: Env,
  author: number,
  agentId: number,
): Promise<Session.WakeAsked> {
  const token = await sealFor(env, "inbox/wake", "auth", agentId);
  try {
    const tree = await AgentsClient.getTree(
      { AccountDomain: env.AccountDomain, token },
      { accountId: author },
    );
    return { id: author, chain: tree.chain, ownerId: tree.ownerId };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { id: author, chain: [], ownerId: null };
    throw error;
  }
}

/**
 * The agent writes in the wake's repository: its own role there, over its chain and grant, as the
 * repository's Tenant says it (GET /reach/role, which takes auth's `wake` only for the agent the seal
 * acts for), is write or above. One call. A chain past the Tenant's MAX_CHAIN, or a refusal that
 * will answer the same (the repository gone, the Tenant refusing), is no: the writer is judged as any
 * author is.
 */
async function agentWrites(
  env: Env,
  token: string,
  agentId: number,
  repo: Inbound.WakeRepo,
  agent: Session.WakeGo,
): Promise<boolean> {
  if (agent.chain.length > TenantClient.Reach.MAX_CHAIN) return false;
  try {
    const answer = await TenantClient.role(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: repo.tenantId },
      {
        repoId: repo.repoId,
        accountId: agentId,
        chain: agent.chain,
        homeId: agent.ownerId,
      },
    );
    return answer.role !== null && WRITES.has(answer.role);
  } catch (error) {
    if (isFinal(error)) return false;
    throw error;
  }
}

/** The roles that write in a repository (Tenant's Reach.ROLES from write up). */
const WRITES: ReadonlySet<TenantClient.Reach.Role> = new Set(
  TenantClient.Reach.ROLES.slice(TenantClient.Reach.ROLES.indexOf("write")),
);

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
  if (message.kind === "took") {
    await SessionClient.sessionHeard(access, ref, { at: message.at });
    return { heard: true };
  }
  const body: Session.WakeCheckBody = {
    authors: message.authors,
    at: message.at,
    reasons: message.reasons,
    writer: null,
    asked: null,
  };
  let check = await SessionClient.wakeCheck(access, ref, body);
  // Its tree doesn't settle it. A teammate (the Inbox judged it writes in `repo`) wakes it as its
  // tree does where the agent writes too; else the author is asked about, once.
  const writer =
    message.repo === undefined
      ? undefined
      : (message.writers ?? []).find((w) => w !== message.agentId);
  const repoToken = await sealFor(env, "wake", "repo", message.agentId);
  if (
    check.wake &&
    check.ask !== null &&
    writer !== undefined &&
    message.repo !== undefined &&
    (await agentWrites(env, repoToken, message.agentId, message.repo, check))
  )
    check = await SessionClient.wakeCheck(access, ref, { ...body, writer });
  else if (check.wake && check.ask !== null)
    check = await SessionClient.wakeCheck(access, ref, {
      ...body,
      asked: await standingOf(env, check.ask, message.agentId),
    });
  if (!check.wake) return { skipped: check.why };
  if (check.ask !== null) return { skipped: "not-trusted" };
  const queue = {
    RunnerQueueDomain: env.RunnerQueueDomain,
    token: repoToken,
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

/** One githost-session-moved message: its agent's Account applies it. */
async function moveOne(
  env: Env,
  message: Inbound.SessionMovedMessage,
): Promise<void> {
  await SessionClient.sessionMoved(
    {
      AccountDomain: env.AccountDomain,
      token: await sealFor(env, "runner-queue/moved", "auth", message.agentId),
    },
    { accountId: message.agentId },
    message,
  );
}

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
        console.error(batch.queue + ": refused", error);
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
  await consume(env, batch, Inbound.isSessionMovedMessage, moveOne);
}

export type { WakeOutcome };
export { consumeSessionMoves, consumeWakes, moveOne, retryDelay, wakeOne };
