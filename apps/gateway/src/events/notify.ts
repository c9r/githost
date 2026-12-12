// Notifications (MODEL.md §5, `notify`).
//
// `notify` consumer (batch ≤ 10 events): recipients = `notify.participants` (≤ 50 per event),
// then the members of `@org/team` mentions (expanded by the repository's tenant in the same call),
// minus the actor, minus anyone who can't read the repository (one directory batch for tenants
// and site admins, then one Tenant DO call per tenant, ≤ NOTIFY_TENANTS; events of other tenants
// come back), → one `notify-deliver` message each, in sendBatches of ≤ 100: at most 12 subrequests.
// `notify-deliver` consumer (batch ≤ 10): one Inbox DO call per message.
// Watchers aren't a thing yet; when they are, the Repo DO pages them (500 per step) here.

import type { Env } from "../env";
import { tenantStub } from "../env";
import { ownersAndAdmins } from "../registry-client";
import { ACCEPTANCE_TENANT } from "../tenant";
import { handleOf, type NotifySpec, type QueueBody, type RepoEvent } from "./emit";
import type { Readers } from "./feed";
import type { Delivery } from "./inbox";

type Participant = NotifySpec["participants"][number];

const PER_EVENT = 50;
const SEND = 100;
/** Events per invocation, whatever the batch size: 10 × 50 recipients = 5 sendBatches. */
export const NOTIFY_EVENTS = 10;
/** Tenants per invocation (one readersOf each). */
export const NOTIFY_TENANTS = 6;

/** Retries while the repository's Tenant catches up on a repository's earlier events (then it delivers anyway). */
const CATCH_UP_TRIES = 8;

export async function notifyConsumer(batch: MessageBatch<QueueBody>, env: Env): Promise<void> {
  const all = batch.messages.filter((m) => m.body.type !== "githost.state" && !!(m.body as RepoEvent).notify) as Message<RepoEvent>[];
  // Past the cap (a batch larger than configured): come back for the rest.
  for (const m of all.slice(NOTIFY_EVENTS)) m.retry();
  const first = all.slice(0, NOTIFY_EVENTS);
  if (!first.length || !env.NOTIFY_DELIVER) return;
  // The router sends each event to the index and here at once: who may read the repository is
  // only known once the Tenant has applied the events before this one (a new repository's grants).
  // `@org/team` participants (reason team_mention) are teams, not logins: the Tenant expands them to
  // their members in the same call, so a mention costs no subrequest of its own.
  const isTeam = (p: Participant) => p.reason === "team_mention" && p.login.includes("/");
  // Each event's tenant (carried, or its owner's), and which participants are site admins: one batch.
  const ownerOf = (m: Message<RepoEvent>) => {
    const f = m.body.repo.full_name;
    return f.includes("/") ? f.slice(0, f.indexOf("/")) : "acceptance";
  };
  const dir = await ownersAndAdmins(
    env.DB_ACCOUNTS,
    first.filter((m) => !m.body.repo.tenant && ownerOf(m).toLowerCase() !== "acceptance").map(ownerOf),
    first.flatMap((m) => [m.body.actor.login, ...m.body.notify!.participants.map((p) => p.login)]),
  );
  const tenantOf = new Map<Message<RepoEvent>, number>();
  const msgs: Message<RepoEvent>[] = [];
  const seenTenants = new Set<number>();
  for (const m of first) {
    const owner = ownerOf(m).toLowerCase();
    const t = m.body.repo.tenant ?? (owner === "acceptance" ? ACCEPTANCE_TENANT : dir.tenants.get(owner));
    // A repository whose owner the directory doesn't have: no one to tell.
    if (t === undefined) continue;
    if (!seenTenants.has(t) && seenTenants.size >= NOTIFY_TENANTS) {
      m.retry();
      continue;
    }
    seenTenants.add(t);
    tenantOf.set(m, t);
    msgs.push(m);
  }
  const wanted = msgs.map((m) => {
    const ps = m.body.notify!.participants;
    const teams = [...new Set(ps.filter(isTeam).map((p) => p.login.toLowerCase()))];
    return {
      repo: handleOf(m.body.repo.full_name),
      seq: m.attempts < CATCH_UP_TRIES ? m.body.seq : undefined,
      logins: [...new Set(ps.filter((p) => !isTeam(p) && (p.self || p.login !== m.body.actor.login)).map((p) => p.login))].slice(0, PER_EVENT),
      ...(teams.length ? { teams, actor: m.body.actor.login } : {}),
    };
  });
  const byTenant = new Map<number, typeof wanted>();
  msgs.forEach((m, i) => {
    if (!wanted[i].logins.length && !wanted[i].teams) return;
    const t = tenantOf.get(m)!;
    byTenant.set(t, [...(byTenant.get(t) ?? []), wanted[i]]);
  });
  const admins = [...dir.admins];
  const parts = await Promise.all([...byTenant].map(([t, items]) => tenantStub(env, t).readersOf(items, admins) as Promise<Readers>));
  const readers: Readers = {} as Readers;
  for (const r of parts) {
    for (const [k, v] of Object.entries(r)) if (k !== "behind" && k !== "teams") readers[k] = v as string[];
    if (r.behind) readers.behind = [...(readers.behind ?? []), ...r.behind];
    if (r.teams) readers.teams = { ...(readers.teams ?? {}), ...r.teams };
  }
  const teamsOf = (readers as { teams?: Record<string, Record<string, string[]>> }).teams ?? {};
  const behind = new Set(readers.behind ?? []);
  const evs: RepoEvent[] = [];
  msgs.forEach((m, i) => {
    if (wanted[i].seq !== undefined && behind.has(wanted[i].repo)) m.retry({ delaySeconds: 1 });
    else evs.push(m.body);
  });
  const out: Delivery[] = [];
  for (const ev of evs) {
    const repo = handleOf(ev.repo.full_name);
    const ok = new Set(readers[repo] ?? []);
    const seen = new Set<string>();
    const add = (login: string, reason: Participant["reason"]) => {
      if (seen.has(login.toLowerCase()) || seen.size >= PER_EVENT) return;
      seen.add(login.toLowerCase());
      out.push({ login, event: ev.id, repo: ev.repo, subject: ev.notify!.subject, reason, actor: { login: ev.actor.login, type: ev.actor.type }, at: Date.parse(ev.at) });
    };
    // People first, with their own reasons; then each mentioned team's members who aren't yet.
    for (const p of ev.notify!.participants)
      if (!isTeam(p) && !(p.login === ev.actor.login && !p.self) && ok.has(p.login)) add(p.login, p.reason);
    for (const p of ev.notify!.participants)
      if (isTeam(p)) for (const login of teamsOf[repo]?.[p.login.toLowerCase()] ?? []) if (login !== ev.actor.login.toLowerCase()) add(login, "team_mention");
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
