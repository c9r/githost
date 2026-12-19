// The slots aspect's tables (slots, slots_state). Only this module writes them; mutes and wake call
// these functions. Every statement is synchronous, so a caller composes them in one transaction.
import { READY_FOR_YOU } from "@githost/github-shapes/notifications";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/slots/0001-slots.sql";
import migration0002 from "../../../migrations/slots/0002-leased.sql";
import migration0003 from "../../../migrations/slots/0003-reach.sql";
import migration0004 from "../../../migrations/slots/0004-maker-out.sql";
import migration0005 from "../../../migrations/slots/0005-held.sql";
import migration0006 from "../../../migrations/slots/0006-askers-gone.sql";
import unacked0001 from "../../../migrations/slots-unacked/0001-slots-unacked.sql";
import type { Migration } from "@githost/lib/migrate";
import { scopeTerm } from "../inbox-scope.ts";
import type * as Inbox from "../inbox.ts";
import { isInt, isObject, isStr } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";
import type { MarkSpec } from "../inbox-marks.ts";

const slotsMigrations: readonly Migration[] = [
  { aspect: "slots", version: 1, name: "slots", sql: migration0001 },
  { aspect: "slots", version: 2, name: "leased", sql: migration0002 },
  { aspect: "slots", version: 3, name: "reach", sql: migration0003 },
  { aspect: "slots", version: 4, name: "maker-out", sql: migration0004 },
  { aspect: "slots", version: 5, name: "held", sql: migration0005 },
  { aspect: "slots", version: 6, name: "askers-gone", sql: migration0006 },
  {
    aspect: "slots-unacked",
    version: 1,
    name: "slots-unacked",
    sql: unacked0001,
  },
];

/**
 * What fired and isn't acknowledged, read through its partial index (slots-unacked/0001) and driven
 * from it (CROSS JOIN fixes the order; `+` keeps the thread's flags from choosing a threads index),
 * so a read's rows follow live state: the threads kept for months, read or not, are never walked.
 */
const UNACKED =
  " FROM slots s INDEXED BY slots_unacked CROSS JOIN threads th ON th.key = s.key" +
  " LEFT JOIN asks a ON a.key = s.key" +
  " WHERE s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)" +
  " AND +th.unread = 1 AND +th.done = 0";

/** slots/settle's mark. */
const SETTLE_MARK: MarkSpec = { table: "slots_state", column: "settle_at" };

/** facet → [value, version, tag]. In `now` the tag is the reason that set it; in `seen`, "w" (the state before the first change told) or "r" (read). */
type Held = Record<string, [string, number, string]>;

