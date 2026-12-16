// Settle and supersede: the Inbox DO's pending slots (aspect "notify", migrations/notify/).
//
// A notification is a claim on attention, so it describes where things stand, never the steps
// taken to get there (program repository, projects/product/notebooks/notifications-2026-12-13.md).
// Each recipient's Inbox keeps one slot per subject, keyed like the thread it becomes. A delivery
// carries the subject's state in the terms of its reason, as facets ("assigned": "1", "comments":
// "4", a watch's files by blob, `path:<path>`), each versioned by the repository's event seq. The slot
// keeps what the recipient last saw (`seen`) and the latest (`now`), facet by facet, so a stale or
// redelivered message changes nothing whatever order the queue brings it in.
//
// Every delivery pushes the slot's deadline out by its kind's settle time, never past the ceiling
// from the slot's first change. When the deadline passes, the Inbox's alarm fires the slot: if no
// facet differs from `seen` (a card dragged and dragged back, assigned and unassigned), nothing is
// sent and an unread thread from it is withdrawn; otherwise the slot becomes the unread thread,
// or folds into it silently while it's unread, ringing again only when the reason rises. Reading the thread, or acting on the subject (the actor's `look`), moves `seen`
// to `now`. Everything here is DO-local SQL: no subrequests.

import type { SqlStorage } from "@cloudflare/workers-types";
import { threadKey } from "../push/presence";
import type { NotifySpec, RepoRef, WatchMatch } from "./emit";
import { NAMED_PATHS, watchTitle, watchUrl } from "../watches/store";

/** A subject's state in reason terms: facet name → value. */
export type Facets = Record<string, string>;

/** The state a delivery carries: its event's version (the repository's seq), the facets after it, and before it. */
export interface SlotState {
  v: number;
  now: Facets;
  /** Each facet's value just before the event ("" where the emitter can't know it). */
  was: Facets;
}

/** facet → [value, version, tag]. In `now` the tag is the reason that set it; in `seen`, "w" (the state before the first change told) or anything else (read). */
type Held = Record<string, [string, number, string]>;

export type SettleKind = "comment" | "file" | "board" | "watch" | "goal";

export interface Settle {
  ms: Record<SettleKind, number>;
  /** The longest a slot waits after its first change, however often it keeps changing. */
  ceiling: number;
}

/** The thesis's starting values, to tune by measurement on the program's own traffic. */
export const SETTLE: Settle = {
  // A goal: corrected twice in a few seconds is one line.
  ms: {
    comment: 5_000,
    file: 30_000,
    board: 60_000,
    watch: 60_000,
    goal: 5_000,
  },
  ceiling: 300_000,
};

/** No wait (env NOTIFY_SETTLE=0): tests and local suites that read notifications right after acting. */
export const IMMEDIATE: Settle = {
  ms: { comment: 0, file: 0, board: 0, watch: 0, goal: 0 },
  ceiling: 0,
};

/**
 * The settle values for env NOTIFY_SETTLE: "0" fires at once (IMMEDIATE); a factor between 0 and 1
 * scales every wait and the ceiling (tests/api/settle.ts serves with 0.1: the board's minute is 6 s);
 * anything else, or unset, is SETTLE.
 */
export function settleOf(v: string | undefined): Settle {
  if (v === "0") return IMMEDIATE;
  const f = v === undefined ? NaN : Number(v);
  if (!(f > 0 && f < 1)) return SETTLE;
  const ms = { ...SETTLE.ms };
  for (const k of Object.keys(ms) as SettleKind[])
    ms[k] = Math.round(SETTLE.ms[k] * f);
  return { ms, ceiling: Math.round(SETTLE.ceiling * f) };
}

export function kindOf(reason: string): SettleKind {
  if (
    reason === "comment" ||
    reason === "mention" ||
    reason === "team_mention" ||
    reason === "hook"
  )
    return "comment";
  if (reason === "watch") return "watch";
  if (reason === "goal") return "goal";
  // A message settles like a comment: a burst of them is one delivery.
  if (reason === "message") return "comment";
  if (reason === "next") return "board";
  return "file";
}

