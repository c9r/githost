// Notifications (MODEL.md §5, `notify`).
//
// `notify` consumer (batch ≤ NOTIFY_BATCH events): recipients = `notify.participants`, then the
// members of `@org/team` mentions (expanded by the repository's tenant in the same call), one page
// of at most PER_EVENT people and TEAM_MEMBERS of each team, in login order, per event per invocation,
// minus the actor, and, for involvement search (search/involve.ts), everyone the item's snapshot
// involves and the owners of the agents among them, minus anyone who can't read the repository
// (one directory batch for tenants, site admins and agents' owners, then one Tenant DO call per
// tenant, ≤ NOTIFY_TENANTS, one per event of a batch), → one `notify-deliver` message
// each (notification, snapshot or both), in sendBatches of ≤ 100 and ≤ 240 KB, at most MAX_SENDS an
// invocation; an event with recipients past its page, or that doesn't fit whole, goes on after its
// last recipient delivered (resume_after, every such event in 1 sendBatch): at most
// 1 + 6 + 4 + 1 = 12 subrequests.
// `notify-deliver` consumer (batch ≤ 10): one Inbox DO call per message, a delivery or one
// repository's record feed entries for one login: decisions asked of them (repo/record-feed.ts).
// Watches (watches/store.ts) arrive as events of ≤ 50 participants, each with its own thread;
// the Repo DO pages them, so a watch adds no call here.

