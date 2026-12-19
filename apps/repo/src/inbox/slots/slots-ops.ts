// Settle and supersede (the gateway's events/slots.ts, keyed by ids): the Inbox's pending slots.
//
// A notification is a claim on attention, so it says where things stand, never the steps taken.
// Each subject has one slot, keyed like the thread it becomes. A delivery carries the subject's state
// in its reason's terms, as facets, each versioned by the repository's event seq. The slot keeps what
// the principal last saw (`seen`) and the latest (`now`), facet by facet, so a stale or redelivered
// event changes nothing whatever order the queue brings it in.
//
// Every delivery pushes the slot's deadline out by its kind's settle time, never past the ceiling
// from its first change. When the deadline passes, slots/settle fires it: if no facet differs from
// `seen`, nothing is sent and an unread thread from it is withdrawn; otherwise the slot becomes the
// unread thread, or folds into it silently while it's unread, ringing again only when the reason
// rises. Reading the thread, or the actor's own look, moves `seen` to `now`.
//
// The agents' channel: a slot is ready when it rang at a token it wasn't acked at, its thread is
// unread, and no live lease holds it. Settle (and a channel opening) sends the ready slots on the
// principal's open WebSockets as one "ready" frame and leases them for LEASE_MS; the agent acks each
// over HTTP. One that lapses unacked is offered again, with whatever folded in since.
//
// Who's asking (design/inbox.md): on an agent's Inbox (one with a chain), each line carries its
// actor's relation to the agent and role on the repository. Settle reads them, with readability, in
// one Tenant call a turn (`POST /reach/roles`): the Tenant of the earliest due slot that needs one.
// Slots that need another Tenant, or don't fit the call's bounds, wait for the successor (due at
// once), never labeled from a guess.
//
// Interleaving (settle): the one await is that call, between reading the due slots and firing them;
// each slot is fired from its row as re-read in the second transaction.
import * as MentionsOps from "../mentions/mentions-ops.ts";
import * as Inbound from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import { addressed } from "../inbox-addressed.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import {
  APPROVAL,
  actorOf,
  doneOf,
  changeOf,
  isIdList,
  isReason,
  netChangeOf,
  parseText,
  reachOf,
  repoRefOf,
  stored,
  subjectOf,
  watchMatchOf,
  wroteOf,
} from "../inbox-json.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import { MAX_ROLE_CALLS } from "../inbox-routes.ts";
import { NOTHING, narrower, parseScope, withheldBy } from "../inbox-scope.ts";
import type * as Inbox from "../inbox.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as PushOps from "../push/push-ops.ts";
import * as PushSql from "../push/push-sql.ts";
import { accessAmong, type Access } from "../readable-ops.ts";
import * as ThreadsNamed from "../threads/threads-named.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import {
  doneWords,
  priorityOf,
  reasonOf as reasonProps,
  type SettleKind,
  wakes,
} from "@githost/github-shapes/notifications";
import { isAgentId } from "@githost/directory/read";
import type { Role } from "../../repo/actions.ts";
import * as Reach from "../../tenant/reach/reach.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import * as TimelineOps from "../timeline/timeline-ops.ts";
import * as WakeOps from "../wake/wake-ops.ts";
import * as SlotsSql from "./slots-sql.ts";
import type { Held } from "./slots-sql.ts";

/**
 * Tenant calls settle's offer makes at most. The Inbox's alarm may spend ALARM_BUDGETS.InboxDomain (10)
 * in all, and settle needs its own readability check and the directory's call besides, so a settle
 * asks fewer than a request may (MAX_ROLE_CALLS), with room to spare. What a round doesn't reach
 * waits for the next, as a page's cut does.
 */
const SETTLE_ROLE_CALLS = 6;

/** slots/settle: fire what's due, and offer what's ready. Must not be lost; a Tenant call, and the offer's. */
interface SettleMessage {
  readonly type: "slots/settle";
  /** The delay class that enqueued it (inbox-marks.ts). */
  readonly bit: number;
}

const settleMessage = (bit: number): SettleMessage => ({
  type: "slots/settle",
  bit,
});

const settlePolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why:
    "A slot that never settles is a notification never shown or taken, and a quiet principal may get " +
    "no later cause for days. Scheduled: it runs at the earliest slot's deadline. A failed readability " +
    "check is recorded on the slots' own rows, with a backoff, and never thrown.",
  cost: 1 + 1 + SETTLE_ROLE_CALLS,
  rows: { read: 130, written: 47 },
};

/**
 * How long each kind waits for more, and its class on the settle mark (never SUCCESSOR's). What's
 * asked of someone waits least: an agent with nothing else to do is waiting for it. Two seconds
 * still folds what one act does (an issue opened, assigned and commented on) into one line, and an
 * ask undone later than that is withdrawn while it's unread.
 */
const SETTLE_MS: Readonly<Record<SettleKind, number>> = {
  ask: 2_000,
  comment: 5_000,
  file: 30_000,
  board: 60_000,
};
const SETTLE_BIT: Readonly<Record<SettleKind, number>> = {
  comment: 1,
  file: 2,
  board: 4,
  ask: 16,
};
/** The longest a slot waits after its first change, however often it keeps changing. */
const SETTLE_CEILING_MS = 300_000;
/** The same for a slot with an ask in it: no conversation around an ask holds it back for long. */
const ASK_CEILING_MS = 10_000;
/**
 * The factor every settle wait and ceiling is taken at: env NOTIFY_SETTLE when it's a number in
 * (0, 1] (a local host's suites, which wait on what settles), else 1, production's.
 */
function settleFactor(setting: string | undefined): number {
  const f = Number(setting ?? "");
  return setting !== undefined && setting !== "" && f > 0 && f <= 1 ? f : 1;
}

/** Slots one settle fires at most; the rest wait for its successor, due at once. */
const SETTLE_TURN = 50;
/** A failed readability check waits this long, doubling per attempt, up to the ceiling. */
const RETRY_MS = 30_000;
/** How long a line addressed to someone who can't read it yet is kept for them, and how many are: in all,
 * and from one repository, so a stranger's own can't take the places of the rest. */
const HOLD_MS = 7 * 86_400_000;
const MAX_HELD = 200;
const MAX_HELD_REPO = 20;

/** How long a reason's line settles: github-shapes' one reasons table says. */
function kindOf(reason: string): SettleKind {
  return reasonProps(reason)?.settle ?? "file";
}

/** The subjects an invitation is about, which its invitee hears of before they can read the repository. */
const INVITATION_TYPES: ReadonlySet<string> = new Set([
  "RepositoryInvitation",
  "OrganizationInvitation",
]);

/** The facets that are what's said or done on a subject, not what's asked of whoever hears. */
const FACET_KIND: Readonly<Record<string, SettleKind>> = {
  comments: "comment",
  title: "file",
  body: "file",
  labels: "file",
  milestone: "file",
  state: "file",
  draft: "file",
  head: "file",
};

/** How long a facet waits: an assignee's comments and edits aren't asks, though their reason is. */
function facetKind(k: string, reason: string): SettleKind {
  const kind = kindOf(reason);
  if (kind !== "ask") return kind;
  return k.startsWith(WROTE) ? "comment" : (FACET_KIND[k] ?? kind);
}

/** The facets that keep what someone wrote (notify-state.ts `wroteFacet`). */
const WROTE = "wrote:";
/** Written texts a slot keeps unheard at most, the latest: the line's comment count says the rest. */
const WROTE_KEPT = 20;

/**
 * Drop the words a slot holds that are heard or taken back, and all but the latest WROTE_KEPT still
 * unheard. A slot keeps someone's words only until they're told, so a busy subject's row doesn't
 * grow with its comments, and a copy doesn't outlive its purpose.
 */
function forgetWords(seen: Held, now: Held): void {
  const unheard: [string, number][] = [];
  for (const [k, n] of Object.entries(now)) {
    if (!k.startsWith(WROTE)) continue;
    if (n[0] === "" || seen[k]?.[0] === n[0]) {
      delete now[k];
      delete seen[k];
    } else unheard.push([k, n[1]]);
  }
  for (const [k] of unheard.toSorted((a, b) => b[1] - a[1]).slice(WROTE_KEPT)) {
    delete now[k];
    delete seen[k];
  }
}

/**
 * Which reason names a thread when several facets changed, and whether an unread thread rings again:
 * the reasons table's order, a request above what's said to you.
 */