/** One part of a net change (notify-push renders these; `text` is the agents' line). */
export type Change =
  | { kind: "assigned"; on: boolean }
  | { kind: "review_requested"; on: boolean }
  | { kind: "comments"; count: number }
  | { kind: "mentioned" }
  /** A session's goal now (`owner/name#12`, `owner/name:path`), or "" cleared. */
  | { kind: "goal"; to: string }
  /** A message (events/messages.ts): its whole text. */
  | { kind: "message"; text: string }
  | { kind: "edited"; field: "title" | "body" | "labels" | "milestone" }
  | { kind: "state"; to: "open" | "closed" | "decided" }
  /** A decision asked of you (`for:`), or no longer. */
  | { kind: "asked"; on: boolean }
  /** Feedback added to a decision you asked. */
  | { kind: "feedback" }
  | {
      kind: "head";
      from: string;
      to: string;
      /** How many commits since `from`, where the emitter knows. */
      commits?: number | undefined;
    }
  | {
      kind: "range";
      from: string;
      to: string;
      paths: string[];
      total: number;
      /** The watch's own globs, when its copy is here. */
      globs?: string[] | undefined;
    }
  /** The card is (or no longer is) the top of your column: you're next. */
  | { kind: "next"; on: boolean }
  /** A push hook's notice: what register.ts's hook `hook` said (facet `said:<hook>`). */
  | { kind: "said"; hook: string; text: string }
  | { kind: "event"; reason: string };

export interface NetChange {
  /** Who made the changes since the recipient last saw the subject (≤ 5). */
  by: string[];
  items: Change[];
  /** The changes as one plain line, for agents. */
  text: string;
}

/** A slot that fired with a net change: what every channel delivers. */
/** Who caused a change: an account, and for an agent, the login of who made it (its owner). */
export type ActorRef = {
  login: string;
  type: string;
  owner?: string | undefined;
};

export interface Settled {
  /** The recipient (absent from a push queued before it was carried). */
  login?: string | undefined;
  thread: number;
  key: string;
  repo: RepoRef;
  subject: NotifySpec["subject"];
  reason: string;
  change: NetChange;
  actor: ActorRef | undefined;
  at: number;
}

/**
 * Which reason names a thread when several facets changed, and whether an unread thread rings
 * again: what's asked of you (a decision delegated to you or asked `for:` you, a review, an
 * assignment) above what's said to you, so an ask never folds silently under a comment.
 */
const PRIORITY = [
  "goal",
  "message",
  "delegated",
  "decision",
  "review_requested",
  "assign",
  "goal_closed",
  "next",
  "mention",
  "team_mention",
  "comment",
  "hook",
  "watch",
  "state_change",
  "author",
];
const rank = (r: string) => {
  const i = PRIORITY.indexOf(r);
  return i < 0 ? PRIORITY.length : i;
};

/** The slot (and thread) a delivery belongs to. */
export function slotKey(
  repo: RepoRef,
  subject: NotifySpec["subject"],
  watch: WatchMatch | undefined,
): string {
  return watch !== undefined
    ? `${repo.full_name}|Watch|${watch.id}`
    : threadKey(
        repo.full_name,
        subject.type,
        subject.number ?? subject.path ?? subject.id ?? subject.url,
      );
}

type Row = {
  key: string;
  login: string;
  repo: string;
  subject: string;
  reason: string;
  seen: string;
  now: string;
  actor: string | null;
  by: string;
  watch: string | null;
  retired_mention: string | null;
  admin: number;
  first_at: number | null;
  due: number | null;
  fired: string | null;
  at: number;
  reach: Reach | null;
  /** Something still waits in it: settling, or fired, not yet delivered and its thread unread. */
  pending: number;
};

/** How a mentioned agent hears a slot's pending change (migrations/notify/0006-reach.sql). */
export type Reach = "now" | "send";

/**
 * The reach of a slot's pending change once a line with `next` folds in: `now` wins, then no
 * choice; `send` only when every line pending since the slot was last clear asked for it.
 */
export function foldReach(
  pending: Reach | null | undefined,
  next: Reach | undefined,
): Reach | null {
  if (pending === undefined) return next ?? null;
  if (pending === "now" || next === "now") return "now";
  if (pending === null || next === undefined) return null;
  return "send";
}

const load = (sql: SqlStorage, key: string): Row | undefined =>
  sql
    .exec<Row>(
      `SELECT s.key, s.login, s.repo, s.subject, s.reason, s.seen, s.now, s.actor, s.by, s.watch, s.retired_mention, s.admin, s.first_at, s.due, s.fired, s.at, s.reach,
         (s.first_at IS NOT NULL OR (s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)
           AND EXISTS (SELECT 1 FROM threads th WHERE th.key = s.key AND th.unread = 1 AND th.done = 0))) AS pending
       FROM slots s WHERE s.key = ?`,
      key,
    )
    .toArray()[0];

const held = (text: string) => JSON.parse(text) as Held;