import type { Message, MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { tenantStub } from "../env";
import { ownersAndAdmins } from "../registry-client";
import {
  INVOLVE,
  type InvolveMessage,
  involvedFor,
  peopleOf,
} from "../search/involve";
import { ACCEPTANCE_TENANT } from "../tenant";
import {
  byteSize,
  handleOf,
  MAX_BATCH_BYTES,
  type NotifyMessage,
  type NotifySpec,
  type QueueBody,
  type RepoEvent,
} from "./emit";
import { type Readers, teamKey } from "./feed";
import { type Delivery, isDelivery } from "./inbox";
import { type FeedMessageIn, isFeedMessage } from "../repo/record-feed";
import type { SlotState } from "./slots";
import { CATCH_UP_TRIES, catchUpDelay } from "./catch-up";
import { HOOK_ACTOR } from "../pushhooks/types";

type Participant = NotifySpec["participants"][number];

/** People one event's page names, at most (each mentioned team pages its own members too). */
export const PER_EVENT = 50;
const SEND = 100;
/** Events per invocation in production (its max_batch_size): each in its own tenant at worst, so ≤ NOTIFY_TENANTS and none comes back. */
export const NOTIFY_BATCH = 6;
/** Events per invocation, whatever the batch size (local development's are larger): past it, the rest come back. */
export const NOTIFY_EVENTS = 10;
/** Tenants per invocation (one readersOf each); events of others come back. */
export const NOTIFY_TENANTS = NOTIFY_BATCH;
/**
 * sendBatches one invocation makes, whatever its deliveries' sizes. Involvement snapshots make a
 * delivery up to a message's size, so one event alone can need more: what doesn't fit goes on as
 * the event again, `resume_after` its last recipient delivered (1 send more).
 */
export const MAX_SENDS = 4;

/** A notify message the consumer works: an event or an involvement message (NotifyMessage). */
type NotifyBody = Extract<NotifyMessage, RepoEvent | InvolveMessage>;

/** A delivery's key: its recipient, and a watch's own thread. Deliveries go out in key order. */
const keyOf = (d: Delivery) =>
  d.login.toLowerCase() + (d.watch !== undefined ? `\t${d.watch.id}` : "");

/** Deliveries packed into sendBatches of ≤ SEND and ≤ MAX_BATCH_BYTES, in order, at most MAX_SENDS. */
class Packer {
  readonly chunks: Delivery[][] = [];
  private size = 0;
  /** A packer holding what this one does, to try an event's deliveries on. */
  copy(): Packer {
    const p = new Packer();
    p.chunks.push(...this.chunks.map((c) => [...c]));
    p.size = this.size;
    return p;
  }
  /** Add `d` if the batches stay within MAX_SENDS; false (and nothing added) if not. */
  add(d: Delivery): boolean {
    const n = byteSize(d);
    const last = this.chunks.at(-1);
    if (
      last !== undefined &&
      last.length < SEND &&
      this.size + n <= MAX_BATCH_BYTES
    ) {
      last.push(d);
      this.size += n;
      return true;
    }
    if (this.chunks.length >= MAX_SENDS) return false;
    this.chunks.push([d]);
    this.size = n;
    return true;
  }
}

export { CATCH_UP_MAX_S, catchUpDelay } from "./catch-up";

export async function notifyConsumer(
  batch: MessageBatch<QueueBody | InvolveMessage>,
  env: Env,
): Promise<void> {
  const all = batch.messages.filter((m) => {
    const b = m.body;
    if (b.type === INVOLVE) return true;
    return (
      b.type !== "githost.state" &&
      ((b as RepoEvent).notify !== undefined ||
        (b as RepoEvent).involved !== undefined)
    );
  }) as Message<NotifyBody>[];
  // Past the cap (a batch larger than configured): come back for the rest.
  for (const m of all.slice(NOTIFY_EVENTS)) m.retry();
  const first = all.slice(0, NOTIFY_EVENTS);
  const deliver = env.NotifyDeliverQueue;
  if (first.length === 0 || deliver === undefined) return;
  // Involvement (search/involve.ts): everyone the item involves, and the owners of the agents
  // among them (in the directory batch below), get the snapshot.
  const peopleOfMsg = (m: Message<NotifyBody>) =>
    m.body.involved !== undefined ? peopleOf(m.body.involved) : [];
  // The router sends each event to the index and here at once: who may read the repository is
  // only known once the Tenant has applied the events before this one (a new repository's grants).
  // `@org/team` participants (reason team_mention) are teams, not logins: the Tenant expands them to
  // their members in the same call, so a mention costs no subrequest of its own.
  const isTeam = (p: Participant) =>
    p.reason === "team_mention" && p.login.includes("/");
  // Each event's tenant (carried, or its owner's), which participants are site admins, and the
  // owners of the agents its item involves: one batch.
  const ownerOf = (m: Message<NotifyBody>) => {
    const f = m.body.repo.full_name;
    return f.includes("/") ? f.slice(0, f.indexOf("/")) : "acceptance";
  };
  const participantsOf = (m: Message<NotifyBody>) =>
    "notify" in m.body ? (m.body.notify?.participants ?? []) : [];
  /** The agent login a participant may name: `owner/name` itself, or a bare mention in owner's repository. */
  const agentCandidate = (m: Message<NotifyBody>, p: Participant): string[] =>
    isTeam(p)
      ? [p.login]
      : p.reason === "mention" && !p.login.includes("/")
        ? [`${ownerOf(m)}/${p.login}`]
        : [];
  const actorOf = (m: Message<NotifyBody>) =>
    "actor" in m.body ? m.body.actor.login : undefined;
  const dir = await ownersAndAdmins(
    env.accounts,
    first
      .filter(
        (m) =>
          m.body.repo.tenant === undefined &&
          ownerOf(m).toLowerCase() !== "acceptance",
      )
      .map(ownerOf),
    first
      .flatMap((m) => [
        ...[actorOf(m)].filter((a) => a !== undefined),
        ...participantsOf(m).map((p) => p.login),
        ...peopleOfMsg(m),
      ])
      .filter((l) => l !== ""),
    // The agents among them, and each event's agent actor: who made each (one query of the batch).
    [
      ...first.flatMap(peopleOfMsg),
      ...first
        .filter((m) => "actor" in m.body && m.body.actor.type === "Bot")
        .map((m) => actorOf(m) ?? ""),
    ].filter((l) => l !== ""),
    // V2-3: mentioned logins, so a retired agent's mention reaches its nearest active ancestor.
    // An `@owner/name` mention is a team or an agent (an org's teams and agents share one set of
    // names), so it is looked up as both: retired agents' heirs here, and which are agents below.
    first.flatMap((m) =>
      participantsOf(m)
        .filter((p) => p.reason === "mention" || isTeam(p))
        .flatMap((p) => [p.login, ...agentCandidate(m, p)]),
    ),
    first.flatMap((m) =>
      participantsOf(m).flatMap((p) => agentCandidate(m, p)),
    ),
  );
  /**
   * Participants as delivered: an `@owner/name` that names an agent is a mention of that agent, and
   * so is a bare `@name` in the owner's repositories when the owner has an agent of that name (it
   * wins over a user of that name: names only, never access, which readersOf still decides).
   */
  const resolvedOf = (m: Message<NotifyBody>): Participant[] =>
    participantsOf(m).map((p) => {
      const c = agentCandidate(m, p)[0];
      const agent =
        c !== undefined ? dir.agents.get(c.toLowerCase()) : undefined;
      return agent !== undefined
        ? { ...p, login: agent, reason: "mention" }
        : p;
    });
  /** A participant as delivered: a mention of a retired agent goes to its heir instead (V2-3). */
  const heirOf = (p: Participant): string | undefined =>
    p.reason === "mention" ? dir.heirs.get(p.login.toLowerCase()) : undefined;
  const recipientOf = (p: Participant): string => heirOf(p) ?? p.login;
  const tenantOf = new Map<Message<NotifyBody>, number>();
  const msgs: Message<NotifyBody>[] = [];
  const seenTenants = new Set<number>();
  for (const m of first) {
    const owner = ownerOf(m).toLowerCase();
    const t =
      m.body.repo.tenant ??
      (owner === "acceptance" ? ACCEPTANCE_TENANT : dir.tenants.get(owner));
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
  const plan = msgs.map((m) => {
    const people = peopleOfMsg(m);
    const ev = m.body;
    const ps = resolvedOf(m);
    const teams = [
      ...new Set(ps.filter(isTeam).map((p) => p.login.toLowerCase())),
    ];
    const notified = ps
      .filter(
        (p) =>
          !isTeam(p) &&
          (p.self === true ||
            recipientOf(p).toLowerCase() !== actorOf(m)?.toLowerCase()),
      )
      .map(recipientOf);
    const involved = [
      ...people,
      ...people.flatMap((l) => dir.agentOwners.get(l.toLowerCase()) ?? []),
    ];
    // This invocation's page: people from where the last one left off, in login order, at most
    // PER_EVENT; past them, the page ends at the last (`cut`, the page's last login).
    const from = ev.resume_after;
    const fromLogin = from?.split("\t")[0] ?? "";
    const byLogin = new Map<string, string>();
    for (const l of [...notified, ...involved])
      if (l.toLowerCase() >= fromLogin && !byLogin.has(l.toLowerCase()))
        byLogin.set(l.toLowerCase(), l);
    const sorted = [...byLogin.keys()].sort();
    const cut = sorted.length > PER_EVENT ? sorted[PER_EVENT - 1] : undefined;
    const want = {
      repo: handleOf(ev.repo.full_name),
      ...(ev.type !== INVOLVE && m.attempts < CATCH_UP_TRIES
        ? { seq: (ev as RepoEvent).seq }
        : {}),
      logins: sorted
        .slice(0, PER_EVENT)
        .map((l) => byLogin.get(l))
        .filter((l) => l !== undefined),
      ...(teams.length > 0
        ? {
            teams,
            actor: (ev as RepoEvent).actor.login,
            ...(fromLogin !== "" ? { after: fromLogin } : {}),
          }
        : {}),
    };
    return { m, want, cut };
  });
  const byTenant = new Map<number, (typeof plan)[number]["want"][]>();
  for (const { m, want } of plan) {
    if (want.logins.length === 0 && want.teams === undefined) continue;
    const t = tenantOf.get(m)!;
    byTenant.set(t, [...(byTenant.get(t) ?? []), want]);
  }
  const admins = [...dir.admins];
  const adminSet = new Set(admins.map((a) => a.toLowerCase()));
  const isAdmin = (login: string) => adminSet.has(login.toLowerCase());
  const parts = await Promise.all(
    [...byTenant].map(
      ([t, items]) =>
        tenantStub(env, t).readersOf(items, admins) as Promise<Readers>,
    ),
  );
  const readers: Readers = {};
  const teamCuts: Record<string, Record<string, string>> = {};
  for (const r of parts) {
    for (const [k, v] of Object.entries(r))
      if (k !== "behind" && k !== "teams" && k !== "teamCuts")
        readers[k] = v as string[];
    Object.assign(teamCuts, r.teamCuts ?? {});
    if (r.behind !== undefined)
      readers.behind = [...(readers.behind ?? []), ...r.behind];
    if (r.teams !== undefined)
      readers.teams = { ...(readers.teams ?? {}), ...r.teams };
  }
  const teamsOf =
    (readers as { teams?: Record<string, Record<string, string[]>> }).teams ??
    {};
  const behind = new Set(readers.behind ?? []);
  let packed = new Packer();
  /** Events this invocation delivers in part: each goes on after its last recipient here. */
  const resumes: { m: Message<NotifyBody>; after: string }[] = [];
  plan.forEach(({ m, want, cut: peopleCut }) => {
    if (want.seq !== undefined && behind.has(want.repo))
      return m.retry({ delaySeconds: catchUpDelay(m.attempts) });
    const ev = m.body;
    const repo = handleOf(ev.repo.full_name);
    const ok = new Set(readers[repo] ?? []);
    const tk = teamKey(repo, "after" in want ? want.after : undefined);
    // Where this page ends: the first of the people's and each team's cuts (lowercased logins);
    // everyone up to it is here, and an event with a cut goes on after it.
    const end = [peopleCut, ...Object.values(teamCuts[tk] ?? {})]
      .filter((c) => c !== undefined)
      .sort()[0];
    const mine = new Map<string, Delivery>();
    const looks: Delivery[] = [];
    const subject =
      "notify" in ev && ev.notify !== undefined
        ? ev.notify.subject
        : (ev as InvolveMessage).subject;
    const base = {
      event: ev.id,
      repo: ev.repo,
      subject,
      at: Date.parse(ev.at),
      // An agent actor carries who made it (the directory batch above), for the words a
      // delegation's push says ("builder-7, an agent you made").
      ...("actor" in ev
        ? {
            actor: {
              login: ev.actor.login,
              type: ev.actor.type,
              ...(ev.actor.login === HOOK_ACTOR
                ? // A hook's notice: the push it reacted to is the pusher's (pushhooks/pushed.ts).
                  typeof (ev as RepoEvent).payload.by === "string"
                  ? { owner: (ev as RepoEvent).payload.by as string }
                  : {}
                : ev.actor.type === "Bot" &&
                    dir.agentOwners.get(ev.actor.login.toLowerCase()) !==
                      undefined
                  ? {
                      owner: dir.agentOwners.get(ev.actor.login.toLowerCase()),
                    }
                  : {}),
            },
          }
        : {}),
    };
    const add = (login: string, part: Partial<Delivery>) => {
      // A watch is its own thread: two of one person's watches matched by one push are two deliveries.
      const k =
        login.toLowerCase() +
        (part.watch !== undefined ? `\t${part.watch.id}` : "");
      const d = mine.get(k);
      if (d !== undefined) {
        // A second reason in one event (assigned and mentioned) isn't the mention's alone: its
        // reach no longer speaks for the line, so the default applies.
        const reach =
          part.reason !== undefined && d.reason !== undefined
            ? d.reach === part.reach
              ? d.reach
              : undefined
            : (d.reach ?? part.reach);
        return void Object.assign(d, {
          ...part,
          ...(d.reason !== undefined ? { reason: d.reason } : {}),
          reach,
        });
      }
      // A page holds at most PER_EVENT people and TEAM_MEMBERS of each team (the plan's page).
      mine.set(k, { ...base, login, ...part });
    };
    // Notifications: people first, with their own reasons; then each mentioned team's members who aren't yet.
    if ("notify" in ev && ev.notify !== undefined) {
      const spec = ev.notify;
      const seq = ev.seq;
      const participants = resolvedOf(m);
      for (const p of participants) {
        const to = recipientOf(p);
        const heir = heirOf(p);
        if (
          !isTeam(p) &&
          // Logins match under any casing: `@alice` typed by `Alice` is her own act.
          !(
            to.toLowerCase() === ev.actor.login.toLowerCase() && p.self !== true
          ) &&
          ok.has(to)
        )
          add(to, {
            reason: p.reason,
            state: stateFor(spec, p, ev.id, seq),
            ...(isAdmin(to) ? { admin: true } : {}),
            ...(p.subject !== undefined ? { subject: p.subject } : {}),
            ...(p.watch !== undefined ? { watch: p.watch } : {}),
            ...(heir !== undefined ? { retired_mention: p.login } : {}),
            ...(p.reach !== undefined ? { reach: p.reach } : {}),
          });
      }
      for (const p of participants)
        if (isTeam(p))
          for (const login of teamsOf[tk]?.[p.login.toLowerCase()] ?? [])
            if (login !== ev.actor.login.toLowerCase())
              add(login, {
                reason: "team_mention",
                state: stateFor(spec, p, ev.id, seq),
                ...(isAdmin(login) ? { admin: true } : {}),
              });
    }
    if (ev.involved !== undefined)
      for (const login of want.logins)
        if (ok.has(login))
          add(login, {
            involved: involvedFor(ev.involved, login, dir.agentOwners),
          });
    // The actor's own change is a look at the subject (events/slots.ts): it closes the actor's
    // pending slot, so the net change it hears of later is only what others did. It rides on the
    // actor's snapshot delivery when there is one, and is keyed by the event like every delivery,
    // so a redelivery is one look. None when the actor is told of its own change (ci_activity),
    // and none for an app (`githost` when the record pass can't tell who pushed): it has no Inbox.
    // A part (events/emit.ts notifyParts) is more of an event whose own envelope carried the look.
    if (
      "notify" in ev &&
      ev.notify !== undefined &&
      ev.notify.part !== true &&
      ev.actor.kind !== "app"
    ) {
      const actor = ev.actor.login;
      const look = {
        look: true,
        state: stateFor(
          ev.notify,
          ev.notify.look !== undefined ? { state: ev.notify.look } : undefined,
          ev.id,
          ev.seq,
        ),
      };
      const own = [...mine.values()].find(
        (d) => d.login.toLowerCase() === actor.toLowerCase(),
      );
      if (own === undefined)
        looks.push({
          ...base,
          event: `${ev.id}#look`,
          login: actor,
          subject: ev.notify.subject,
          ...look,
        });
      else if (own.reason === undefined) Object.assign(own, look);
    }
    // In key order, past where a previous invocation left off.
    const from = ev.resume_after;
    const ds = [...mine.values(), ...looks]
      .filter(
        (d) =>
          (from === undefined || keyOf(d) > from) &&
          (end === undefined || d.login.toLowerCase() <= end),
      )
      .sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : 1));
    // Bounded sendBatches by construction: what fits goes, and an event that doesn't fit whole
    // goes on after what fit, or (when none of it fits) comes back later. Past the page's end, it
    // goes on after the end.
    const trial = packed.copy();
    const fit = ds.findIndex((d) => !trial.add(d));
    const last = fit > 0 ? ds[fit - 1] : undefined;
    if (fit === -1) {
      packed = trial;
      if (end !== undefined) {
        const k = ds.at(-1);
        const after = k !== undefined && keyOf(k) > end ? keyOf(k) : end;
        resumes.push({ m, after });
      }
    } else if (last !== undefined) {
      packed = trial;
      resumes.push({ m, after: keyOf(last) });
    } else m.retry({ delaySeconds: 1 });
  });
  for (const chunk of packed.chunks)
    await deliver.sendBatch(
      chunk.map((body) => ({ body, contentType: "json" as const })),
    );
  // Every event delivered in part goes on in one sendBatch (≤ 100 messages, ≤ MAX_BATCH_BYTES);
  // one that doesn't fit in it comes back whole, and the Inbox drops the deliveries it repeats.
  const again = env.NOTIFY_QUEUE;
  const next: NotifyBody[] = [];
  let bytes = 0;
  for (const r of resumes) {
    const body = { ...r.m.body, resume_after: r.after };
    const n = byteSize(body);
    if (
      again !== undefined &&
      next.length < SEND &&
      bytes + n <= MAX_BATCH_BYTES
    ) {
      next.push(body);
      bytes += n;
    } else r.m.retry({ delaySeconds: 1 });
  }
  if (again !== undefined && next.length > 0)
    await again.sendBatch(
      next.map((body) => ({ body, contentType: "json" as const })),
    );
}

