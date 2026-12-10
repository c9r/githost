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

export async function notifyConsumer(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  const evs = batch.messages.map((m) => m.body).filter((b): b is RepoEvent => b.type !== "githost.state" && !!(b as RepoEvent).notify);
  if (!evs.length || !env.NOTIFY_DELIVER) return;
  const wanted = evs.map((ev) => ({
    repo: handleOf(ev.repo.full_name),
    logins: [...new Set(ev.notify!.participants.filter((p) => p.self || p.login !== ev.actor.login).map((p) => p.login))].slice(0, PER_EVENT),
  }));
  const readers = (await indexStub(env).readersOf(wanted.filter((w) => w.logins.length))) as Record<string, string[]>;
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