/** What a delivery says of the subject's state; one from before slots carries none, and changes by its event alone. */
export function stateOf(d: {
  event: string;
  at: number;
  watch?: WatchMatch | undefined;
  state?: SlotState | undefined;
}): SlotState {
  if (d.state !== undefined) return d.state;
  if (d.watch !== undefined)
    return {
      v: d.at,
      now: { range: d.watch.after },
      was: { range: d.watch.before },
    };
  return { v: d.at, now: { event: d.event }, was: { event: "" } };
}

/** The facets that differ between what was seen and what is now. */
const differing = (seen: Held, now: Held) =>
  Object.keys(now)
    .sort()
    .filter((k) => seen[k]?.[0] !== now[k]?.[0]);

/** A comparable token of the slot's state now (delivered/fired markers). */
export const tokenOf = (now: Held): string =>
  JSON.stringify(
    Object.keys(now)
      .sort()
      .map((k) => [k, now[k]?.[0] ?? ""]),
  );

export interface SlotDelivery {
  login: string;
  repo: RepoRef;
  subject: NotifySpec["subject"];
  reason: string;
  event: string;
  at: number;
  actor?: ActorRef | undefined;
  watch?: WatchMatch | undefined;
  retired_mention?: string | undefined;
  admin?: boolean | undefined;
  /** A mention's reach, as its commenter chose: `send` never wakes, and waits for a pause. */
  reach?: Reach | undefined;
  state?: SlotState | undefined;
}

/**
 * Fold a delivery into its slot. Returns the slot's deadline when one is pending (the alarm must
 * fire by then), undefined when nothing is.
 */
export function deliverSlot(
  sql: SqlStorage,
  d: SlotDelivery,
  t: number,
  s: Settle,
): number | undefined {
  const key = slotKey(d.repo, d.subject, d.watch);
  const st = stateOf(d);
  const row = load(sql, key);
  const seen: Held = row !== undefined ? held(row.seen) : {};
  const now: Held = row !== undefined ? held(row.now) : {};
  let moved = false;
  let earlier = false;
  for (const [k, value] of Object.entries(st.now)) {
    const s0 = seen[k];
    // Read (or acted on) at this version or later: old news.
    if (s0 !== undefined && s0[2] !== "w" && s0[1] >= st.v) continue;
    // What the recipient saw is the state before the earliest change it's told of.
    if (s0 === undefined || (s0[2] === "w" && st.v - 1 < s0[1])) {
      seen[k] = [st.was[k] ?? "", st.v - 1, "w"];
      earlier = earlier || s0 !== undefined;
    }
    const n0 = now[k];
    if (n0 === undefined || n0[1] < st.v) {
      now[k] = [value, st.v, d.reason];
      moved = true;
    }
  }
  if (!moved) {
    // A stale event still says what the subject was before the changes already pending.
    if (earlier && row !== undefined)
      sql.exec(
        "UPDATE slots SET seen = ? WHERE key = ?",
        JSON.stringify(seen),
        key,
      );
    return row?.due ?? undefined;
  }
  const firstAt = row?.first_at ?? t;
  const due = Math.min(
    firstAt + s.ceiling,
    Math.max(row?.due ?? 0, t + s.ms[kindOf(d.reason)]),
  );
  const by: string[] =
    row !== undefined ? (JSON.parse(row.by) as string[]) : [];
  if (d.actor !== undefined && !by.includes(d.actor.login) && by.length < 5)
    by.push(d.actor.login);
  let watch: WatchMatch | null = null;
  if (d.watch !== undefined) {
    const old =
      row?.watch !== null && row?.watch !== undefined
        ? (JSON.parse(row.watch) as WatchMatch)
        : undefined;
    watch = old !== undefined ? widen(old, d.watch) : d.watch;
  }
  sql.exec(
    `INSERT INTO slots (key, login, repo, subject, reason, seen, now, actor, by, watch, retired_mention, admin, first_at, due, at, updated_at, reach)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET login = excluded.login, repo = excluded.repo, subject = excluded.subject, reason = excluded.reason,
       seen = excluded.seen, now = excluded.now, actor = excluded.actor, by = excluded.by, watch = excluded.watch,
       retired_mention = excluded.retired_mention, admin = excluded.admin, first_at = excluded.first_at, due = excluded.due,
       at = MAX(slots.at, excluded.at), updated_at = excluded.updated_at, reach = excluded.reach`,
    key,
    d.login,
    JSON.stringify(d.repo),
    JSON.stringify(d.subject),
    d.reason,
    JSON.stringify(seen),
    JSON.stringify(now),
    d.actor !== undefined ? JSON.stringify(d.actor) : null,
    JSON.stringify(by),
    watch !== null ? JSON.stringify(watch) : null,
    d.retired_mention ?? null,
    d.admin === true ? 1 : 0,
    firstAt,
    due,
    d.at,
    t,
    foldReach(row?.pending === 1 ? row.reach : undefined, d.reach),
  );
  return due;
}