/**
 * What one recipient's delivery says of the subject's state (events/slots.ts): the subject's
 * facets the emitter gave, this participant's own (assigned, review requested), a mention's,
 * and a watch's range. An event that says nothing of its subject's state changes by itself.
 */
export function stateFor(
  spec: NotifySpec,
  p:
    | {
        reason?: Participant["reason"] | undefined;
        state?: Participant["state"];
        watch?: Participant["watch"];
      }
    | undefined,
  event: string,
  seq: number,
): SlotState {
  const now: Record<string, string> = { ...spec.state?.now, ...p?.state?.now };
  const was: Record<string, string> = { ...spec.state?.was, ...p?.state?.was };
  // A watch's files (watches/store.ts watchFacets), or, from an emitter that didn't say them, its range.
  if (p?.watch !== undefined && p.state === undefined) {
    now.range = p.watch.after;
    was.range = p.watch.before;
  }
  if (
    p !== undefined &&
    (p.reason === "mention" || p.reason === "team_mention")
  ) {
    now.mention = event;
    was.mention = "";
  }
  // An event whose emitter said nothing of the subject's state is news by itself.
  if (
    spec.state === undefined &&
    p?.state === undefined &&
    Object.keys(now).length === 0
  ) {
    now.event = event;
    was.event = "";
  }
  return { v: seq, now, was };
}