function heldOf(text: string): Held {
  const v = parseText(text);
  const out: Held = {};
  if (!isObject(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (!Array.isArray(x)) continue;
    const list: readonly unknown[] = x;
    const [value, version, tag] = list;
    if (isStr(value) && isInt(version) && isStr(tag))
      out[k] = [value, version, tag];
  }
  return out;
}

type SlotRow = {
  readonly key: string;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly seen: string;
  readonly now: string;
  readonly actor: string | null;
  readonly by: string;
  readonly watch: string | null;
  readonly retiredMentionId: number | null;
  readonly admin: number;
  readonly firstAt: number | null;
  readonly due: number | null;
  readonly attempts: number;
  readonly at: number;
  /** The ring it last fired at was acknowledged (1), so whoever took it has heard it. */
  readonly heard: number;
  readonly reach: string | null;
};

const COLUMNS =
  "key, repo, subject, reason, seen_facets AS seen, now_facets AS now, actor, by, watch, " +
  "retired_mention_id AS retiredMentionId, admin, first_at AS firstAt, due, attempts, at, " +
  "(fired IS NOT NULL AND delivered IS NOT NULL AND delivered = fired) AS heard, reach";

function selectSlot(sql: SqlStorage, key: string): SlotRow | undefined {
  return sql
    .exec<SlotRow>("SELECT " + COLUMNS + " FROM slots WHERE key = ?", key)
    .toArray()[0];
}

/** What a delivery writes into its slot. */
interface SlotWrite {
  readonly key: string;
  readonly repoId: number | null;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly seen: Held;
  readonly now: Held;
  readonly actor: string | null;
  readonly by: readonly number[];
  readonly watch: string | null;
  readonly retiredMentionId: number | null;
  readonly admin: boolean;
  /** How the pending change asks to be heard. */
  readonly reach: Inbox.ReachChoice | null;
  readonly firstAt: number;
  readonly due: number;
  readonly at: number;
  readonly updatedAt: number;
}

function upsertSlot(sql: SqlStorage, w: SlotWrite): void {
  sql
    .exec(
      "INSERT INTO slots (key, repo_id, repo, subject, reason, seen_facets, now_facets, actor, by, watch, " +
        "retired_mention_id, admin, reach, first_at, due, at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET repo_id = excluded.repo_id, repo = excluded.repo, subject = excluded.subject, " +
        "reason = excluded.reason, seen_facets = excluded.seen_facets, now_facets = excluded.now_facets, actor = excluded.actor, " +
        "by = excluded.by, watch = excluded.watch, retired_mention_id = excluded.retired_mention_id, admin = excluded.admin, " +
        "reach = excluded.reach, first_at = excluded.first_at, due = excluded.due, held = 0, at = MAX(slots.at, excluded.at), updated_at = excluded.updated_at " +
        "RETURNING key",
      w.key,
      w.repoId,
      w.repo,
      w.subject,
      w.reason,
      JSON.stringify(w.seen),
      JSON.stringify(w.now),
      w.actor,
      JSON.stringify(w.by),
      w.watch,
      w.retiredMentionId,
      w.admin ? 1 : 0,
      w.reach,
      w.firstAt,
      w.due,
      w.at,
      w.updatedAt,
    )
    .toArray();
}

/** What a slot keeps of its subject's words: its facets, those its lease carries, and its line. */
interface SlotWords {
  readonly seen: Held;
  readonly now: Held;
  readonly leased: Held | null;
  readonly change: string | null;
  readonly repo: string | null;
  /** When to settle for them, where nothing pending does already; null leaves it. */
  readonly due: number | null;
}

/** The words as a lease and the line keep them, for an edit to replace. */
function selectLine(
  sql: SqlStorage,
  key: string,
):
  | { readonly leased: string | null; readonly change: string | null }
  | undefined {
  return sql
    .exec<{ leased: string | null; change: string | null }>(
      "SELECT leased_facets AS leased, change FROM slots WHERE key = ?",
      key,
    )
    .toArray()[0];
}

/** An edit or a delete of words the slot holds. */
function rewriteSlot(sql: SqlStorage, key: string, w: SlotWords): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, now_facets = ?, leased_facets = ?, change = ?, repo = ?, " +
        "due = COALESCE(due, ?), first_at = COALESCE(first_at, ?) WHERE key = ? RETURNING key",
      JSON.stringify(w.seen),
      JSON.stringify(w.now),
      w.leased === null ? null : JSON.stringify(w.leased),
      w.change,
      w.repo,
      w.due,
      w.due,
      key,
    )
    .toArray();
}

/** A stale event still says what the subject was before the changes already pending. */
function updateSeen(sql: SqlStorage, key: string, seen: Held): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = ? WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      key,
    )
    .toArray();
}

/** A look: `seen` and `now` as the look leaves them; closed (nothing pending) unless `open`. */
function lookSlot(
  sql: SqlStorage,
  key: string,
  seen: Held,
  now: Held,
  t: number,
  open: boolean,
): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, now_facets = ?, updated_at = ?" +
        (open
          ? ""
          : ", due = NULL, first_at = NULL, held = 0, by = '[]', watch = NULL, attempts = 0, reach = NULL") +
        " WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      JSON.stringify(now),
      t,
      key,
    )
    .toArray();
}

/** Reading the subjects: `seen` moves to `now`, and nothing is pending. */
function readSlots(sql: SqlStorage, keys: readonly string[]): void {
  for (const key of keys)
    sql
      .exec(
        "UPDATE slots SET seen_facets = now_facets, due = NULL, first_at = NULL, held = 0, by = '[]', watch = NULL, attempts = 0, reach = NULL " +
          "WHERE key = ? RETURNING key",
        key,
      )
      .toArray();
}

type DueRow = {
  readonly key: string;
  readonly repo: string | null;
  readonly actor: string | null;
  readonly admin: number;
  readonly attempts: number;
  readonly reason: string;
  readonly firstAt: number | null;
};

/** The slots due by `t`, earliest first, at most `limit`. */
function dueSlots(sql: SqlStorage, t: number, limit: number): DueRow[] {
  return sql
    .exec<DueRow>(
      "SELECT key, repo, actor, admin, attempts, reason, first_at AS firstAt FROM slots WHERE due IS NOT NULL AND due <= ? ORDER BY due, key LIMIT ?",
      t,
      limit,
    )
    .toArray();
}

type UnheardRow = Pick<
  SlotRow,
  | "key"
  | "repo"
  | "subject"
  | "seen"
  | "now"
  | "actor"
  | "by"
  | "retiredMentionId"
  | "reach"
> & { readonly repoId: number | null };