const rank = (r: string): number => priorityOf(r);

/** The paths a watch's line names at most. */
const NAMED_PATHS = 5;
const ZERO_OID = "0000000000000000000000000000000000000000";

/** The slot (and thread) a subject is kept under: `<repoId>|<Type>|<id>`, `0|…` with no repository. */
function subjectKey(
  repo: Inbox.RepoRef | null,
  subject: Inbox.Subject,
  watch: Inbox.WatchMatch | null,
): string {
  const repoPart = repo === null ? "0" : String(repo.repoId);
  if (watch !== null) return repoPart + "|Watch|" + watch.watchId;
  const id =
    subject.number !== undefined
      ? String(subject.number)
      : (subject.path ?? subject.id ?? subject.url);
  return repoPart + "|" + subject.type + "|" + id;
}

/**
 * A delivery's slot: its subject's, but a watch's answer has one to itself (still under its subject's
 * type, which says what permission its line asks for), so it's heard whole, once, whatever else is
 * going on with the subject.
 */
function keyOf(d: Inbox.Delivery): string {
  return isAnswer(d.reason) && d.repo !== null
    ? String(d.repo.repoId) + "|" + d.subject.type + "|answer:" + d.event
    : subjectKey(d.repo, d.subject, d.watch);
}

/**
 * Whether it's a watch's answer, which a mute lets through. By its reason, which only the watch's
 * repository gives: another slot's key can hold a name someone chose, such as a file's.
 */
const isAnswer = (reason: string | null): boolean => reason === "watch_done";

/** What a delivery says of the subject's state; one with none changes by its event alone. */
function stateOf(d: Inbox.Delivery): Inbox.SlotState {
  if (d.state !== null) return d.state;
  if (d.watch !== null)
    return {
      v: d.at,
      now: { range: d.watch.after },
      was: { range: d.watch.before },
    };
  return { v: d.at, now: { event: d.event }, was: { event: "" } };
}

/** The facets that differ between what was seen and what is now, in name order. */
const differing = (seen: Held, now: Held): string[] =>
  Object.keys(now)
    .toSorted()
    .filter((k) => seen[k]?.[0] !== now[k]?.[0]);

/** A comparable token of the slot's state now (the fired and delivered markers). */
const tokenOf = (now: Held): string =>
  JSON.stringify(
    Object.keys(now)
      .toSorted()
      .map((k) => [k, now[k]?.[0] ?? ""]),
  );

/**
 * How a slot's pending change asks to be heard once `next` folds in: `now` wins, then no choice, so
 * it's `send` only when every change since the subject was last heard was only sent.
 */
function foldReach(
  pending: Inbox.ReachChoice | null | undefined,
  next: Inbox.ReachChoice | null,
): Inbox.ReachChoice | null {
  if (pending === undefined) return next;
  if (pending === "now" || next === "now") return "now";
  return pending === "send" && next === "send" ? "send" : null;
}

/** Two matches of one watch as one: the first's start, the latest's end, the paths together. */
function widen(old: Inbox.WatchMatch, w: Inbox.WatchMatch): Inbox.WatchMatch {
  const named = [...new Set([...old.paths, ...w.paths])].toSorted();
  const whole = old.paths.length === old.total && w.paths.length === w.total;
  return {
    ...w,
    before: old.before,
    paths: named.slice(0, NAMED_PATHS),
    total: whole ? named.length : Math.max(old.total, w.total, named.length),
  };
}

/** One of the agent's own asked, among `asks.pending`: no account has this id. */
const OWN = 0;
/** People and agents a line keeps as having asked, between two settles: their roles fit one call. */
const MAX_ASKS = 20;

/**
 * Who a line for an agent is from: OWN for githost, the agent itself, its owner, an agent above it or
 * one of the same owner, known here without asking anyone; anyone else by id, judged at settle
 * (onlyOthers).
 */
function askOf(context: Ctx.Context, actor: Inbox.Delivery["actor"]): number {
  const self = context.entity.accountId;
  if (!isAgentId(self) || actor === null || actor.accountId === self)
    return OWN;
  const chain = ChainSql.select(context.sql);
  const id = actor.accountId;
  const own =
    chain === undefined ||
    id === chain.owner ||
    (isAgentId(id) &&
      (chain.chain.includes(id) || actor.ownerId === chain.owner));
  return own ? OWN : id;
}

/**
 * Whether a message from `sender` may wait: it's to an agent, from outside its tree (onlyOthers, for
 * a line with no repository). Said alike whatever its budget, which is its owner's business, and
 * before the agent has ever called, when only the directory says whose it is (`home`).
 */
function mayWait(
  context: Ctx.Context,
  sender: { readonly id: number; readonly owner: number | null },
  home: number,
): boolean {
  const self = context.entity.accountId;
  return !(
    !isAgentId(self) ||
    sender.id === self ||
    sender.id === home ||
    sender.owner === home ||
    ChainSql.select(context.sql)?.chain.includes(sender.id) === true
  );
}

/**
 * The newest thing someone this agent answers to (its owner, or a person or an agent in its chain)
 * addressed to it on a slot's subject, `d` counted: what may start it again once its session was
 * canceled (auth's wakeCheck). Anyone may write to an agent, so never anyone else: a stranger, or two
 * agents writing to each other, would undo a person's cancel. Kept beside the slot's facets, which say
 * neither who nor when.
 */
function addressedBy(
  context: Ctx.Context,
  d: Inbox.Delivery,
  reason: string,
  held: string | null,
): Inbound.WakeAsked | null {
  const before = stored(held, askedIn) ?? null;
  const self = context.entity.accountId;
  if (!isAgentId(self) || d.actor === null) return before;
  if (!isReason(reason) || !addressed(reason)) return before;
  const by = d.actor.accountId;
  const chain = ChainSql.select(context.sql);
  if (
    chain === undefined ||
    by === self ||
    !ChainSql.linksOf(chain).includes(by)
  )
    return before;
  return before !== null && before.at >= d.at ? before : { by, at: d.at };
}

const askedIn = (v: unknown): Inbound.WakeAsked | undefined =>
  Inbound.isWakeAsked(v) ? v : undefined;

/**
 * Keep who asks, when it matters. A line already settling with no row has one of the agent's own in
 * it, and anyone may add to that.
 */
function noteAsk(
  context: Ctx.Context,
  key: string,
  ask: number,
  settling: boolean,
): void {
  const { sql } = context;
  const was = AsksSql.select(sql, key);
  if (ask === OWN) {
    if (was !== undefined) AsksSql.writePending(sql, key, [OWN]);
    return;
  }
  if (was === undefined && settling) return;
  const pending = was?.pending ?? [];
  if (
    pending.includes(OWN) ||
    pending.includes(ask) ||
    pending.length >= MAX_ASKS
  )
    return;
  AsksSql.writePending(sql, key, [...pending, ask]);
}

/**
 * Fold a delivery into its slot (the principal's own repository notification, or a subject with no
 * repository). Returns the slot's deadline when one is pending, undefined when nothing is. Call
 * inside the delivery's transaction.
 */
