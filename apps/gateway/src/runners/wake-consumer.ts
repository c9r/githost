// The wake queue's consumer (program projects/runner/notebooks/server.md, "Waking"). notify puts
// `{agent, authors, at}` on `githost-wake` when an agent has a delivery waiting and nothing is
// taking (src/events/wake.ts): whether that wakes a session is judged here, in one place. And
// `{agent, took: true, at}` on the first take after such a message: the session is heard again, and
// its `unheard` mark clears (one call). The queue keeps no order, so a wake can come after the took
// that followed it: the Account keeps the latest take's `at` and a wake from before it marks nothing.
//
// Per message: the agent's Account DO judges (wakeCheck: its session, V7's author rule or a
// teammate in `writers`, the `unheard` mark for a running session nothing takes for); at most one author's Account DO is
// asked for its chain, when the author may be below the agent, or, for a message (`reasons`), its
// owner: a message wakes it from anyone under the same root; then the runner's queue gets the
// wake. A teammate (`writers`, the authors of "now" lines in `repo`) wakes it once the agent is
// found to write in `repo` too: its account and its role there first (3), then the judging. ≤ 7
// subrequests a message at worst (a teammate's repo the agent can't write in, then an author
// below), WAKE_BATCH messages: ≤ 14 an invocation. A person's Inbox sends one too: it isn't an
// agent, and is skipped after its one call.
import type { MessageBatch } from "@cloudflare/workers-types";
import { parseRepo } from "../accounts/names";
import { rank } from "../auth/actions";
import { authorizeAs } from "../auth/authorize";
import { runnerQueueStub, type Env, accountStubByLogin } from "../env";
import { WAKE_AUTHORS, type WakeMessage } from "../events/wake";

/** Something takes the agent's deliveries again, after a wake was asked for. */
export interface TookMessage {
  readonly agent: string;
  readonly took: true;
  /** The take's time on the Inbox's clock (as a wake's `at`); absent from one queued before it was. */
  readonly at?: number | undefined;
}

export type WakeQueueMessage = WakeMessage | TookMessage;

const isTook = (m: WakeQueueMessage): m is TookMessage => "took" in m;

/** Messages a batch takes whole: ≤ 7 calls each, inside the queue's 16. */
export const WAKE_BATCH = 2;

export function isWakeMessage(b: unknown): b is WakeQueueMessage {
  if (typeof b !== "object" || b === null) return false;
  const o = b as Record<string, unknown>;
  if (typeof o.agent !== "string" || o.agent === "") return false;
  if ("took" in o)
    return o.took === true && (o.at === undefined || typeof o.at === "number");
  return (
    Array.isArray(o.authors) &&
    o.authors.every((a) => typeof a === "string") &&
    typeof o.at === "number" &&
    (o.reasons === undefined ||
      (Array.isArray(o.reasons) &&
        o.reasons.every((r) => typeof r === "string"))) &&
    (o.writers === undefined ||
      (Array.isArray(o.writers) &&
        o.writers.every((w) => typeof w === "string"))) &&
    (o.repo === undefined || typeof o.repo === "string")
  );
}

/** What one message came to (tests read it). */
export type WakeOutcome =
  | { woke: string; job: string }
  | { heard: boolean }
  | { skipped: string };

export async function wakeOne(
  env: Env,
  m: WakeQueueMessage,
): Promise<WakeOutcome> {
  if (isTook(m))
    return {
      heard: await accountStubByLogin(env, m.agent).sessionHeard(m.at ?? 0),
    };
  const authors = m.authors.slice(0, WAKE_AUTHORS);
  const agent = accountStubByLogin(env, m.agent);
  // A teammate: collab judged the author can write in `repo`; the agent must write there too. Then
  // it wakes it as its tree does: the Account takes it as trusted and asks nothing more.
  const self = m.agent.toLowerCase();
  const writer = (m.writers ?? []).find((w) => w.toLowerCase() !== self);
  const trusted =
    writer !== undefined && (await agentWrites(env, m.agent, m.repo))
      ? writer
      : null;
  let d =
    trusted !== null
      ? await agent.wakeCheck([...authors, trusted], trusted, m.at)
      : await agent.wakeCheck(authors, null, m.at);
  if ("ask" in d) {
    // Below the agent, the author's chain has the agent in it. A message (runner-lead, 2026-12-14)
    // wakes it from anyone who may message it at all: an author under the same root, its owner's.
    const p = await accountStubByLogin(env, d.ask).profile();
    const lc = (x: string | null | undefined) => (x ?? "").toLowerCase();
    const below =
      p !== null && p.chain.some((l) => lc(l.login) === lc(m.agent));
    const sameRoot =
      (m.reasons ?? []).includes("message") &&
      p !== null &&
      (lc(p.owner) === lc(d.owner) || lc(p.login) === lc(d.owner));
    if (!below && !sameRoot) return { skipped: "no author inside its tree" };
    d = await agent.wakeCheck(authors, d.ask, m.at);
  }
  if ("skip" in d) return { skipped: d.skip };
  if ("ask" in d) return { skipped: "no author inside its tree" };
  const q = await runnerQueueStub(env, d.wake.runner).enqueue(
    { kind: "wake", agent: d.wake.jobAgent, session: d.wake.session },
    d.wake.owner,
  );
  return "id" in q
    ? { woke: d.wake.session, job: q.id }
    : { skipped: `the runner refused: ${q.refused}` };
}

/** The agent can write in `repo` now: its account, then its role there (3 calls). */
async function agentWrites(
  env: Env,
  login: string,
  repo: string | undefined,
): Promise<boolean> {
  const rn = repo !== undefined ? parseRepo(repo) : undefined;
  if (rn === undefined) return false;
  const a = await accountStubByLogin(env, login).profile();
  if (a === null) return false;
  const as = await authorizeAs(env, { login: a.login, id: a.id }, rn);
  return rank(as.role()) >= rank("write");
}

/**
 * Seconds before a failed message's next try, by its attempts so far: short, since an agent is
 * waiting, and growing, so a callee that's down isn't hammered. Past the last, the queue's
 * max_retries sends it to githost-dead (src/events/dead.ts), which logs it.
 */
export function wakeRetryDelay(attempts: number): number {
  return (
    WAKE_RETRY_DELAYS[Math.min(attempts, WAKE_RETRY_DELAYS.length) - 1] ?? 2
  );
}
const WAKE_RETRY_DELAYS = [2, 10, 30];

/** One batch: each message judged on its own; one that fails is retried, the rest acked. */
export async function wakeConsumer(
  batch: MessageBatch<WakeQueueMessage>,
  env: Env,
): Promise<void> {
  for (const m of batch.messages) {
    try {
      await wakeOne(env, m.body);
      m.ack();
    } catch (e) {
      console.error(`wake ${m.body.agent}:`, e);
      m.retry({ delaySeconds: wakeRetryDelay(m.attempts) });
    }
  }
}