/** Two matches of one watch as one: the first's start, the latest's end, the paths together. */
function widen(old: WatchMatch, w: WatchMatch): WatchMatch {
  const named = [...new Set([...old.paths, ...w.paths])].sort();
  const whole = old.paths.length === old.total && w.paths.length === w.total;
  return {
    ...w,
    before: old.before,
    paths: named.slice(0, NAMED_PATHS),
    total: whole ? named.length : Math.max(old.total, w.total, named.length),
  };
}

/**
 * The actor's own change is a look: it saw the subject as it made it. Moves `seen` to the state
 * at the look's version; closes the slot (and reads its thread) when nothing newer is pending.
 * No slot, nothing to do: a later change by someone else starts one from the state before it,
 * which is this. Returns the deadline still pending, if any.
 */
export function lookSlot(
  sql: SqlStorage,
  key: string,
  st: SlotState,
  t: number,
): number | undefined {
  const row = load(sql, key);
  if (row === undefined) return undefined;
  const seen = held(row.seen);
  const now = held(row.now);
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
  sql.exec(
    `UPDATE slots SET seen = ?, now = ?, updated_at = ?${open ? "" : ", due = NULL, first_at = NULL, by = '[]', watch = NULL"} WHERE key = ?`,
    JSON.stringify(seen),
    JSON.stringify(now),
    t,
    key,
  );
  if (open) return row.due ?? undefined;
  if (
    sql.exec(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE key = ? AND unread = 1",
      t,
      key,
    ).rowsWritten > 0
  )
    touched(sql, t);
  return undefined;
}

/** Reading a thread (or its subject): `seen` moves to `now`, and nothing is pending. */
export function readSlots(
  sql: SqlStorage,
  where: string,
  ...args: (string | number)[]
): void {
  sql.exec(
    `UPDATE slots SET seen = now, due = NULL, first_at = NULL, by = '[]', watch = NULL WHERE key IN (SELECT key FROM threads WHERE ${where})`,
    ...args,
  );
}

/** Looking at the subjects themselves (keys lowercased, as presence keeps them): read, nothing pending. */
export function readSlotKeys(sql: SqlStorage, keys: string[]): void {
  for (const k of keys)
    sql.exec(
      "UPDATE slots SET seen = now, due = NULL, first_at = NULL, by = '[]', watch = NULL WHERE lower(key) = ?",
      k,
    );
}

/** A slot due to fire, with what readability needs. */
export interface DueSlot {
  key: string;
  login: string;
  repo: RepoRef;
  admin: boolean;
}

/** The slots due by `t`, earliest first, at most `limit`. */
export function dueSlots(sql: SqlStorage, t: number, limit: number): DueSlot[] {
  return sql
    .exec<{ key: string; login: string; repo: string; admin: number }>(
      "SELECT key, login, repo, admin FROM slots WHERE due IS NOT NULL AND due <= ? ORDER BY due LIMIT ?",
      t,
      limit,
    )
    .toArray()
    .map((r) => ({
      key: r.key,
      login: r.login,
      repo: JSON.parse(r.repo) as RepoRef,
      admin: r.admin === 1,
    }));
}

/** The earliest pending deadline (undefined: none). */
export function nextDue(sql: SqlStorage): number | undefined {
  return (
    sql.exec<{ t: number | null }>("SELECT MIN(due) AS t FROM slots").one().t ??
    undefined
  );
}

/** The recipient can no longer read the subject: the slot goes, and nothing is sent. */
export function dropSlot(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM slots WHERE key = ?", key);
}

/** Every slot in one repository (muting it): a range of the primary key, DO-local. */
export function dropSlotsOfRepo(sql: SqlStorage, repoFullName: string): void {
  // The keys `<repo>|…` under any casing of the name (names are case-insensitive; a mute may
  // have been set under another than the one the keys carry). One account's slots: a short scan.
  const prefix = `${repoFullName.toLowerCase()}|`;
  sql.exec(
    "DELETE FROM slots WHERE lower(substr(key, 1, ?)) = ?",
    prefix.length,
    prefix,
  );
}

/**
 * Fire one settled slot: compare, then drop or deliver. Returns what to send when there is a net
 * change. Call inside a transaction.
 */