function deliverSlot(
  context: Ctx.Context,
  d: Inbox.Delivery,
  reason: string,
  t: number,
): number | undefined {
  const sql = context.sql;
  const key = keyOf(d);
  const st = stateOf(d);
  const row = SlotsSql.select(sql, key);
  const seen: Held = row === undefined ? {} : SlotsSql.heldOf(row.seen);
  const now: Held = row === undefined ? {} : SlotsSql.heldOf(row.now);
  const waiting = row !== undefined && differing(seen, now).length > 0;
  let moved = false;
  let earlier = false;
  for (const [k, value] of Object.entries(st.now)) {
    const s0 = seen[k];
    // Read (or acted on) at this version or later: old news.
    if (s0 !== undefined && s0[2] !== "w" && s0[1] >= st.v) continue;
    // What the principal saw is the state before the earliest change it's told of.
    if (s0 === undefined || (s0[2] === "w" && st.v - 1 < s0[1])) {
      seen[k] = [st.was[k] ?? "", st.v - 1, "w"];
      earlier = earlier || s0 !== undefined;
    }
    const n0 = now[k];
    if (n0 === undefined || n0[1] < st.v) {
      now[k] = [value, st.v, reason];
      moved = true;
    }
  }
  if (!moved) {
    if (earlier && row !== undefined) SlotsSql.updateSeen(sql, key, seen);
    return row?.due ?? undefined;
  }
  // The slot waits as its most pressing pending change does: a slower one folds in behind an ask
  // rather than holding it back.
  const moving =
    (row?.due ?? null) === null ? Object.keys(st.now) : differing(seen, now);
  const kind = moving
    .map((k) => facetKind(k, now[k]?.[2] ?? reason))
    .reduce<SettleKind>(
      (a, b) => (SETTLE_MS[b] < SETTLE_MS[a] ? b : a),
      "board",
    );
  const firstAt = row?.firstAt ?? t;
  const f = settleFactor(context.env.NOTIFY_SETTLE);
  const due =
    kind === "ask"
      ? Math.max(
          t,
          Math.min(t + SETTLE_MS.ask * f, firstAt + ASK_CEILING_MS * f),
        )
      : Math.min(
          firstAt + SETTLE_CEILING_MS * f,
          Math.max(row?.due ?? 0, t + SETTLE_MS[kind] * f),
        );
  const by: number[] =
    row === undefined ? [] : [...(stored(row.by, idsOf) ?? [])];
  if (d.actor !== null && !by.includes(d.actor.accountId) && by.length < 5)
    by.push(d.actor.accountId);
  const next = d.reach ?? null;
  let watch: Inbox.WatchMatch | null = null;
  if (d.watch !== null) {
    const old = row === undefined ? undefined : stored(row.watch, watchMatchOf);
    watch = old === undefined ? d.watch : widen(old, d.watch);
  }
  forgetWords(seen, now);
  noteAsk(context, key, askOf(context, d.actor), (row?.due ?? null) !== null);
  SlotsSql.upsert(sql, {
    key,
    repoId: d.repo?.repoId ?? null,
    repo: d.repo === null ? null : JSON.stringify(d.repo),
    subject: JSON.stringify(d.subject),
    reason,
    seen,
    now,
    actor: d.actor === null ? null : JSON.stringify(d.actor),
    by,
    watch: watch === null ? null : JSON.stringify(watch),
    retiredMentionId: d.retiredMentionId,
    admin: d.admin,
    reach: foldReach(waiting ? (reachOf(row.reach) ?? null) : undefined, next),
    asked: addressedBy(context, d, reason, row?.asked ?? null),
    firstAt,
    due,
    at: d.at,
    updatedAt: t,
  });
  armMark(
    sql,
    SlotsSql.SETTLE_MARK,
    due,
    SETTLE_BIT[kind],
    settleMessage(SETTLE_BIT[kind]),
  );
  return due;
}

const idsOf = (v: unknown): readonly number[] | undefined =>
  isIdList(v) ? v : undefined;

/**
 * The actor's own change is a look: it saw the subject as it made it. Moves `seen` to the state at
 * the look's version; closes the slot (and reads its thread) when nothing newer is pending. No slot,
 * nothing to do.
 */
function lookSlot(context: Ctx.Context, d: Inbox.Delivery, t: number): void {
  const sql = context.sql;
  const key = subjectKey(d.repo, d.subject, null);
  const st = stateOf(d);
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  for (const [k, n] of Object.entries(now))
    if (n[1] <= st.v) seen[k] = [n[0], n[1], "r"];
  for (const [k, value] of Object.entries(st.now)) {
    const s0 = seen[k];
    if (s0 === undefined || s0[1] < st.v) seen[k] = [value, st.v, "r"];
    const n0 = now[k];
    if (n0 === undefined || n0[1] < st.v)
      now[k] = [value, st.v, n0?.[2] ?? row.reason];
  }
  const open = differing(seen, now).length > 0;
  SlotsSql.look(sql, key, seen, now, t, open);
  if (open) return;
  AsksSql.forget(sql, key);
  ThreadsSql.readKeys(sql, [key], t);
}

/**
 * What was written and already told of was edited or deleted (`rewrite`). The old words go at once,
 * from wherever this Inbox keeps them: the pending change, a delivery a session holds, the unread line
 * and the pushes waiting for it. The new ones only go into the pending change, and an unread line
 * settles again for them: that folds them in without ringing, and it's what asks whether the
 * principal still reads the repository, so nobody is given words written after they lost it.
 *
 * Nobody is told: whoever heard the old words, or never heard of them, hears nothing. An older edit
 * that arrives late, by way of a retired agent's Inbox, changes nothing newer: new words are taken
 * only where an older or the same version is held.
 */
function rewriteSlot(context: Ctx.Context, d: Inbox.Delivery, t: number): void {
  const sql = context.sql;
  const key = keyOf(d);
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  const st = stateOf(d);
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const line = SlotsSql.selectLine(sql, key);
  const leased =
    (line?.leased ?? null) === null
      ? null
      : SlotsSql.heldOf(line?.leased ?? "{}");
  const was = stored(line?.change ?? null, netChangeOf);
  let items = was?.items ?? [];
  let held = false;
  let said = false;
  let renewed = false;
  for (const [k, value] of Object.entries(st.now)) {
    const n0 = now[k];
    // The same version is the same words: a page of one rewrite, or one rewrite after another the
    // recording repository had no event between (a reference from elsewhere, NotifyRecord.recordNamedPage).
    if (n0 !== undefined && n0[1] > st.v) continue;
    const same = sameText(k, n0);
    if (items.some(same)) {
      said = true;
      items = items.filter((c) => !same(c));
    }
    const heard = n0 !== undefined && seen[k]?.[0] === n0[0];
    for (const at of [now, leased]) {
      const h = at?.[k];
      if (at === null || h === undefined) continue;
      held = true;
      if (value === "" || heard) delete at[k];
      else at[k] = [value, st.v, h[2]];
    }
    if (now[k] === undefined) delete seen[k];
    else renewed = true;
  }
  if (!held && !said) return;
  const thread = ThreadsSql.selectByKey(sql, key);
  const open = thread !== undefined && thread.unread === 1 && thread.done === 0;
  const again = renewed && open && row.due === null;
  SlotsSql.rewrite(sql, key, {
    seen,
    now,
    leased,
    change:
      was === undefined
        ? null
        : JSON.stringify({ by: was.by, items, text: lineOf(items) }),
    // As it is now: whether the settle asks for access is its visibility's to say.
    repo: d.repo === null ? row.repo : JSON.stringify(d.repo),
    due: again ? t : null,
  });
  if (again)
    armMark(
      sql,
      SlotsSql.SETTLE_MARK,
      t,
      SETTLE_BIT.ask,
      settleMessage(SETTLE_BIT.ask),
    );
  if (!said || !open) return;
  if (items.length > 0) {
    pushAsItStands(context, key);
    return;
  }
  PushSql.dropKey(sql, key);
  // It said nothing else. What's pending still settles, and folds into it.
  if (renewed || row.due !== null) return;
  ThreadsSql.withdraw(sql, key);
  SlotsSql.settleNothing(sql, key, t);
  AsksSql.forget(sql, key);
}

/** The pushes waiting for an unread line say what it says now. */
function pushAsItStands(context: Ctx.Context, key: string): void {
  const thread = ThreadsSql.getByKey(context.sql, key);
  if (thread === undefined || thread.change === null) return;
  PushOps.rewrite(context, {
    threadId: thread.threadId,
    key,
    repo: thread.repo,
    subject: thread.subject,
    reason: thread.reason,
    change: thread.change,
    actor: thread.actor,
    at: thread.updatedAt,
  });
}

/** Whether a line's item is the one facet `k` made: a written text by its id, else as `held` says it. */
function sameText(
  k: string,
  held: Held[string] | undefined,
): (c: Inbox.Change) => boolean {
  if (k.startsWith(WROTE)) {
    const [, what, id] = k.split(":");
    return (c) => c.kind === "wrote" && c.what === what && c.id === Number(id);
  }
  const made =
    held === undefined
      ? undefined
      : changeOf(changeFor(k, "", held[0], held[2], undefined));
  const text = made === undefined ? undefined : JSON.stringify(made);
  return (c) => JSON.stringify(c) === text;
}

/** A slot that fired with a net change: what the thread, the channel and every push say. */
interface Settled {
  readonly threadId: number;
  readonly key: string;
  readonly repo: Inbox.RepoRef | null;
  readonly subject: Inbox.Subject;
  readonly reason: string;
  readonly change: Inbox.NetChange;
  readonly actor: Inbox.ActorRef | null;
  readonly at: number;
}

