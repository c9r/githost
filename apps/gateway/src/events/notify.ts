// Notifications (MODEL.md §5, `notify`).
//
// `notify` consumer (batch ≤ 10 events): recipients = `notify.participants` (≤ 50 per event),
// minus the actor, minus anyone who can't read the repository (one Index DO call for the whole
// batch), → one `notify-deliver` message each, in sendBatches of ≤ 100: at most 6 subrequests.
// `notify-deliver` consumer (batch ≤ 10): one Inbox DO call per message.
// Watchers aren't a thing yet; when they are, the Repo DO pages them (500 per step) here.

import type { Env } from "../env";
import { indexStub } from "../env";
import { handleOf, type QueueBody, type RepoEvent } from "./emit";
import type { Delivery } from "./inbox";

const PER_EVENT = 50;
const SEND = 100;
/** Events per invocation, whatever the batch size: 10 × 50 recipients = 5 sendBatches + 1 Index call. */
export const NOTIFY_EVENTS = 10;

/** Retries while the Index catches up on a repository's earlier events (then it delivers anyway). */
const CATCH_UP_TRIES = 8;

export async function notifyConsumer(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  const all = batch.messages.filter((m) => m.body.type !== "githost.state" && !!(m.body as RepoEvent).notify) as Message<RepoEvent>[];
  // Past the cap (a batch larger than configured): come back for the rest.
  for (const m of all.slice(NOTIFY_EVENTS)) m.retry();
  const msgs = all.slice(0, NOTIFY_EVENTS);
  if (!msgs.length || !env.NOTIFY_DELIVER) return;
  // The router sends each event to the index and here at once: who may read the repository is
  // only known once the Index has applied the events before this one (a new repository's grants).
  const wanted = msgs.map((m) => ({
    repo: handleOf(m.body.repo.full_name),
    seq: m.attempts < CATCH_UP_TRIES ? m.body.seq : undefined,
    logins: [...new Set(m.body.notify!.participants.filter((p) => p.self || p.login !== m.body.actor.login).map((p) => p.login))].slice(0, PER_EVENT),
  }));
  const readers = (await indexStub(env).readersOf(wanted.filter((w) => w.logins.length))) as Record<string, string[]> & { behind?: string[] };
  const behind = new Set(readers.behind ?? []);
  const evs: RepoEvent[] = [];
  msgs.forEach((m, i) => {
    if (wanted[i].seq !== undefined && behind.has(wanted[i].repo)) m.retry({ delaySeconds: 1 });
    else evs.push(m.body);
  });
  const out: Delivery[] = [];
  for (const ev of evs) {
    const ok = new Set(readers[handleOf(ev.repo.full_name)] ?? []);
    const seen = new Set<string>();
    for (const p of ev.notify!.participants) {
      if ((p.login === ev.actor.login && !p.self) || !ok.has(p.login) || seen.has(p.login) || seen.size >= PER_EVENT) continue;
      seen.add(p.login);
      out.push({ login: p.login, event: ev.id, repo: ev.repo, subject: ev.notify!.subject, reason: p.reason, actor: { login: ev.actor.login, type: ev.actor.type }, at: Date.parse(ev.at) });
    }
  }
  for (let i = 0; i < out.length; i += SEND)
    await env.NOTIFY_DELIVER.sendBatch(out.slice(i, i + SEND).map((body) => ({ body, contentType: "json" as const })));
}

export function inboxStub(env: Env, login: string) {
  return env.INBOX.get(env.INBOX.idFromName(login.toLowerCase()));
}

export async function notifyDeliverConsumer(batch: MessageBatch<Delivery>, env: Env): Promise<void> {
  for (const m of batch.messages.slice(0, 10)) await inboxStub(env, m.body.login).deliver(m.body);
  for (const m of batch.messages.slice(10)) m.retry();
}