export function fireSlot(
  sql: SqlStorage,
  key: string,
  t: number,
): Settled | undefined {
  const row = load(sql, key);
  if (row === undefined || row.due === null) return undefined;
  const seen = held(row.seen);
  const now = held(row.now);
  const acc =
    row.watch !== null ? (JSON.parse(row.watch) as WatchMatch) : undefined;
  const change = netChange(seen, now, acc, JSON.parse(row.by) as string[]);
  const thread = sql
    .exec<{
      id: number;
      unread: number;
      done: number;
      watch: string | null;
      reason: string;
    }>("SELECT id, unread, done, watch, reason FROM threads WHERE key = ?", key)
    .toArray()[0];
  const open = thread !== undefined && thread.unread === 1 && thread.done === 0;
  // `by` stays: it names who changed the subject since the recipient last read it.
  const settled = "due = NULL, first_at = NULL, watch = NULL, updated_at = ?";
  if (change.items.length === 0) {
    // Net nothing: an unread thread from an earlier fire says what's no longer so.
    sql.exec(
      `UPDATE slots SET ${settled}, by = '[]', fired = NULL, change = NULL WHERE key = ?`,
      t,
      key,
    );
    if (open) {
      sql.exec("UPDATE threads SET unread = 0 WHERE key = ?", key);
      touched(sql, t);
    }
    return undefined;
  }
  const repo = JSON.parse(row.repo) as RepoRef;
  let subject = JSON.parse(row.subject) as NotifySpec["subject"];
  let match: WatchMatch | undefined;
  if (acc !== undefined) {
    const range = change.items.find(
      (c): c is Extract<Change, { kind: "range" }> => c.kind === "range",
    );
    const was =
      open && thread.watch !== null
        ? (JSON.parse(thread.watch) as WatchMatch)
        : undefined;
    const base: WatchMatch = {
      ...acc,
      // Where the recipient last saw it: the range facet's start, else an unread thread's own start.
      before: seen.range?.[0] ?? was?.before ?? acc.before,
      after: now.range?.[0] ?? acc.after,
    };
    match =
      was !== undefined ? widen({ ...was, before: base.before }, base) : base;
    // Only the files still not as they were, when the facets say them (watches/store.ts watchFacets).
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
    if (range !== undefined) {
      range.from = match.before;
      range.to = match.after;
      range.paths = match.paths;
      range.total = match.total;
      // The watch's own globs (its copy here, GET /user/watches), for "Watching docs/".
      const globs = sql
        .exec<{ paths: string }>(
          "SELECT paths FROM watches WHERE repo_name = ? AND id = ?",
          repo.full_name.toLowerCase(),
          match.id,
        )
        .toArray()[0]?.paths;
      if (globs !== undefined) range.globs = JSON.parse(globs) as string[];
    }
    subject = {
      ...subject,
      title: watchTitle(match.paths, match.total, match.ref),
      url: watchUrl(repo.full_name, match.before, match.after),
    };
  }
  const actor =
    row.actor !== null ? (JSON.parse(row.actor) as ActorRef) : undefined;
  const reason = reasonOf(seen, now);
  // Until it's read, a thread folds later changes in silently (thesis rule 5: an agent answers
  // every ring). It rings again only when what's asked of you rises: a review request or an
  // assignment after comments. The fold keeps the thread's time and reason, and the slot's
  // `fired` token, so no channel offers it again.
  // A goal never folds: it's the session's instruction now, and each settled change replaces it.
  if (open && reason !== "goal" && rank(reason) >= rank(thread.reason)) {
    sql.exec(
      "UPDATE threads SET subject = ?, actor = ?, retired_mention = ?, watch = ? WHERE key = ?",
      JSON.stringify(subject),
      row.actor,
      row.retired_mention,
      match !== undefined ? JSON.stringify(match) : null,
      key,
    );
    sql.exec(
      `UPDATE slots SET ${settled}, change = ? WHERE key = ?`,
      t,
      JSON.stringify(change),
      key,
    );
    touched(sql, t);
    return undefined;
  }
  const id = sql
    .exec<{ id: number }>(
      `INSERT INTO threads (key, repo_name, repo, subject, reason, unread, done, updated_at, last_event, actor, retired_mention, watch) VALUES (?, ?, ?, ?, ?, 1, 0, ?, NULL, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET subject = excluded.subject, reason = excluded.reason, unread = 1, done = 0, actor = excluded.actor,
         retired_mention = excluded.retired_mention, watch = excluded.watch, updated_at = MAX(threads.updated_at, excluded.updated_at)
       RETURNING id`,
      key,
      repo.full_name,
      JSON.stringify(repo),
      JSON.stringify(subject),
      reason,
      row.at,
      row.actor,
      row.retired_mention,
      match !== undefined ? JSON.stringify(match) : null,
    )
    .one().id;
  // The ring's repository is canonical: the watch's copy takes its name, however the PUT spelled it.
  if (match !== undefined && !open)
    sql.exec(
      "UPDATE watches SET last_rang_at = ?, repo = ? WHERE repo_name = ? AND id = ?",
      row.at,
      row.repo,
      repo.full_name.toLowerCase(),
      match.id,
    );
  sql.exec(
    `UPDATE slots SET ${settled}, rings = rings + 1, fired = (rings + 1) || ':' || ?, change = ? WHERE key = ?`,
    t,
    tokenOf(now),
    JSON.stringify(change),
    key,
  );
  touched(sql, t);
  return {
    login: row.login,
    thread: id,
    key,
    repo,
    subject,
    reason,
    change,
    actor,
    at: row.at,
  };
}