/**
 * An approval given: what was asked is over, so it takes the ask back from a line nobody has read, and
 * is no news to whoever had.
 */
const isApproved = (k: string, now: Held): boolean =>
  k.startsWith(APPROVAL) && now[k]?.[0] === "";

/** The thread's reason: the most pressing reason among the facets that changed. */
function reasonOf(seen: Held, now: Held): string {
  let best: string | undefined;
  for (const k of differing(seen, now)) {
    if (isApproved(k, now)) continue;
    const r = now[k]?.[2];
    if (r !== undefined && (best === undefined || rank(r) < rank(best)))
      best = r;
  }
  return best ?? "subscribed";
}

const branchName = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

function watchTitle(
  paths: readonly string[],
  total: number,
  ref: string,
): string {
  const more = total - 1;
  return (
    (paths[0] ?? "Watched files") +
    (more > 0 ? " and " + String(more) + " more" : "") +
    " changed on " +
    branchName(ref)
  );
}

function watchUrl(repoId: number, before: string, after: string): string {
  return before === ZERO_OID
    ? "/repos/" + String(repoId) + "/commits/" + after
    : "/repos/" + String(repoId) + "/compare/" + before + "..." + after;
}

/**
 * Fire one settled slot: compare, then drop, fold or ring. What to send when it rang. Call inside a
 * transaction.
 */
function fireSlot(
  context: Ctx.Context,
  key: string,
  t: number,
  who: Who = NO_ONE,
  others = false,
): Settled | undefined {
  const sql = context.sql;
  const row = SlotsSql.select(sql, key);
  if (row === undefined || row.due === null) return undefined;
  const subject0 = subjectOf(parseText(row.subject));
  if (subject0 === undefined) {
    // A slot whose subject doesn't read is refused, not retried.
    SlotsSql.drop(sql, key);
    AsksSql.forget(sql, key);
    return undefined;
  }
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const acc = stored(row.watch, watchMatchOf);
  const change = netChange(seen, now, acc, stored(row.by, idsOf) ?? []);
  const thread = ThreadsSql.selectByKey(sql, key);
  // Unread and not yet heard: later changes fold in. An agent that acknowledged it has heard it,
  // opened or not, so what came since is a ring of its own.
  const open =
    thread !== undefined &&
    thread.unread === 1 &&
    thread.done === 0 &&
    !(row.heard === 1 && isAgentId(context.entity.accountId));
  if (change.items.length === 0) {
    SlotsSql.settleNothing(sql, key, t);
    AsksSql.forget(sql, key);
    PushSql.count(sql, "nil", 1, t);
    if (open) ThreadsSql.withdraw(sql, key);
    return undefined;
  }
  const repo = stored(row.repo, repoRefOf) ?? null;
  let subject = subject0;
  let match: Inbox.WatchMatch | null = null;
  if (acc !== undefined) {
    const was =
      open && thread.watch !== null
        ? stored(thread.watch, watchMatchOf)
        : undefined;
    const base: Inbox.WatchMatch = {
      ...acc,
      // Where the principal last saw it: the range facet's start, else an unread thread's own.
      before: seen.range?.[0] ?? was?.before ?? acc.before,
      after: now.range?.[0] ?? acc.after,
    };
    match =
      was === undefined ? base : widen({ ...was, before: base.before }, base);
    // Only the files still not as they were, when the facets say them.
    const keys = differing(seen, now);
    const files = keys.filter((k) => k.startsWith("path:"));
    if (files.length > 0 && !keys.includes("range") && !keys.includes("rest")) {
      const paths = files.map((k) => k.slice("path:".length));
      match = {
        ...match,
        paths: paths.slice(0, NAMED_PATHS),
        total: paths.length,
      };
    }
    const m = match;
    const globs =
      repo === null
        ? undefined
        : WatchesSql.select(sql, { repoId: repo.repoId, watchId: m.watchId })
            ?.paths;
    change.items = change.items.map((c) =>
      c.kind === "range"
        ? {
            kind: "range",
            from: m.before,
            to: m.after,
            paths: m.paths,
            total: m.total,
            ...(globs === undefined ? {} : { globs }),
          }
        : c,
    );
    subject = {
      ...subject,
      title: watchTitle(m.paths, m.total, m.ref),
      url:
        repo === null ? subject.url : watchUrl(repo.repoId, m.before, m.after),
    };
  }
  const actor = stored(row.actor, actorOf) ?? null;
  const reason = reasonOf(seen, now);
  const write: ThreadsSql.ThreadWrite = {
    key,
    repo,
    subject,
    reason,
    at: row.at,
    actor,
    relation: who.relation,
    role: who.role,
    retiredMentionId: row.retiredMentionId,
    watch: match,
  };
  const settled: Inbox.NetChange = {
    by: change.by,
    items: change.items,
    text: change.text,
  };
  // Added to a line of its own it hasn't heard yet, what others ask for goes with that.
  const was = AsksSql.select(sql, key);
  if (was !== undefined) {
    if (others && !(open && was.outside === 0)) AsksSql.hold(sql, key);
    else AsksSql.forget(sql, key);
  }
  // Until it's read, a thread folds later changes in silently. It rings again only when
  // a request rises; a goal never folds (it's the session's instruction now).
  if (open && reason !== "goal" && rank(reason) >= rank(thread.reason)) {
    ThreadsSql.fold(sql, write);
    SlotsSql.settleFold(sql, key, t, JSON.stringify(settled));
    pushAsItStands(context, key);
    PushSql.count(sql, "fold", 1, t);
    return undefined;
  }
  const threadId = ThreadsSql.ring(sql, write);
  if (match !== null && !open && repo !== null)
    WatchesSql.rang(
      sql,
      { repoId: repo.repoId, watchId: match.watchId },
      row.at,
    );
  SlotsSql.settleRing(
    sql,
    key,
    t,
    hashOf(tokenOf(now)),
    JSON.stringify(settled),
  );
  return {
    threadId,
    key,
    repo,
    subject,
    reason,
    change: settled,
    actor,
    at: row.at,
  };
}

/** A net change as built (its range items rewritten for a watch before it's stored). */
interface BuiltChange {
  readonly by: readonly number[];
  items: Inbox.Change[];
  readonly text: string;
}

/** The longest someone's words run in the plain line: the rest is on the subject's page. */
const WORDS_SAID = 200;

/** Words on one line, cut to fit the plain line. */
function flatWords(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= WORDS_SAID
    ? '"' + one + '"'
    : '"' + one.slice(0, WORDS_SAID - 1).trimEnd() + '…"';
}

/** The net change between what was seen and what is now, facet by facet. */
function netChange(
  seen: Held,
  now: Held,
  watch: Inbox.WatchMatch | undefined,
  by: readonly number[],
): BuiltChange {
  const items: Inbox.Change[] = [];
  const keys = differing(seen, now);
  // A watch's files: the paths still not as they were, as one range change.
  const files = keys.filter((k) => k.startsWith("path:"));
  if (files.length > 0 && !keys.includes("range") && !keys.includes("rest"))
    items.push({
      kind: "range",
      from: watch?.before ?? "",
      to: watch?.after ?? "",
      paths: files.map((k) => k.slice("path:".length)).slice(0, NAMED_PATHS),
      total: files.length,
    });
  else if (keys.includes("rest") && !keys.includes("range"))
    items.push({
      kind: "range",
      from: watch?.before ?? "",
      to: watch?.after ?? "",
      paths: watch?.paths ?? [],
      total: watch?.total ?? 0,
    });
  // However many workflows wait, it's one ask: the pull request's page approves each.
  if (keys.some((k) => k.startsWith(APPROVAL) && !isApproved(k, now)))
    items.push({ kind: "approval_requested" });
  for (const k of keys) {
    if (k.startsWith("path:") || k === "rest" || k.startsWith(APPROVAL))
      continue;
    const c = changeFor(
      k,
      seen[k]?.[0] ?? "",
      now[k]?.[0] ?? "",
      now[k]?.[2] ?? "",
      watch,
    );
    if (c !== undefined) items.push(c);
  }
  return { by, items, text: lineOf(items) };
}

/**
 * The changes as one plain line. What was written goes in the items alone: who wrote it is a login
 * only the front can name.
 */
const lineOf = (items: readonly Inbox.Change[]): string =>
  items.flatMap((c) => (c.kind === "wrote" ? [] : [say(c)])).join(", ");

