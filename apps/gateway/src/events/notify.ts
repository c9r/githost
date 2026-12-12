// Notifications (MODEL.md §5, `notify`).
//
// `notify` consumer (batch ≤ 10 events): recipients = `notify.participants` (≤ 50 per event),
// then the members of `@org/team` mentions (expanded by the Index in the same call), minus the
// actor, and, for involvement search (search/involve.ts), everyone the item's snapshot involves
// and the owners of the agents among them (one DB_ACCOUNTS query), minus anyone who can't read
// the repository (one Index DO call for the whole batch), → one `notify-deliver` message each
// (notification, snapshot or both), in sendBatches of ≤ 100 and ≤ 240 KB, at most DELIVER_BYTES
// an invocation: at most 1 + 1 + 9 = 11 subrequests.
// `notify-deliver` consumer (batch ≤ 10): one Inbox DO call per message.
// Watchers aren't a thing yet; when they are, the Repo DO pages them (500 per step) here.

import type { Env } from "../env";
import { indexStub } from "../env";
import { byteSize, handleOf, MAX_BATCH_BYTES, type NotifySpec, type QueueBody, type RepoEvent } from "./emit";
import { INVOLVE, type InvolveMessage, peopleOf } from "../search/involve";
import { lookupAccounts } from "../registry-client";
import type { Readers } from "./index-do";
import type { Delivery } from "./inbox";

type Participant = NotifySpec["participants"][number];

const PER_EVENT = 50;
const SEND = 100;
/** Events per invocation, whatever the batch size: 10 × 50 recipients, in sendBatches of ≤100 and ≤240 KB. */
export const NOTIFY_EVENTS = 10;
/** Delivery bytes one invocation sends (involvement snapshots make deliveries larger): ≤ 8 sendBatches. */
export const DELIVER_BYTES = 8 * MAX_BATCH_BYTES;

/** Retries while the Index catches up on a repository's earlier events (then it delivers anyway). */
const CATCH_UP_TRIES = 8;