/** The thread's reason: the most pressing reason among the facets that changed. */
function reasonOf(seen: Held, now: Held): string {
  let best: string | undefined;
  for (const k of differing(seen, now)) {
    const r = now[k]?.[2];
    if (r !== undefined && (best === undefined || rank(r) < rank(best)))
      best = r;
  }
  return best ?? "subscribed";
}

/** The net change between what was seen and what is now, facet by facet. */
export function netChange(
  seen: Held,
  now: Held,
  watch: WatchMatch | undefined,
  by: string[],
): NetChange {
  const items: Change[] = [];
  const keys = differing(seen, now);
  // A watch's files: the paths still not as they were, as one range change (`range` or `rest`
  // differing: every path the watch matched, as the range says them).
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
  for (const k of keys) {
    if (k.startsWith("path:") || k === "rest") continue;
    const from = seen[k]?.[0] ?? "";
    const to = now[k]?.[0] ?? "";
    const c = changeOf(k, from, to, now[k]?.[2] ?? "", watch);
    if (c !== undefined) items.push(c);
  }
  const words = items.map(say);
  return {
    by,
    items,
    text:
      words.length === 0
        ? ""
        : `${words.join(", ")}${by.length > 0 ? ` by ${by.join(", ")}` : ""}`,
  };
}

function changeOf(
  k: string,
  from: string,
  to: string,
  reason: string,
  watch: WatchMatch | undefined,
): Change | undefined {
  switch (k) {
    case "assigned":
      return { kind: "assigned", on: to === "1" };
    case "review":
      return { kind: "review_requested", on: to === "1" };
    case "comments": {
      // Only comments added are news; one deleted isn't a change worth a claim on attention.
      const count = Number(to) - (from === "" ? 0 : Number(from));
      return count > 0 ? { kind: "comments", count } : undefined;
    }
    case "mention":
      return { kind: "mentioned" };
    case "title":
    case "body":
    case "labels":
    case "milestone":
      return { kind: "edited", field: k };
    case "state":
      return {
        kind: "state",
        to: to === "closed" || to === "decided" ? to : "open",
      };
    case "asked":
      return { kind: "asked", on: to === "1" };
    case "feedback":
      return { kind: "feedback" };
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
    default:
      if (k.startsWith("said:"))
        return { kind: "said", hook: k.slice("said:".length), text: to };
      return { kind: "event", reason };
  }
}

const short = (oid: string) => oid.slice(0, 7);

function say(c: Change): string {
  switch (c.kind) {
    case "assigned":
      return c.on ? "assigned to you" : "unassigned from you";
    case "review_requested":
      return c.on ? "review requested" : "review request removed";
    case "comments":
      return c.count === 1 ? "1 comment" : `${c.count} comments`;
    case "mentioned":
      return "mentioned you";
    case "edited":
      return `${c.field} edited`;
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "asked":
      return c.on ? "decision asked of you" : "no longer asked of you";
    case "feedback":
      return "feedback";
    case "head":
      return `head ${short(c.from)}..${short(c.to)}`;
    case "range":
      return `${c.total === 1 ? "1 path" : `${c.total} paths`} changed ${short(c.from)}..${short(c.to)}`;
    case "next":
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "goal cleared" : `goal: ${c.to}`;
    case "message":
      return "message";
    case "said":
      return `register.ts's hook ${c.hook}: ${c.text}`;
    case "event":
      return c.reason.replace(/_/g, " ");
  }
}

/** When the inbox last changed (Last-Modified for the notifications API): monotonic. */
function touched(sql: SqlStorage, t: number): void {
  sql.exec(
    "INSERT INTO changed (k, at) VALUES (1, ?) ON CONFLICT (k) DO UPDATE SET at = MAX(changed.at, excluded.at)",
    t,
  );
}