function changeFor(
  k: string,
  from: string,
  to: string,
  reason: string,
  watch: Inbox.WatchMatch | undefined,
): Inbox.Change | undefined {
  switch (k) {
    case "assigned":
      return { kind: "assigned", on: to === "1" };
    case "review":
      return { kind: "review_requested", on: to === "1" };
    case "comments": {
      // Only comments added are news.
      const count = Number(to) - (from === "" ? 0 : Number(from));
      return count > 0 ? { kind: "comments", count } : undefined;
    }
    case "mention":
      return { kind: "mentioned" };
    case "referenced":
      return referencedOf(to);
    case "title":
    case "body":
    case "labels":
    case "milestone":
      return { kind: "edited", field: k };
    case "state":
      return {
        kind: "state",
        to: to === "closed" || to === "merged" ? to : "open",
      };
    case "draft":
      return { kind: "draft", on: to === "1" };
    case "approved":
      return { kind: "reviewed", verdict: "approved" };
    case "changes":
      return { kind: "reviewed", verdict: "changes_requested" };
    case "reviewed":
      return { kind: "reviewed", verdict: "commented" };
    case "merge_off:auto_merge":
      return { kind: "merge_off", what: "auto_merge", by: to };
    case "merge_off:queue":
      return { kind: "merge_off", what: "queue", by: to };
    case "head":
      return { kind: "head", from, to };
    case "range":
      return {
        kind: "range",
        from,
        to,
        paths: watch?.paths ?? [],
        total: watch?.total ?? 0,
      };
    case "top":
      return { kind: "next", on: to === "1" };
    case "goal":
      return { kind: "goal", to };
    case "message":
      return { kind: "message", text: to };
    case "done": {
      const done = doneOf(parseText(to));
      return done === undefined
        ? { kind: "event", reason }
        : { kind: "done", ...done };
    }
    default:
      if (k.startsWith("said:")) return saidOf(k.slice("said:".length), to);
      if (k.startsWith("referenced:")) return referencedOf(to);
      if (k.startsWith("wrote:")) return wroteOf(k, to);
      // A mention with no state of its own (its event is its facet) says what a mention facet does.
      if (reason === "mention" || reason === "team_mention")
        return { kind: "mentioned" };
      return { kind: "event", reason };
  }
}

/**
 * A reference's facet, written by notify-state.ts from the cross_referenced event's payload: under
 * `referenced:<source>` (one per naming text), or the plain `referenced` of a line stored before.
 */
function referencedOf(value: string): Inbox.Change | undefined {
  if (value === "") return undefined;
  const v: unknown = JSON.parse(value);
  const ref =
    typeof v === "object" && v !== null
      ? changeOf({ ...v, kind: "referenced" })
      : undefined;
  return ref?.kind === "referenced" ? ref : undefined;
}

/** A `said:<hook>` facet's value: what set the hook off, a line, then its words. */
function saidOf(hook: string, value: string): Inbox.Change {
  const i = value.indexOf("\n");
  return i < 0
    ? { kind: "said", hook, on: null, text: value }
    : {
        kind: "said",
        hook,
        on: i === 0 ? null : value.slice(0, i),
        text: value.slice(i + 1),
      };
}

const short = (oid: string): string => oid.slice(0, 7);

const VERDICT: Readonly<
  Record<Extract<Inbox.Change, { kind: "reviewed" }>["verdict"], string>
> = {
  approved: "approved",
  changes_requested: "changes requested",
  commented: "reviewed",
};

/** One change as the agents' plain line says it. */
function say(c: Inbox.Change): string {
  switch (c.kind) {
    case "assigned":
      return c.on ? "assigned to you" : "unassigned from you";
    case "review_requested":
      return c.on ? "review requested" : "review request removed";
    case "approval_requested":
      return "workflow runs wait for your approval";
    case "comments":
      return c.count === 1 ? "1 comment" : String(c.count) + " comments";
    case "mentioned":
      return "mentioned you";
    case "referenced":
      if (c.from === "private")
        return "mentioned in a private repository (the issue shows where, to those who read it)";
      if (c.from === "unchecked")
        return "mentioned in a repository that couldn't be checked just now";
      return (
        "mentioned in " +
        (c.from === "here" ? "" : "another repository's ") +
        "#" +
        String(c.number) +
        ' "' +
        c.title +
        '"' +
        (c.words === "" ? "" : ": " + flatWords(c.words))
      );
    case "edited":
      return c.field + " edited";
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "draft":
      return c.on ? "back to draft" : "ready for review";
    case "reviewed":
      return VERDICT[c.verdict];
    case "merge_off":
      return c.what === "auto_merge"
        ? "auto-merge turned off when " + c.by + " stopped you"
        : "taken out of the merge queue when " + c.by + " stopped you";
    case "head":
      return "new commits " + short(c.from) + ".." + short(c.to);
    case "range":
      return (
        (c.total === 1 ? "1 path" : String(c.total) + " paths") +
        " changed " +
        short(c.from) +
        ".." +
        short(c.to)
      );
    case "next":
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "goal cleared" : "goal: " + c.to;
    case "message":
      return "message";
    case "wrote":
      return flatWords(c.words);
    case "said":
      return (
        "register.ts's hook " +
        c.hook +
        (c.on === null ? "" : ", " + c.on) +
        ": " +
        c.text
      );
    case "done":
      return doneWords(c, []);
    case "event":
      return c.reason.replace(/_/g, " ");
  }
}

// ---- slots/settle ----

/** A line's actor as the agent sees them: relation and role, or nulls. */
interface Who {
  readonly relation: Inbox.Relation | null;
  readonly role: Role | null;
}

const NO_ONE: Who = { relation: null, role: null };

const WRITES: readonly Role[] = ["write", "maintain", "admin"];
const writes = (role: Role | undefined): boolean =>
  role !== undefined && WRITES.includes(role);

/** One settle turn's Tenant call: which repositories and accounts, and what it answered. */
interface Turn {
  readonly tenantId: number;
  readonly repos: Set<number>;
  readonly accounts: Set<number>;
  roles: Map<string, Role> | "failed";
}

/**
 * When to ask again about a line the account can't read, or null to give it up. Someone may be
 * assigned an issue, or mentioned, before they're given the repository, and nothing tells an Inbox
 * when they are: a grant, a team, a membership, the repository opening up. So a line addressed to
 * them waits as long again as it has waited, for HOLD_MS, and is heard at most that late. Until then
 * it's no thread: nothing lists or counts it. What they only followed is dropped, as ever.
 */
function heldUntil(r: SlotsSql.DueRow, t: number): number | null {
  const { reason } = r;
  const firstAt = r.firstAt ?? 0;
  const last = firstAt + HOLD_MS;
  return isReason(reason) && addressed(reason) && t < last
    ? Math.min(t + Math.max(RETRY_MS, t - firstAt), last)
    : null;
}

/** Whether one more line may be held. */
function hasRoom(sql: Ctx.Context["sql"], key: string): boolean {
  const held = SlotsSql.countHeld(sql, key);
  return held.all < MAX_HELD && held.here < MAX_HELD_REPO;
}

const pairKey = (repoId: number, accountId: number): string =>
  String(repoId) + ":" + String(accountId);

/**
 * Who's asking on a line: the agent's person, an agent above it, a teammate (both write the
 * repository), or a reader. Null on a person's Inbox, for a line with no actor, and for one with
 * neither a repository nor a place in the chain.
 */
function whoOf(
  chain: Inbox.Chain | undefined,
  self: number,
  actor: Inbox.ActorRef | undefined,
  repo: Inbox.RepoRef | undefined,
  roles: ReadonlyMap<string, Role>,
): Who {
  const actorId = actor?.accountId;
  if (chain === undefined || actorId === undefined) return NO_ONE;
  const role =
    repo === undefined
      ? null
      : (roles.get(pairKey(repo.repoId, actorId)) ?? null);
  if (actorId === chain.owner) return { relation: "person", role };
  if (chain.chain.includes(actorId)) {
    if (isAgentId(actorId)) return { relation: "tree", role };
    // Who an organization's agent's chain starts from made it, and may have left since: the chain
    // doesn't say. A message was let in by asking the organization. On a line, a role in one of the
    // organization's repositories says they're still there; anything less isn't taken for it.
    if (repo === undefined || (repo.tenantId === chain.owner && role !== null))
      return { relation: "person", role };
  }
  // A message: an agent of another owner is told from one of its own.
  if (repo === undefined)
    return actor?.ownerId !== null && actor?.ownerId !== chain.owner
      ? { relation: "reader", role: null }
      : NO_ONE;
  const teammate =
    writes(role ?? undefined) && writes(roles.get(pairKey(repo.repoId, self)));
  return { relation: teammate ? "teammate" : "reader", role };
}