/** The slots holding something not yet heard, settled or not, oldest first, at most `limit`. */
function unheardSlots(sql: SqlStorage, limit: number): UnheardRow[] {
  return sql
    .exec<UnheardRow>(
      "SELECT key, repo_id AS repoId, repo, subject, seen_facets AS seen, now_facets AS now, actor, by, " +
        "retired_mention_id AS retiredMentionId, reach FROM slots " +
        "WHERE seen_facets != now_facets ORDER BY at, key LIMIT ?",
      limit,
    )
    .toArray();
}

/** The earliest pending deadline, or null. */
function nextDue(sql: SqlStorage): number | null {
  return sql.exec<{ t: number | null }>("SELECT MIN(due) AS t FROM slots").one()
    .t;
}

/** The slot goes, and nothing is sent (unreadable, or muted). */
function dropSlot(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM slots WHERE key = ? RETURNING key", key).toArray();
}

/** Every slot in one repository (muting it), but a watch's answer: that was asked for by name. */
function dropRepoSlots(sql: SqlStorage, repoId: number): void {
  sql
    .exec(
      "DELETE FROM slots WHERE repo_id = ? AND reason <> 'watch_done' RETURNING key",
      repoId,
    )
    .toArray();
}

/** The readability check failed: the slot waits until `due`, its attempt counted. */
function retrySlot(sql: SqlStorage, key: string, due: number): void {
  sql
    .exec(
      "UPDATE slots SET due = ?, attempts = attempts + 1 WHERE key = ? RETURNING key",
      due,
      key,
    )
    .toArray();
}

/** The account can't read it yet: asked again at `due`. */
function holdSlot(sql: SqlStorage, key: string, due: number): void {
  sql
    .exec(
      "UPDATE slots SET due = ?, held = 1 WHERE key = ? RETURNING key",
      due,
      key,
    )
    .toArray();
}

/** How many slots but `key` are held, and how many of them in its repository (the caller bounds them). */
function countHeld(
  sql: SqlStorage,
  key: string,
): { readonly all: number; readonly here: number } {
  return sql
    .exec<{ all: number; here: number }>(
      "SELECT COUNT(*) AS 'all', COUNT(CASE WHEN h.repo_id = s.repo_id THEN 1 END) AS here " +
        "FROM slots h INDEXED BY slots_held, slots s WHERE h.held = 1 AND s.key = ? AND h.key != s.key",
      key,
    )
    .one();
}

const SETTLED =
  "due = NULL, first_at = NULL, held = 0, watch = NULL, attempts = 0, updated_at = ?";

/** Fired to nothing: no change, no ring, nothing for the channel. */
function settleNothing(sql: SqlStorage, key: string, t: number): void {
  sql
    .exec(
      "UPDATE slots SET " +
        SETTLED +
        ", by = '[]', reach = NULL, fired = NULL, change = NULL WHERE key = ? RETURNING key",
      t,
      key,
    )
    .toArray();
}

/** Fired into an unread thread without ringing: its change is the latest, its token unchanged. */
function settleFold(
  sql: SqlStorage,
  key: string,
  t: number,
  change: string,
): void {
  sql
    .exec(
      "UPDATE slots SET " +
        SETTLED +
        ", change = ? WHERE key = ? RETURNING key",
      t,
      change,
      key,
    )
    .toArray();
}

/** Fired and rang: the ring and token the channel offers (`<rings>:<token>`). */
function settleRing(
  sql: SqlStorage,
  key: string,
  t: number,
  token: string,
  change: string,
): string {
  return sql
    .exec<{ fired: string }>(
      "UPDATE slots SET " +
        SETTLED +
        ", rings = rings + 1, fired = (rings + 1) || ':' || ?, change = ? WHERE key = ? RETURNING fired",
      t,
      token,
      change,
      key,
    )
    .one().fired;
}

// ---- the agents' channel ----

/** A line that waits for a turn something else starts: only others asked for it (asks-sql.ts). */
const WAITS_TURN = "COALESCE(a.outside, 0) > 0";

const READY = UNACKED + " AND (s.lease_until IS NULL OR s.lease_until <= ?)";

type ReadyRow = {
  readonly key: string;
  readonly fired: string;
  readonly now: string;
  readonly threadId: number;
  /** When its newest event rang it: it settled then, or a little after. */
  readonly updatedAt: number;
  /** The recipient reads its repository as a site administrator. */
  readonly admin: number;
  readonly reason: string;
  readonly reach: string | null;
  /** It waits for a turn something else starts. */
  readonly waits: number;
};