export async function notifyConsumer(batch: MessageBatch<QueueBody | InvolveMessage>, env: Env): Promise<void> {
  const all = batch.messages.filter((m) => {
    const b = m.body;
    if (b.type === INVOLVE) return true;
    return b.type !== "githost.state" && (!!(b as RepoEvent).notify || !!(b as RepoEvent).involved);
  }) as Message<RepoEvent | InvolveMessage>[];
  // Past the cap (a batch larger than configured): come back for the rest.
  for (const m of all.slice(NOTIFY_EVENTS)) m.retry();
  const msgs = all.slice(0, NOTIFY_EVENTS);
  if (!msgs.length || !env.NOTIFY_DELIVER) return;
  // Involvement (search/involve.ts): everyone the item involves, and the owners of the agents
  // among them (one DB_ACCOUNTS query for the batch), get the snapshot.
  const people = msgs.map((m) => (m.body.involved ? peopleOf(m.body.involved) : []));
  const owners = await agentOwners(env, [...new Set(people.flat())]);
  // The router sends each event to the index and here at once: who may read the repository is
  // only known once the Index has applied the events before this one (a new repository's grants).
  // `@org/team` participants (reason team_mention) are teams, not logins: the Index expands them to
  // their members in the same call, so a mention costs no subrequest of its own.
  const isTeam = (p: Participant) => p.reason === "team_mention" && p.login.includes("/");
  const wanted = msgs.map((m, i) => {
    const ev = m.body;
    const ps = "notify" in ev && ev.notify ? ev.notify.participants : [];
    const teams = [...new Set(ps.filter(isTeam).map((p) => p.login.toLowerCase()))];
    const notified = ps.filter((p) => !isTeam(p) && (p.self || p.login !== (ev as RepoEvent).actor?.login)).map((p) => p.login);
    const involved = [...people[i], ...people[i].flatMap((l) => owners.get(l.toLowerCase()) ?? [])];
    return {
      repo: handleOf(ev.repo.full_name),
      seq: ev.type !== INVOLVE && m.attempts < CATCH_UP_TRIES ? (ev as RepoEvent).seq : undefined,
      logins: [...new Set([...notified, ...involved])].slice(0, PER_EVENT),
      ...(teams.length ? { teams, actor: (ev as RepoEvent).actor.login } : {}),
    };
  });
  const readers = (await indexStub(env).readersOf(wanted.filter((w) => w.logins.length || w.teams))) as Readers;
  const teamsOf = (readers as { teams?: Record<string, Record<string, string[]>> }).teams ?? {};
  const behind = new Set(readers.behind ?? []);
  const out: Delivery[] = [];
  let bytes = 0;
  msgs.forEach((m, i) => {
    if (wanted[i].seq !== undefined && behind.has(wanted[i].repo)) return m.retry({ delaySeconds: 1 });
    const ev = m.body;
    const repo = handleOf(ev.repo.full_name);
    const ok = new Set(readers[repo] ?? []);
    const mine = new Map<string, Delivery>();
    const subject = "notify" in ev && ev.notify ? ev.notify.subject : (ev as InvolveMessage).subject;
    const base = { event: ev.id, repo: ev.repo, subject, at: Date.parse(ev.at), ...("actor" in ev && ev.actor ? { actor: { login: ev.actor.login, type: ev.actor.type } } : {}) };
    const add = (login: string, part: Partial<Delivery>) => {
      const k = login.toLowerCase();
      const d = mine.get(k);
      if (d) return void Object.assign(d, { ...part, ...(d.reason ? { reason: d.reason } : {}) });
      if (mine.size < PER_EVENT) mine.set(k, { ...base, login, ...part });
    };
    // Notifications: people first, with their own reasons; then each mentioned team's members who aren't yet.
    if ("notify" in ev && ev.notify) {
      for (const p of ev.notify.participants)
        if (!isTeam(p) && !(p.login === ev.actor.login && !p.self) && ok.has(p.login)) add(p.login, { reason: p.reason });
      for (const p of ev.notify.participants)
        if (isTeam(p)) for (const login of teamsOf[repo]?.[p.login.toLowerCase()] ?? []) if (login !== ev.actor.login.toLowerCase()) add(login, { reason: "team_mention" });
    }
    if (ev.involved) for (const login of wanted[i].logins) if (ok.has(login)) add(login, { involved: ev.involved });
    const ds = [...mine.values()];
    const n = ds.reduce((t, d) => t + byteSize(d), 0);
    // Bounded sendBatches by construction: past the byte budget, the event comes back later.
    if (out.length && bytes + n > DELIVER_BYTES) return m.retry({ delaySeconds: 1 });
    out.push(...ds);
    bytes += n;
  });
  let chunk: Delivery[] = [];
  let size = 0;
  for (const d of out) {
    const n = byteSize(d);
    if (chunk.length && (chunk.length >= SEND || size + n > MAX_BATCH_BYTES)) {
      await env.NOTIFY_DELIVER.sendBatch(chunk.map((body) => ({ body, contentType: "json" as const })));
      (chunk = []), (size = 0);
    }
    chunk.push(d);
    size += n;
  }
  if (chunk.length) await env.NOTIFY_DELIVER.sendBatch(chunk.map((body) => ({ body, contentType: "json" as const })));
}

/** The User owners of the agents among `logins`, by agent login (lowercase). One DB_ACCOUNTS query; none for none. */
async function agentOwners(env: Env, logins: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!logins.length) return out;
  for (const a of await lookupAccounts(env, logins)) if (a.type === "Bot" && a.owner) out.set(a.login.toLowerCase(), [a.owner]);
  return out;
}

export function inboxStub(env: Env, login: string) {
  return env.INBOX.get(env.INBOX.idFromName(login.toLowerCase()));
}

export async function notifyDeliverConsumer(batch: MessageBatch<Delivery>, env: Env): Promise<void> {
  for (const m of batch.messages.slice(0, 10)) await inboxStub(env, m.body.login).deliver(m.body);
  for (const m of batch.messages.slice(10)) m.retry();
}

/** The most recipients one account notice reaches (one sendBatch). */
export const NOTICE_RECIPIENTS = 100;

/**
 * An account notice (subject type "AccountNotice": a plan's warning, billing) to `recipients`, a
 * person or an org's owners: one `notify-deliver` sendBatch (1 subrequest), whatever the org's
 * size. An org with more owners than NOTICE_RECIPIENTS reaches the first of them by login.
 * `event` is the notice's stable id: a resend (a retried caller, a redelivered message) is one
 * thread, deduplicated in the Inbox's write.
 */
export async function notifyAccount(
  env: Env,
  recipients: readonly string[],
  notice: { title: string; url: string },
  event: string,
  at = Date.now(),
): Promise<void> {
  if (!env.NOTIFY_DELIVER || !recipients.length) return;
  const to = [...recipients].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, NOTICE_RECIPIENTS);
  const body = (login: string): Delivery => ({ login, event, subject: { type: "AccountNotice", title: notice.title, url: notice.url }, reason: "account", at });
  await env.NOTIFY_DELIVER.sendBatch(to.map((login) => ({ body: body(login), contentType: "json" as const })));
}