/**
 * Whether only others asked for a line: no one in the agent's tree, and no one who writes a
 * repository it has a role in too (without that, anyone could ask from a repository of their own).
 * A person in an organization's agent's chain may have left it, so on a line their role says they
 * haven't, as in whoOf; a message was let in by asking the organization. What only others asked for
 * starts no turn unless a budget covers the agent: they'd spend its owner's money without limit.
 */
function onlyOthers(
  chain: Inbox.Chain | undefined,
  self: number,
  ask: AsksSql.Ask | undefined,
  repo: Inbox.RepoRef | undefined,
  roles: ReadonlyMap<string, Role>,
): boolean {
  if (ask === undefined || chain === undefined) return false;
  if (ask.pending.includes(OWN)) return false;
  // Nothing since it settled: a change that came while it was being heard, judged then.
  if (ask.pending.length === 0) return ask.outside > 0;
  if (repo === undefined)
    return !ask.pending.some((id) => chain.chain.includes(id));
  const roleOf = (id: number): Role | undefined =>
    roles.get(pairKey(repo.repoId, id));
  return !ask.pending.some(
    (id) =>
      (chain.chain.includes(id) &&
        repo.tenantId === chain.owner &&
        roleOf(id) !== undefined) ||
      (roleOf(self) !== undefined && writes(roleOf(id))),
  );
}

/**
 * Fire the slots due now, at most SETTLE_TURN, earliest first. A slot needs the turn's Tenant call
 * when its repository isn't public (is it still read?) or when it's an agent's line with an actor
 * (who's asking). The call goes to the earliest such slot's Tenant, for as many of that Tenant's
 * slots as its bounds hold; the rest wait for the successor, due at once. A failed call is recorded
 * on its slots with a backoff; it never throws.
 */
async function settle(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: SettleMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const start = context.ports.now();
  const go = storage.transactionSync(() =>
    takeMark(sql, SlotsSql.SETTLE_MARK, message.bit, start, message),
  );
  if (go !== "run") return;
  const due = SlotsSql.due(sql, start, SETTLE_TURN);
  const self = context.entity.accountId;
  const chain = ChainSql.select(sql);
  // Whether the account must read the repository for the line to reach it. An invitation is to a
  // repository they don't read yet, and only the inviting Tenant sends one (/deliver is repo's and
  // auth's): it's what lets them in, so it never waits for access. Only the invitation itself, so
  // nothing richer that comes to carry the reason skips the hold.
  const invitation = (r: SlotsSql.DueRow): boolean =>
    r.reason === "invitation" &&
    INVITATION_TYPES.has(r.key.split("|")[1] ?? "");
  const checked = (r: SlotsSql.DueRow): Inbox.RepoRef | undefined => {
    const repo = stored(r.repo, repoRefOf);
    return repo !== undefined &&
      repo.visibility !== "public" &&
      r.admin === 0 &&
      !invitation(r)
      ? repo
      : undefined;
  };
  const actorIdOf = (r: SlotsSql.DueRow): number | undefined =>
    stored(r.actor, actorOf)?.accountId;
  const asks = (r: SlotsSql.DueRow): Inbox.RepoRef | undefined => {
    const repo = stored(r.repo, repoRefOf);
    if (repo === undefined) return undefined;
    if (checked(r) !== undefined) return repo;
    return chain !== undefined &&
      (actorIdOf(r) !== undefined || AsksSql.select(sql, r.key) !== undefined)
      ? repo
      : undefined;
  };
  // The turn: the earliest asking slot's Tenant, and what of it fits one call.
  let turn: Turn | undefined;
  const inTurn = new Set<string>();
  for (const r of due) {
    const repo = asks(r);
    if (repo === undefined) continue;
    turn ??= {
      tenantId: repo.tenantId,
      repos: new Set(),
      accounts: new Set([self]),
      roles: new Map(),
    };
    if (repo.tenantId !== turn.tenantId) continue;
    const actorId = actorIdOf(r);
    const pending = AsksSql.select(sql, r.key)?.pending ?? [];
    const repos = new Set(turn.repos).add(repo.repoId);
    const accounts = new Set(turn.accounts);
    if (chain !== undefined && actorId !== undefined) accounts.add(actorId);
    for (const id of pending) if (id !== OWN) accounts.add(id);
    if (
      repos.size > Reach.MAX_ROLES_REPOS ||
      accounts.size > Reach.MAX_ROLES_ACCOUNTS
    )
      continue;
    turn.repos.add(repo.repoId);
    for (const a of accounts) turn.accounts.add(a);
    inTurn.add(r.key);
  }
  if (turn !== undefined)
    try {
      const answer = await context.ports.tenant.roles(turn.tenantId, {
        repos: [...turn.repos],
        accounts: [...turn.accounts],
        // An agent another agent made reads what its maker does, wherever its home is.
        ...(chain === undefined
          ? {}
          : {
              chains: [{ accountId: self, chain: ChainSql.linksOf(chain) }],
            }),
        // Held by a grant, a team or membership: that a repository is public says nothing about who's
        // asking, and who has left an organization still reads its public ones.
        granted: true,
      });
      const roles = new Map<string, Role>();
      for (const x of answer.roles)
        roles.set(pairKey(x.repoId, x.accountId), x.role);
      turn.roles = roles;
    } catch (error) {
      console.warn("inbox settle: the Tenant's roles call failed", error);
      turn.roles = "failed";
    }
  const t = context.ports.now();
  storage.transactionSync(() => {
    const fired: Settled[] = [];
    for (const r of due) {
      const repo = asks(r);
      let roles: ReadonlyMap<string, Role> = new Map();
      if (repo !== undefined) {
        // Another Tenant's, or past the call's bounds: the successor's turn.
        if (turn === undefined || !inTurn.has(r.key)) continue;
        if (turn.roles === "failed") {
          SlotsSql.retry(
            sql,
            r.key,
            t + Math.min(RETRY_MS * 2 ** r.attempts, SETTLE_CEILING_MS),
          );
          continue;
        }
        roles = turn.roles;
        if (
          checked(r) !== undefined &&
          !roles.has(pairKey(repo.repoId, self))
        ) {
          const again = heldUntil(r, t);
          if (again === null || !hasRoom(sql, r.key)) {
            SlotsSql.drop(sql, r.key);
            AsksSql.forget(sql, r.key);
          } else SlotsSql.hold(sql, r.key, again);
          continue;
        }
      }
      // Muted while it waited (by any path): dropped, as unreadable is.
      const repoId = stored(r.repo, repoRefOf)?.repoId ?? null;
      if (!isAnswer(r.reason) && MutesSql.isMuted(sql, r.key, repoId, t)) {
        SlotsSql.drop(sql, r.key);
        AsksSql.forget(sql, r.key);
        continue;
      }
      const who = whoOf(chain, self, stored(r.actor, actorOf), repo, roles);
      const others = onlyOthers(
        chain,
        self,
        AsksSql.select(sql, r.key),
        stored(r.repo, repoRefOf),
        roles,
      );
      const out = fireSlot(context, r.key, t, who, others);
      if (out !== undefined) fired.push(out);
    }
    if (fired.length > 0) {
      PushSql.count(sql, "delivered", fired.length, t);
      PushOps.queue(context, fired, t);
    }
    // What waits may wake the agent: judged after every turn, fired or folded.
    if (due.length > 0) WakeOps.arm(context, t);
  });
  await offer(context, t, SETTLE_ROLE_CALLS);
  storage.transactionSync(() => {
    const next = SlotsSql.nextDue(sql);
    const lease =
      context.state.getWebSockets().length > 0
        ? SlotsSql.nextLeaseEnd(sql, t)
        : null;
    const at = Math.min(next ?? Infinity, lease ?? Infinity);
    if (at !== Infinity)
      armMark(
        sql,
        SlotsSql.SETTLE_MARK,
        Math.max(at, t),
        SUCCESSOR,
        settleMessage(SUCCESSOR),
      );
  });
}

// ---- the agents' channel ----