/**
 * The ready slots within the scope, those that wait for a turn last, then oldest first (by the slot's
 * newest event), at most `limit`. Two reads through slots_unacked, in its order: nothing sorts.
 */
function readySlots(
  sql: SqlStorage,
  t: number,
  limit: number,
  scope: Inbox.Scope | null,
): ReadyRow[] {
  const scoped = scopeTerm(scope, "th");
  const read = (waits: boolean, most: number): ReadyRow[] =>
    most <= 0
      ? []
      : sql
          .exec<ReadyRow>(
            "SELECT s.key, s.fired, s.now_facets AS now, th.thread_id AS threadId, th.updated_at AS updatedAt, s.admin, th.reason, s.reach, " +
              WAITS_TURN +
              " AS waits" +
              READY +
              " AND " +
              (waits ? "" : "NOT ") +
              WAITS_TURN +
              " AND " +
              scoped.sql +
              " ORDER BY s.at, s.key LIMIT ?",
            t,
            ...scoped.args,
            most,
          )
          .toArray();
  const first = read(false, limit);
  return [...first, ...read(true, limit - first.length)];
}

function countReady(
  sql: SqlStorage,
  t: number,
  scope: Inbox.Scope | null,
): { readonly all: number; readonly waits: number } {
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<{ all: number; waits: number }>(
      "SELECT COUNT(*) AS 'all', COUNT(CASE WHEN " +
        WAITS_TURN +
        " THEN 1 END) AS waits" +
        READY +
        " AND " +
        scoped.sql,
      t,
      ...scoped.args,
    )
    .one();
}

/** The unheard lines only others asked for, that their budget hasn't been asked about: marked asked. */
function askOutside(sql: SqlStorage, scope: Inbox.Scope | null): boolean {
  const scoped = scopeTerm(scope, "th");
  return (
    sql
      .exec(
        "UPDATE asks SET outside = 2 WHERE outside = 1 AND key IN (" +
          "SELECT a.key FROM asks a JOIN slots s ON s.key = a.key JOIN threads th ON th.key = a.key " +
          "WHERE a.outside = 1 AND s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired) " +
          "AND th.unread = 1 AND th.done = 0 AND " +
          scoped.sql +
          ") RETURNING key",
        ...scoped.args,
      )
      .toArray().length > 0
  );
}

/** Keep the line back until `until`, held by no delivery: an ack never names it. */
function waitSlot(sql: SqlStorage, key: string, until: number): void {
  sql
    .exec(
      "UPDATE slots SET lease = NULL, lease_until = ? WHERE key = ? RETURNING key",
      until,
      key,
    )
    .toArray();
}

function leaseSlot(
  sql: SqlStorage,
  key: string,
  lease: string,
  until: number,
): void {
  sql
    .exec(
      "UPDATE slots SET lease = ?, lease_until = ?, leased_facets = now_facets WHERE key = ? RETURNING key",
      lease,
      until,
      key,
    )
    .toArray();
}

type AckedRow = {
  readonly key: string;
  readonly reason: string;
  readonly repoId: number | null;
  readonly acked: number;
  /** What the delivery said (leased_facets), and what the slot holds. */
  readonly leased: string | null;
  readonly seen: string;
  readonly now: string;
  readonly due: number | null;
};

/**
 * The delivery `deliveryId` reached the agent: each of its slots within the scope, still at the
 * token it carried, is delivered, and its lease ends. Whether it was delivered at that token, per
 * slot.
 */
function ackSlots(
  sql: SqlStorage,
  deliveryId: string,
  scope: Inbox.Scope | null,
): AckedRow[] {
  const prefix = deliveryId + "\t";
  const scoped = scopeTerm(scope);
  return sql
    .exec<AckedRow>(
      "UPDATE slots SET delivered = CASE WHEN fired = substr(lease, ?) THEN fired ELSE delivered END, " +
        "lease = NULL, lease_until = NULL WHERE substr(lease, 1, ?) = ? AND " +
        scoped.sql +
        " RETURNING key, reason, repo_id AS repoId, CASE WHEN delivered = fired THEN 1 ELSE 0 END AS acked, " +
        "leased_facets AS leased, seen_facets AS seen, now_facets AS now, due",
      prefix.length + 1,
      prefix.length,
      prefix,
      ...scoped.args,
    )
    .toArray();
}

/** An agent heard a delivery: what it saw moves to what it said; due again when more came since. */
function heardSoFar(
  sql: SqlStorage,
  key: string,
  seen: Held,
  due: number | null,
): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, by = CASE WHEN ? IS NULL THEN '[]' ELSE by END, reach = CASE WHEN ? IS NULL THEN NULL ELSE reach END, " +
        "due = COALESCE(due, ?), first_at = COALESCE(first_at, ?) WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      due,
      due,
      due,
      due,
      key,
    )
    .toArray();
}

