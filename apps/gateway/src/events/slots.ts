// Settle and supersede: the Inbox DO's pending slots (aspect "notify", migrations/notify/).
//
// A notification is a claim on attention, so it describes where things stand, never the steps
// taken to get there (program repository, projects/product/notebooks/notifications-2026-12-13.md).
// Each recipient's Inbox keeps one slot per subject, keyed like the thread it becomes. A delivery
// carries the subject's state in the terms of its reason, as facets ("assigned": "1", "comments":
// "4", a watch's "range": its end oid), each versioned by the repository's event seq. The slot
// keeps what the recipient last saw (`seen`) and the latest (`now`), facet by facet, so a stale or
// redelivered message changes nothing whatever order the queue brings it in.
//
// Every delivery pushes the slot's deadline out by its kind's settle time, never past the ceiling
// from the slot's first change. When the deadline passes, the Inbox's alarm fires the slot: if no
// facet differs from `seen` (a card dragged and dragged back, assigned and unassigned), nothing is
// sent and an unread thread from it is withdrawn; otherwise the slot becomes the unread thread,
// or folds into it silently while it's unread, ringing again only when the reason rises. Reading the thread, or acting on the subject (the actor's `look`), moves `seen`
// to `now`. Everything here is DO-local SQL: no subrequests.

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

export type SettleKind = "comment" | "file" | "board" | "watch";

export interface Settle {
  ms: Record<SettleKind, number>;
  /** The longest a slot waits after its first change, however often it keeps changing. */
  ceiling: number;
}

/** The thesis's starting values, to tune by measurement on the program's own traffic. */
export const SETTLE: Settle = {
  ms: { comment: 5_000, file: 30_000, board: 60_000, watch: 60_000 },
  ceiling: 300_000,
};

/** No wait (env NOTIFY_SETTLE=0): tests and local suites that read notifications right after acting. */
export const IMMEDIATE: Settle = {
  ms: { comment: 0, file: 0, board: 0, watch: 0 },
  ceiling: 0,
};

export const settleOf = (v: string | undefined): Settle =>
  v === "0" ? IMMEDIATE : SETTLE;

export function kindOf(reason: string): SettleKind {
  if (reason === "comment" || reason === "mention" || reason === "team_mention")
    return "comment";
  if (reason === "watch") return "watch";
  if (reason === "next") return "board";
  return "file";
}

/** One part of a net change (notify-push renders these; `text` is the agents' line). */
export type Change =
  | { kind: "assigned"; on: boolean }
  | { kind: "review_requested"; on: boolean }
  | { kind: "comments"; count: number }
  | { kind: "mentioned" }
  | { kind: "edited"; field: "title" | "body" | "labels" | "milestone" }
  | { kind: "state"; to: "open" | "closed" }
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
  | { kind: "board"; from: string; to: string }
  | { kind: "event"; reason: string };

export interface NetChange {
  /** Who made the changes since the recipient last saw the subject (≤ 5). */
  by: string[];
  items: Change[];
  /** The changes as one plain line, for agents. */
  text: string;
}

/** A slot that fired with a net change: what every channel delivers. */
export interface Settled {
  thread: number;
  key: string;
  repo: RepoRef;
  subject: NotifySpec["subject"];
  reason: string;
  change: NetChange;
  actor: { login: string; type: string } | undefined;
  at: number;
}

/** Which reason names a thread when several facets changed: what's asked of you first. */
const PRIORITY = [
  "review_requested",
  "assign",
  "mention",
  "team_mention",
  "comment",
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
    : `${repo.full_name}|${subject.type}|${subject.number ?? subject.url}`;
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
};

const load = (sql: SqlStorage, key: string): Row | undefined =>
  sql
    .exec<Row>(
      "SELECT key, login, repo, subject, reason, seen, now, actor, by, watch, retired_mention, admin, first_at, due, fired, at FROM slots WHERE key = ?",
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
  actor?: { login: string; type: string } | undefined;
  watch?: WatchMatch | undefined;
  retired_mention?: string | undefined;
  admin?: boolean | undefined;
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
    `INSERT INTO slots (key, login, repo, subject, reason, seen, now, actor, by, watch, retired_mention, admin, first_at, due, at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET login = excluded.login, repo = excluded.repo, subject = excluded.subject, reason = excluded.reason,
       seen = excluded.seen, now = excluded.now, actor = excluded.actor, by = excluded.by, watch = excluded.watch,
       retired_mention = excluded.retired_mention, admin = excluded.admin, first_at = excluded.first_at, due = excluded.due,
       at = MAX(slots.at, excluded.at), updated_at = excluded.updated_at`,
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
  // "}" sorts right after "|": the range is exactly the keys `<repo>|…`.
  sql.exec(
    "DELETE FROM slots WHERE key >= ? AND key < ?",
    `${repoFullName}|`,
    `${repoFullName}}`,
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
      before: seen.range?.[0] ?? acc.before,
      after: now.range?.[0] ?? acc.after,
    };
    match =
      was !== undefined ? widen({ ...was, before: base.before }, base) : base;
    if (range !== undefined) {
      range.paths = match.paths;
      range.total = match.total;
      // The watch's own globs (its copy here, GET /user/watches), for "Watching docs/".
      const globs = sql
        .exec<{ paths: string }>(
          "SELECT paths FROM watches WHERE repo_name = ? AND id = ?",
          repo.full_name,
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
    row.actor !== null
      ? (JSON.parse(row.actor) as { login: string; type: string })
      : undefined;
  const reason = reasonOf(seen, now);
  // Until it's read, a thread folds later changes in silently (thesis rule 5: an agent answers
  // every ring). It rings again only when what's asked of you rises: a review request or an
  // assignment after comments. The fold keeps the thread's time and reason, and the slot's
  // `fired` token, so no channel offers it again.
  if (open && rank(reason) >= rank(thread.reason)) {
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
  if (match !== undefined && !open)
    sql.exec(
      "UPDATE watches SET last_rang_at = ? WHERE repo_name = ? AND id = ?",
      row.at,
      repo.full_name,
      match.id,
    );
  sql.exec(
    `UPDATE slots SET ${settled}, fired = ?, change = ? WHERE key = ?`,
    t,
    tokenOf(now),
    JSON.stringify(change),
    key,
  );
  touched(sql, t);
  return {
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
  for (const k of differing(seen, now)) {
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
      return { kind: "state", to: to === "closed" ? "closed" : "open" };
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
      return { kind: "board", from, to };
    default:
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
      return c.to === "closed" ? "closed" : "reopened";
    case "head":
      return `head ${short(c.from)}..${short(c.to)}`;
    case "range":
      return `${c.total === 1 ? "1 path" : `${c.total} paths`} changed ${short(c.from)}..${short(c.to)}`;
    case "board":
      return "moved";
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