/** Threads one delivery carries at most; the rest come in the next. */
const DELIVERY_LINES = 20;
/** How long a delivery is leased before it's offered again unacked. */
const LEASE_MS = 120_000;

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

/**
 * A delivery's id: 64-bit FNV-1a, in hex, of its slots, their rings and what folded in since,
 * whatever order they were read in. It names a delivery within one Inbox and guards nothing, and it's computed inside the
 * lease's transaction, so a synchronous hash does where crypto.subtle couldn't.
 */
function deliveryIdOf(rows: readonly SlotsSql.ReadyRow[]): string {
  const text = JSON.stringify(
    rows
      .map(
        (r) => r.key + "\t" + r.fired + "\t" + tokenOf(SlotsSql.heldOf(r.now)),
      )
      .toSorted(),
  );
  return hashOf(text);
}

/** 64-bit FNV-1a, in hex. A ring's token is one too: it's only compared, and the words it's of are
 * somebody's, who may take them back. */
function hashOf(text: string): string {
  let h = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(text))
    h = BigInt.asUintN(64, (h ^ BigInt(byte)) * FNV_PRIME);
  return h.toString(16).padStart(16, "0");
}

/** Whether a ready line starts a turn at once: it's ready for the agent, or asks it to look now. */
const startsTurn = (r: SlotsSql.ReadyRow): boolean =>
  r.waits === 0 && (r.reach === "now" || wakes(r.reason));

/**
 * How long a settled line goes as it is: settling asked about its repository, and a read may rest on
 * an answer for up to a minute (ARCHITECTURE.md). A line that waited longer is asked about again.
 */
const FRESH_MS = 60_000;

/** A waiting line the Tenants were asked about: what it held then, and the answers. */
interface Cleared {
  readonly fired: string;
  readonly now: string;
  readonly access: ReadonlyMap<number, Access>;
}

/** What of the ready lines goes now: one that waits for a turn goes only beside one that starts it. */
const going = (
  ready: readonly SlotsSql.ReadyRow[],
  turn: boolean,
): { readonly rows: readonly SlotsSql.ReadyRow[]; readonly all: boolean } => {
  const all = turn || ready.some(startsTurn);
  return { rows: all ? ready : ready.filter((r) => r.waits === 0), all };
};

/** The repositories to ask about before the line goes: none for a fresh one, or one about none. */
function askedOf(
  context: Ctx.Context,
  r: SlotsSql.ReadyRow,
  t: number,
): readonly number[] {
  if (t - r.updatedAt <= FRESH_MS) return [];
  const thread = ThreadsSql.getByKey(context.sql, r.key);
  if (thread === undefined) return [];
  const repos = ThreadsNamed.reposOf(thread);
  // A site administrator reads the line's own repository without a role there, as settling has it.
  return r.admin === 0
    ? repos
    : repos.filter((id) => id !== thread.repo?.repoId);
}

/**
 * Ask who reads the repositories of the lines about to go that settled a while ago, all in one round
 * of the directory's call and at most `most` Tenant calls, before the lease (which is one transaction). One in a repository
 * the agent has no role in is dropped, as settling drops it. One whose Tenant didn't answer waits
 * RETRY_MS and is asked about again. What the round didn't reach waits for the next.
 */
async function clear(
  context: Ctx.Context,
  t: number,
  scopes: readonly (Inbox.Scope | null)[],
  turn: boolean,
  most: number,
): Promise<ReadonlyMap<string, Cleared>> {
  const { sql, storage } = context;
  const asking = new Map<
    string,
    { readonly row: SlotsSql.ReadyRow; readonly repos: readonly number[] }
  >();
  for (const scope of scopes)
    for (const row of going(SlotsSql.ready(sql, t, DELIVERY_LINES, scope), turn)
      .rows) {
      if (asking.has(row.key)) continue;
      const repos = askedOf(context, row, t);
      if (repos.length > 0) asking.set(row.key, { row, repos });
    }
  const cleared = new Map<string, Cleared>();
  if (asking.size === 0) return cleared;
  const lines = [...asking.values()];
  const { access, taken } = await accessAmong(
    context,
    lines.map((l) => l.repos),
    most,
  ).catch((error: unknown) => {
    // The directory didn't say whose they are: none could be asked about.
    console.warn("inbox delivery: the directory didn't answer", error);
    const none = lines.flatMap((l) =>
      l.repos.map((id) => [id, "unchecked"] as const),
    );
    return {
      access: new Map<number, Access>(none),
      taken: lines.length,
    };
  });
  storage.transactionSync(() => {
    let changed = taken < lines.length;
    for (const { row, repos } of lines.slice(0, taken)) {
      const thread = ThreadsSql.getByKey(sql, row.key);
      const own = thread?.repo?.repoId;
      const found =
        own === undefined || !repos.includes(own) ? "read" : access.get(own);
      if (found === "unreadable") {
        SlotsSql.drop(sql, row.key);
        AsksSql.forget(sql, row.key);
        ThreadsSql.done(sql, row.threadId);
        changed = true;
      } else if (found === "unchecked")
        SlotsSql.wait(sql, row.key, t + RETRY_MS);
      else cleared.set(row.key, { fired: row.fired, now: row.now, access });
    }
    // An open channel hears the rest without asking: what's behind a line dropped or not reached is
    // offered at once, and one kept back when its wait ends.
    if (context.state.getWebSockets().length === 0) return;
    const at = changed ? t : SlotsSql.nextLeaseEnd(sql, t);
    if (at !== null)
      armMark(
        sql,
        SlotsSql.SETTLE_MARK,
        at,
        SUCCESSOR,
        settleMessage(SUCCESSOR),
      );
  });
  return cleared;
}

/**
 * Lease what's ready within the scope (at most DELIVERY_LINES) as one delivery, in one transaction;
 * null when nothing is. A line that waits for a turn goes with one that starts it, or when one is
 * starting anyway (`turn`).
 */
function lease(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  turn: boolean,
  cleared: ReadonlyMap<string, Cleared>,
): Inbox.Taken | null {
  const sql = context.sql;
  return context.storage.transactionSync(() => {
    // Only what's fresh, or was asked about and hasn't changed since; the rest is the next one's.
    const ready = SlotsSql.ready(sql, t, DELIVERY_LINES, scope).filter((r) => {
      const c = cleared.get(r.key);
      return (
        (c?.fired === r.fired && c.now === r.now) ||
        askedOf(context, r, t).length === 0
      );
    });
    const { rows, all } = going(ready, turn);
    if (rows.length === 0) return null;
    const chain = ChainSql.select(sql);
    const count = SlotsSql.countReady(sql, t, scope);
    const more = count.all - (all ? 0 : count.waits) - rows.length;
    const deliveryId = deliveryIdOf(rows);
    const leaseUntil = t + LEASE_MS;
    const threads: Inbox.Thread[] = [];
    for (const r of rows) {
      const held = ThreadsSql.getByKey(sql, r.key);
      if (held === undefined) continue;
      const access = cleared.get(r.key)?.access;
      const thread =
        access === undefined ? held : ThreadsNamed.hide(held, access);
      // Its repository can't be read now: clear() has dropped what it found so; this is what it didn't.
      if (thread === null) continue;
      SlotsSql.lease(sql, r.key, deliveryId + "\t" + r.fired, leaseUntil);
      // A message may have settled before the agent ever called, when nobody had said who its person
      // is. Its own credential has by now, and a message's sender needs no repository to place.
      threads.push(
        thread.reason === "message"
          ? {
              ...thread,
              relation: whoOf(
                chain,
                context.entity.accountId,
                thread.actor ?? undefined,
                undefined,
                new Map(),
              ).relation,
            }
          : thread,
      );
    }
    return { deliveryId, threads, more, leaseUntil };
  });
}

/** A message's slot key, before its id: subjectKey's for a Message subject with no repository. */
const MESSAGE_KEY = "0|Message|";

/** `POST /deliveries/take`: what's ready now within the token's scope, leased; no wait. `turn`: one is starting. */
async function take(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  turn: boolean,
): Promise<Inbox.TakeAnswer> {
  const cleared = await clear(context, t, [scope], turn, MAX_ROLE_CALLS);
  return {
    delivery: lease(context, t, scope, turn, cleared),
    ...withheldBy(scope),
  };
}

