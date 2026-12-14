// The wake queue's consumer (program projects/runner/notebooks/server.md, "Waking"). notify puts
// `{agent, authors, at}` on `githost-wake` when an agent has a delivery waiting and nothing is
// taking (src/events/wake.ts): whether that wakes a session is judged here, in one place.
//
// Per message: the agent's Account DO judges (wakeCheck: its session, V7's author rule, the
// `unheard` mark for a running session nothing takes for); at most one author's Account DO is
// asked for its chain, when the author may be below the agent; then the runner's queue gets the
// wake. ≤ 4 subrequests a message, WAKE_BATCH messages: ≤ 12 an invocation. A person's Inbox
// sends one too: it isn't an agent, and is skipped after its one call.
import { accountStub, runnerQueueStub, type Env } from "../env";
import type { WakeMessage } from "../events/wake";

/** Messages a batch takes whole: 4 calls each, inside the queue's 16. */
export const WAKE_BATCH = 3;

export function isWakeMessage(b: unknown): b is WakeMessage {
  if (typeof b !== "object" || b === null) return false;
  const o = b as Record<string, unknown>;
  return (
    typeof o.agent === "string" &&
    o.agent !== "" &&
    Array.isArray(o.authors) &&
    o.authors.every((a) => typeof a === "string") &&
    typeof o.at === "number"
  );
}

/** What one message came to (tests read it). */
export type WakeOutcome = { woke: string; job: string } | { skipped: string };

export async function wakeOne(env: Env, m: WakeMessage): Promise<WakeOutcome> {
  const authors = m.authors.slice(0, 4);
  const agent = accountStub(env, m.agent);
  let d = await agent.wakeCheck(authors, null);
  if ("ask" in d) {
    // Below the agent, the author's chain has the agent in it.
    const p = await accountStub(env, d.ask).profile();
    const below =
      p !== null &&
      p.chain.some((l) => l.login.toLowerCase() === m.agent.toLowerCase());
    if (!below) return { skipped: "no author inside its tree" };
    d = await agent.wakeCheck(authors, d.ask);
  }
  if ("skip" in d) return { skipped: d.skip };
  if ("ask" in d) return { skipped: "no author inside its tree" };
  const q = await runnerQueueStub(env, d.wake.runner).enqueue(
    { kind: "wake", agent: { login: d.wake.agent }, session: d.wake.session },
    d.wake.owner,
  );
  return "id" in q
    ? { woke: d.wake.session, job: q.id }
    : { skipped: `the runner refused: ${q.refused}` };
}

/** One batch: each message judged on its own; one that fails is retried, the rest acked. */
export async function wakeConsumer(
  batch: MessageBatch<WakeMessage>,
  env: Env,
): Promise<void> {
  for (const m of batch.messages) {
    try {
      await wakeOne(env, m.body);
      m.ack();
    } catch (e) {
      console.error(`wake ${m.body.agent}:`, e);
      m.retry();
    }
  }
}