export function inboxStub(env: Env, login: string) {
  return env.INBOX.get(env.INBOX.idFromName(login.toLowerCase()));
}

/** A notify-deliver body: a delivery, or one repository's record feed entries for one login. */
export type DeliverBody = Delivery | FeedMessageIn;

export const isDeliverBody = (b: unknown): b is DeliverBody =>
  isFeedMessage(b) || isDelivery(b);

/** Deliveries per invocation (its max_batch_size): one Inbox call each. */
export const NOTIFY_DELIVER_BATCH = 10;

export async function notifyDeliverConsumer(
  batch: MessageBatch<DeliverBody>,
  env: Env,
): Promise<void> {
  for (const m of batch.messages.slice(0, NOTIFY_DELIVER_BATCH)) {
    const b = m.body;
    const inbox = inboxStub(env, b.login);
    if (isFeedMessage(b)) await inbox.feed(b);
    else await inbox.deliver(b);
  }
  for (const m of batch.messages.slice(NOTIFY_DELIVER_BATCH)) m.retry();
}

/** The most recipients one account notice reaches (one sendBatch). */
export const NOTICE_RECIPIENTS = 100;

/**
 * An account notice (subject type "AccountNotice": a plan's warning, billing) to `recipients`, a
 * person or an org's owners: one `notify-deliver` sendBatch (1 subrequest), whatever the org's
 * size. An org with more owners than NOTICE_RECIPIENTS is told a page at a time (the Account DO's
 * accountNotice and noticeWork), so every owner hears.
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
  const to = [...recipients]
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .slice(0, NOTICE_RECIPIENTS);
  const deliver = to[0] === undefined ? undefined : env.NotifyDeliverQueue;
  if (deliver === undefined) return;
  const body = (login: string): Delivery => ({
    login,
    event,
    subject: { type: "AccountNotice", title: notice.title, url: notice.url },
    reason: "account",
    at,
  });
  await deliver.sendBatch(
    to.map((login) => ({ body: body(login), contentType: "json" as const })),
  );
}