/** A goal or message heard is read: the next change counts from it (only when nothing newer waits). */
function heardSlot(sql: SqlStorage, key: string): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = now_facets, by = '[]' WHERE key = ? AND due IS NULL RETURNING key",
      key,
    )
    .toArray();
}

/** The session slept: what was leased and never acked is offered again. */
function releaseLeases(sql: SqlStorage): void {
  sql
    .exec(
      "UPDATE slots SET lease = NULL, lease_until = NULL " +
        "WHERE lease IS NOT NULL AND (delivered IS NULL OR delivered != fired) RETURNING key",
    )
    .toArray();
}

/** When the earliest live lease on an unacked slot runs out, or null. */
function nextLeaseEnd(sql: SqlStorage, t: number): number | null {
  return sql
    .exec<{ u: number | null }>(
      "SELECT MIN(lease_until) AS u FROM slots INDEXED BY slots_unacked WHERE lease_until > ? AND fired IS NOT NULL " +
        "AND (delivered IS NULL OR delivered != fired)",
      t,
    )
    .one().u;
}

type WaitingRow = {
  readonly actor: string | null;
  readonly by: string;
  readonly reason: string;
  readonly repoId: number | null;
  readonly subject: string;
  readonly seen: string;
  readonly now: string;
  /**
   * When its newest event happened (`at`, which only an event moves; a look or a lease doesn't): a
   * later one is something the last wake didn't name.
   */
  readonly newestAt: number;
};

/**
 * What waits unacked in the channel (leased or not), oldest first: the wake's causes. A line whose
 * every part was only sent waits for the agent's next pause, so it's no cause, and neither is one
 * the agent's grant wouldn't let it take.
 */
function waitingSlots(
  sql: SqlStorage,
  limit: number,
  scope: Inbox.Scope | null,
): WaitingRow[] {
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<WaitingRow>(
      "SELECT th.actor, s.by, th.reason, s.repo_id AS repoId, s.subject, s.seen_facets AS seen, " +
        "s.now_facets AS now, s.at AS newestAt" +
        UNACKED +
        " AND (s.reach IS NULL OR s.reach != 'send') AND NOT " +
        WAITS_TURN +
        " " +
        // Only what's ready for the agent wakes it, or a comment that asks it to look now, told with
        // something it's only in: that alone waits for its next turn (githost#96).
        "AND (s.reach = 'now' OR th.reason IN (SELECT value FROM json_each(?))) AND " +
        scoped.sql +
        " ORDER BY s.at, s.key LIMIT ?",
      JSON.stringify(READY_FOR_YOU),
      ...scoped.args,
      limit,
    )
    .toArray();
}

/**
 * Retention's page: delete at most `limit` idle slots (nothing due) last updated before `before`,
 * oldest first. Returns how many went. A slot with something due is kept whatever its age.
 */
function pruneSlots(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ readonly key: string }>(
      "DELETE FROM slots WHERE key IN (SELECT key FROM slots " +
        "WHERE due IS NULL AND updated_at < ? ORDER BY updated_at LIMIT ?) RETURNING key",
      before,
      limit,
    )
    .toArray().length;
}

/** When the oldest idle slot was last updated; null with none. */
function oldestIdle(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly updatedAt: number }>(
        "SELECT updated_at AS updatedAt FROM slots WHERE due IS NULL ORDER BY updated_at LIMIT 1",
      )
      .toArray()[0]?.updatedAt ?? null
  );
}

export type {
  AckedRow,
  DueRow,
  Held,
  ReadyRow,
  SlotRow,
  SlotWrite,
  UnheardRow,
  WaitingRow,
};
export {
  askOutside,
  oldestIdle,
  pruneSlots as prune,
  SETTLE_MARK,
  ackSlots as ack,
  countHeld,
  countReady,
  dropRepoSlots as dropRepo,
  dropSlot as drop,
  dueSlots as due,
  heardSlot as heard,
  holdSlot as hold,
  heardSoFar,
  heldOf,
  leaseSlot as lease,
  lookSlot as look,
  nextDue,
  nextLeaseEnd,
  readSlots as read,
  readySlots as ready,
  rewriteSlot as rewrite,
  selectLine,
  releaseLeases,
  retrySlot as retry,
  selectSlot as select,
  settleFold,
  settleNothing,
  settleRing,
  slotsMigrations as migrations,
  unheardSlots as unheard,
  updateSeen,
  upsertSlot as upsert,
  waitSlot as wait,
  waitingSlots as waiting,
};