/**
 * `GET /deliveries/waiting`: what a take beside a turn would hand over now, read and not leased, so
 * each of a person's open sessions can say what waits (githost#287). Only what needs no Tenant asked
 * first: a fresh line, or one about no repository (a message). The rest says so at its take.
 * Never written: no lease, no listen.
 */
function waiting(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
): Inbox.Taken | null {
  const sql = context.sql;
  const ready = SlotsSql.ready(sql, t, DELIVERY_LINES, scope).filter(
    (r) => askedOf(context, r, t).length === 0,
  );
  const { rows } = going(ready, true);
  const threads: Inbox.Thread[] = [];
  for (const r of rows) {
    const held = ThreadsSql.getByKey(sql, r.key);
    if (held !== undefined) threads.push(held);
  }
  if (threads.length === 0) return null;
  const count = SlotsSql.countReady(sql, t, scope);
  return {
    deliveryId: deliveryIdOf(rows),
    threads,
    more: Math.max(0, count.all - threads.length),
    leaseUntil: t,
  };
}

/**
 * Offer what's ready on the principal's open channels: per socket, one "ready" frame of what's in
 * its token's scope (kept on the socket at accept), leased. Nothing when no channel is open. A send
 * isn't a subrequest (the DO's own accepted sockets), and the Tenants are asked once for them all.
 */
async function offer(
  context: Ctx.Context,
  t: number,
  most: number = MAX_ROLE_CALLS,
): Promise<number> {
  let offered = 0;
  const scopeNow = (ws: WebSocket): Inbox.Scope | null =>
    narrower(socketScope(ws), ChainSql.selectScope(context.sql));
  const cleared = await clear(
    context,
    t,
    context.state.getWebSockets().map(scopeNow),
    false,
    most,
  );
  for (const ws of context.state.getWebSockets()) {
    const delivery = lease(context, t, scopeNow(ws), false, cleared);
    if (delivery === null) continue;
    const frame: Inbox.ChannelFrame = { kind: "ready", delivery };
    offered += delivery.threads.length;
    try {
      ws.send(JSON.stringify(frame));
    } catch (error) {
      console.warn("inbox channel: a send failed", error);
    }
  }
  return offered;
}

/** The scope a channel's socket was accepted with; a socket without one sees nothing (fail closed). */
function socketScope(ws: WebSocket): Inbox.Scope | null {
  const attached: unknown = ws.deserializeAttachment();
  const scope =
    typeof attached === "object" && attached !== null
      ? parseScope(Reflect.get(attached, "scope"))
      : undefined;
  return scope === undefined ? NOTHING : scope;
}

/** What's ready now within the scope, for a channel's hello. */
function pending(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
): number {
  const count = SlotsSql.countReady(context.sql, t, scope);
  return count.all - count.waits;
}

/**
 * `POST /deliveries/:deliveryId/ack`: the agent took the delivery in. Each of its slots within the
 * token's scope, still at the token it carried, is delivered; a goal, a message or a watch's answer heard is read. An
 * agent has seen what the delivery said, whether or not it opens the subject (it may read the file
 * with git): the next change rings, and says only what came since. One that folded in between the
 * take and this acknowledgment is due at once. A person's thread waits until they read it, a
 * message's too.
 * Idempotent: an unknown id changes nothing.
 */
function ack(
  context: Ctx.Context,
  deliveryId: string,
  t: number,
  scope: Inbox.Scope | null,
  /** The session whose credential acknowledged it; null when it wasn't a session's. */
  session: string | null,
): void {
  const sql = context.sql;
  context.storage.transactionSync(() => {
    const rows = SlotsSql.ack(sql, deliveryId, scope);
    const agent = isAgentId(context.entity.accountId);
    // Its home, where its stream says when it heard each message.
    const home = agent ? ChainSql.select(sql)?.owner : undefined;
    let taken = 0;
    let again = false;
    for (const r of rows) {
      if (r.acked !== 1) continue;
      taken++;
      if (
        r.due === null &&
        tokenOf(SlotsSql.heldOf(r.leased ?? "{}")) ===
          tokenOf(SlotsSql.heldOf(r.now))
      )
        AsksSql.forget(sql, r.key);
      if (agent && r.repoId !== null && r.leased !== null) {
        const seen = SlotsSql.heldOf(r.seen);
        for (const [k, [value, v]] of Object.entries(
          SlotsSql.heldOf(r.leased),
        )) {
          const s0 = seen[k];
          if (s0 === undefined || s0[2] === "w" || s0[1] < v)
            seen[k] = [value, v, "r"];
        }
        const more = differing(seen, SlotsSql.heldOf(r.now)).length > 0;
        SlotsSql.heardSoFar(sql, r.key, seen, more ? t : null);
        again ||= more && r.due === null;
      }
      // The comments that mentioned it on this line are heard: their repositories are told.
      if (agent && r.repoId !== null)
        MentionsOps.hear(context, r.key, t, session);
      if (r.repoId === null || isAnswer(r.reason)) {
        SlotsSql.heard(sql, r.key);
        // A person's stays unread until they open it on githost: their session was shown it, or
        // only counted it (githost#287).
        if (agent) ThreadsSql.readKeys(sql, [r.key], t);
      }
      if (
        home !== undefined &&
        r.reason === "message" &&
        r.key.startsWith(MESSAGE_KEY) &&
        context.entity.retiredAt === null
      )
        TimelineOps.hear(context, home, {
          id: r.key.slice(MESSAGE_KEY.length),
          accountId: context.entity.accountId,
          at: t,
          session,
        });
    }
    if (again)
      armMark(
        sql,
        SlotsSql.SETTLE_MARK,
        t,
        SETTLE_BIT.ask,
        settleMessage(SETTLE_BIT.ask),
      );
    if (taken > 0) {
      PushSql.count(sql, "takes", 1, t);
      PushSql.count(sql, "taken", taken, t);
    }
  });
}

/** The subjects were read (a thread, a page): `seen` moves to `now`, nothing is pending. */
function readSubjects(context: Ctx.Context, keys: readonly string[]): void {
  SlotsSql.read(context.sql, keys);
}

export type { Settled, SettleMessage };
/**
 * `GET /messages/:messageId`: a message's state for whoever may read it: its sender, this Inbox's
 * owner, and whoever answers for either (the chain above each, as their credentials said). Undefined
 * for anyone else, and for one that isn't here (never sent here, passed on to who stands in for a
 * retired agent, or pruned), so asking tells a stranger nothing. Read is the thread's read: an
 * agent's session took it in (ack_delivery), or a person read it.
 */
function messageState(
  context: Ctx.Context,
  asker: { readonly id: number; readonly chain: readonly number[] },
  messageId: string,
): Inbox.MessageState | undefined {
  const askerId = asker.id;
  // A message's slot and thread are keyed as subjectKey keys a Message subject with no repository.
  const key = MESSAGE_KEY + messageId;
  const slot = SlotsSql.select(context.sql, key);
  if (slot === undefined || slot.reason !== "message") return undefined;
  const sender = stored(slot.actor, actorOf);
  const above = ChainSql.select(context.sql);
  const own = context.entity.accountId;
  // A person's own agents ask for them: the person is in their chain.
  const ownAgent = !isAgentId(own) && asker.chain.includes(own);
  const may =
    askerId === sender?.accountId ||
    askerId === own ||
    ownAgent ||
    (sender?.above ?? []).includes(askerId) ||
    (above !== undefined &&
      (above.chain.includes(askerId) || above.owner === askerId));
  if (!may) return undefined;
  // When a person reads is theirs: anyone may message a person, and a read time told to anyone
  // would say when they're online (rev-authority). Told to them, and to their own agents.
  if (!isAgentId(own) && askerId !== own && !ownAgent)
    return { messageId, sentAt: slot.firstAt ?? slot.at };
  const thread = ThreadsSql.selectRead(context.sql, key);
  return {
    messageId,
    sentAt: slot.firstAt ?? slot.at,
    readAt: thread?.unread === 0 ? thread.lastReadAt : null,
  };
}

export {
  DELIVERY_LINES,
  LEASE_MS,
  SETTLE_CEILING_MS,
  SETTLE_MS,
  ack,
  deliverSlot as deliver,
  differing,
  lookSlot as look,
  mayWait,
  messageState,
  offer,
  pending,
  readSubjects,
  rewriteSlot as rewrite,
  settle,
  settlePolicy,
  socketScope,
  isAnswer,
  keyOf,
  lineOf,
  take,
  waiting,
};