/** Reading the subject itself (MCP issue, pull_request): `seen` moves to `now`, nothing pending. */
export function readSlot(sql: SqlStorage, key: string): void {
  sql.exec(
    "UPDATE slots SET seen = now, due = NULL, first_at = NULL, by = '[]', watch = NULL WHERE key = ? COLLATE NOCASE",
    key,
  );
}

// ---- The agents' channel: one labeled delivery of what settled, leased until acknowledged ----
// (agreed with notify-plugin, 2026-12-13; plugins/githost/test/stub.ts is its reference.)
//
// A slot is ready when it fired with a net change at a token (`fired`) it wasn't acknowledged at
// (`delivered`), its thread is still unread, and no live lease holds it. A take folds the ready
// slots, oldest first, into one delivery of at most DELIVERY_LINES lines and leases them for
// LEASE_MS; one that lapses unacknowledged comes back, with whatever folded in since. The id is
// a hash of the sorted (thread, token) pairs, so the same content re-offered has the same id.

export const DELIVERY_LINES = 20;
export const LEASE_MS = 120_000;
/** The longest a take waits for something to settle, in seconds. */
export const WAIT_MAX_S = 50;

/** One subject in a delivery: a pointer, not the content. */
export interface Line {
  thread: string;
  reason: string;
  subject: {
    type: string;
    repo: string;
    number?: number | undefined;
    /** An issue file's path (subject type File). */
    path?: string | undefined;
    title: string;
    url: string;
  };
  /** The net change since the recipient last read the subject. */
  change: string;
  /** What to read, where it's a real range: a watch's before..after and its paths. */
  range?: { seen: string; now: string; paths: string[] } | undefined;
  /** A message's sender (reason `message`): a person, or an agent and who made it. */
  from?:
    | { login: string; kind: "user" | "agent"; owner?: string | undefined }
    | undefined;
  /** A message's whole text (reason `message`). */
  text?: string | undefined;
  /**
   * How the commenter asked the agent to hear it (a mention's reach): `now`, or `send`, for its
   * next pause, never interrupting a step or starting a turn. Absent: no choice was made.
   */
  reach?: Reach | undefined;
}

export interface AgentDelivery {
  id: string;
  lease_s: number;
  lines: Line[];
  /** Ready subjects past this delivery's lines: they come in the next one. */
  more: number;
}

const READY = `FROM slots s JOIN threads th ON th.key = s.key
  WHERE s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)
    AND (s.lease_until IS NULL OR s.lease_until <= ?) AND th.unread = 1 AND th.done = 0`;

const LINE_TYPES: Record<string, string> = {
  Issue: "issue",
  // An issue file is an issue to its reader: the line names its path instead of a number.
  File: "issue",
  PullRequest: "pull_request",
  Session: "session",
  Message: "message",
  Commit: "watch",
};

/**
 * The repositories a caller may see of its own inbox (lowercased `owner/name`), or undefined for
 * all of it: a fine-grained token narrowed to some repositories sees only theirs (auth/can.ts
 * tokenHandles' caller, events/notifications.ts scopeOf).
 */
export type Scope = string[] | undefined;

/** `col` (a repository's `owner/name`) within `scope`: a WHERE clause ("1" for no scope) and its args. */
export function inScope(col: string, scope: Scope): [string, string[]] {
  return scope === undefined
    ? ["1", []]
    : [
        `lower(${col}) IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(scope)],
      ];
}

/**
 * A subject with no repository (a session's goal, subject type Session; a message, Message): its slot and thread
 * carry this, repo_name ''. It needs no readability check (no tenant), is out of GitHub's list
 * as an account notice is, and only the recipient's own channel offers it.
 */
export const NO_REPO: RepoRef = { id: 0, full_name: "", visibility: "private" };

/** The agents' channel within `scope`: a narrowed token's repositories, and what has none (a goal). */
function channelScope(scope: Scope): [string, string[]] {
  const [w, wa] = inScope("th.repo_name", scope);
  return scope === undefined ? [w, wa] : [`(${w} OR th.repo_name = '')`, wa];
}

/** The ready slots as lines (at most DELIVERY_LINES), and how many more are ready, within `scope`. */
export function readyLines(
  sql: SqlStorage,
  t: number,
  scope?: Scope,
): { lines: (Line & { key: string; token: string })[]; more: number } {
  const [w, wa] = channelScope(scope);
  const rows = sql
    .exec<{
      key: string;
      fired: string;
      change: string | null;
      id: number;
      reason: string;
      subject: string;
      repo: string;
      watch: string | null;
      actor: string | null;
      reach: Reach | null;
    }>(
      `SELECT s.key, s.fired, s.change, th.id, th.reason, th.subject, th.repo, th.watch, th.actor, s.reach ${READY} AND ${w}
       ORDER BY th.updated_at, th.id LIMIT ?`,
      t,
      ...wa,
      DELIVERY_LINES,
    )
    .toArray();
  const all = sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n ${READY} AND ${w}`, t, ...wa)
    .one().n;
  const lines = rows.map((r) => {
    const subject = JSON.parse(r.subject) as NotifySpec["subject"];
    const repo = JSON.parse(r.repo) as RepoRef;
    const change =
      r.change !== null ? (JSON.parse(r.change) as NetChange) : undefined;
    const w =
      r.watch !== null ? (JSON.parse(r.watch) as WatchMatch) : undefined;
    const message = change?.items.find(
      (c): c is Extract<Change, { kind: "message" }> => c.kind === "message",
    );
    const actor =
      r.actor !== null ? (JSON.parse(r.actor) as ActorRef) : undefined;
    return {
      key: r.key,
      token: r.fired,
      thread: String(r.id),
      reason: r.reason,
      subject: {
        type: LINE_TYPES[subject.type] ?? subject.type.toLowerCase(),
        repo: repo.full_name,
        ...(subject.number !== undefined ? { number: subject.number } : {}),
        ...(subject.path !== undefined ? { path: subject.path } : {}),
        title: subject.title,
        // The page to open (the route makes it absolute).
        url:
          subject.number === undefined
            ? subject.url
            : subject.type === "PullRequest"
              ? `/${repo.full_name}/pull/${subject.number}`
              : // An issue file with a number is an issue to its reader: the same page, the same link.
                subject.type === "Issue" || subject.type === "File"
                ? `/${repo.full_name}/issues/${subject.number}`
                : subject.url,
      },
      change:
        change !== undefined && change.text !== ""
          ? change.text
          : r.reason.replace(/_/g, " "),
      ...(w !== undefined
        ? { range: { seen: w.before, now: w.after, paths: w.paths } }
        : {}),
      ...(r.reach !== null ? { reach: r.reach } : {}),
      ...(message !== undefined && actor !== undefined
        ? {
            from: {
              login: actor.login,
              kind:
                actor.type === "Bot" ? ("agent" as const) : ("user" as const),
              ...(actor.owner !== undefined ? { owner: actor.owner } : {}),
            },
            text: message.text,
          }
        : {}),
    };
  });
  return { lines, more: all - lines.length };
}

/** Lease the lines to the delivery `id` until `until`. */
export function leaseLines(
  sql: SqlStorage,
  id: string,
  lines: { key: string; token: string }[],
  until: number,
): void {
  for (const l of lines)
    sql.exec(
      "UPDATE slots SET lease = ?, lease_until = ? WHERE key = ?",
      `${id}\t${l.token}`,
      until,
      l.key,
    );
}

/** The delivery `id` reached the agent: each of its slots still at the token it carried is delivered. */
export function ackDelivery(sql: SqlStorage, id: string, scope?: Scope): void {
  const [w, wa] = channelScope(scope);
  const rows = sql
    .exec<{
      key: string;
      lease: string;
      fired: string | null;
      repo_name: string;
    }>(
      `SELECT s.key, s.lease, s.fired, th.repo_name FROM slots s JOIN threads th ON th.key = s.key
       WHERE substr(s.lease, 1, ?) = ? AND ${w}`,
      id.length + 1,
      `${id}\t`,
      ...wa,
    )
    .toArray();
  for (const r of rows) {
    const token = r.lease.slice(id.length + 1);
    sql.exec(
      "UPDATE slots SET delivered = CASE WHEN fired = ? THEN ? ELSE delivered END, lease = NULL, lease_until = NULL WHERE key = ?",
      token,
      token,
      r.key,
    );
    // A goal or message heard is read (events/goal.ts, events/messages.ts): the next change
    // counts from it, so a goal set and then cleared is two lines, not none. Only when nothing
    // newer waits in the slot.
    if (r.repo_name === "" && r.fired === token) {
      sql.exec(
        "UPDATE slots SET seen = now, by = '[]' WHERE key = ? AND due IS NULL",
        r.key,
      );
      sql.exec("UPDATE threads SET unread = 0 WHERE key = ?", r.key);
    }
  }
}

/** When the earliest live lease on a not-yet-delivered slot runs out (undefined: none). */
export function nextLeaseEnd(sql: SqlStorage, t: number): number | undefined {
  return (
    sql
      .exec<{ u: number | null }>(
        "SELECT MIN(lease_until) AS u FROM slots WHERE lease_until > ? AND fired IS NOT NULL AND (delivered IS NULL OR delivered != fired)",
        t,
      )
      .one().u ?? undefined
  );
}
