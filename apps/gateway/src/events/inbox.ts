import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { CEILINGS } from "../ceilings";
import { budgetEntryPoints, CountedDurableObject } from "../counted";
import { applyAspectMigrations, baseline, type Migration } from "../migrate";
import type { Env } from "../env";
import type { NotifySpec, RepoRef, WatchMatch } from "./emit";
import { pruneByTime, retain, retainBy, RETRY_FIRST_MS } from "../retention";
import inbox0002 from "../../migrations/inbox/0002-threads-age.sql";
import inbox0003 from "../../migrations/inbox/0003-involve.sql";
import inbox0004 from "../../migrations/inbox/0004-involved-author.sql";
import inbox0005 from "../../migrations/inbox/0005-owner-type.sql";
import inbox0006 from "../../migrations/inbox/0006-retired-mention.sql";
import inbox0007 from "../../migrations/inbox/0007-watches.sql";
import inbox0008 from "../../migrations/inbox/0008-decisions.sql";
import inbox0009 from "../../migrations/inbox/0009-watches-lowercase.sql";
import notify0001 from "../../migrations/notify/0001-slots.sql";
import notify0002 from "../../migrations/notify/0002-rings.sql";
import notify0003 from "../../migrations/notify/0003-wake.sql";
import notify0004 from "../../migrations/notify/0004-wake-held.sql";
import notify0005 from "../../migrations/notify/0005-wake-unacked.sql";
import notify0006 from "../../migrations/notify/0006-reach.sql";
import {
  checkWake,
  sleptNow,
  type TookMessage,
  tookNow,
  unsayWake,
  WAKE_AFTER_MS,
  type WakeMessage,
} from "./wake";
import { handleOf } from "./emit";
import { tenantStub } from "../env";
import { ACCEPTANCE_TENANT } from "../tenant";
import type { Readers } from "./feed";
import {
  deliverSlot,
  dropSlot,
  type ActorRef,
  dueSlots,
  NO_REPO,
  fireSlot,
  lookSlot,
  nextDue,
  readSlotKeys,
  ackDelivery,
  type AgentDelivery,
  LEASE_MS,
  leaseLines,
  nextLeaseEnd,
  readSlot,
  readSlots,
  readyLines,
  inScope,
  type Scope,
  type NetChange,
  type Settled,
  WAIT_MAX_S,
  settleOf,
  slotKey,
  type SlotState,
  stateOf,
} from "./slots";
import {
  type DecisionCard,
  type FeedMessageIn,
  isDecisionEntry,
} from "../repo/record-feed";
import {
  type Involved,
  keepInvolved,
  openWork,
  searchInvolved,
} from "../search/involve";
import type { MetaQuery } from "../search/metaquery";
import type { Page } from "../search/repo";
import retention0001 from "../../migrations/retention/0001-due.sql";
import { warnIfLarge } from "../storagewatch";
import push0001 from "../../migrations/push/0001-devices.sql";
import push0002 from "../../migrations/push/0002-mutes.sql";
import push0003 from "../../migrations/push/0003-viewing.sql";
import push0004 from "../../migrations/push/0004-repo-mutes-lowercase.sql";
import stats0001 from "../../migrations/stats/0001-counts.sql";
import kinds0001 from "../../migrations/kinds/0001-inbox.sql";
import { readStats, type StatsHour } from "./stats";
import { markViewing } from "../push/presence";
import {
  getMute,
  isMuted,
  mute,
  mutesPage,
  unmute,
  type Mute,
  type MutePage,
} from "./mutes";
import { drainPushes, queuePushes } from "./channels";
import {
  CHANNELS,
  type Address,
  type Device,
  type Outcome,
  type Quiet,
} from "../push/channel";
import { testPush } from "../push/copy";
import {
  getDevice,
  listDevices,
  putDevice,
  removeDevice,
  touchDevice,
  updateDevice,
} from "../push/devices";

/**
 * One per account (`idFromName(login.toLowerCase())`): its notification threads, GitHub's way
 * (MODEL.md §5, `notify`). Filled only by the `notify-deliver` consumer, one call per
 * recipient. It moves into the Account DO when plat-accounts lands that.
 */

export interface Delivery {
  login: string;
  /** The event's id: a thread ignores an event it already has (at-least-once queues). */
  event: string;
  /** Absent for an account notice (subject type "AccountNotice": a plan's warning, billing): no repository. */
  repo?: RepoRef | undefined;
  subject: NotifySpec["subject"];
  /** A notification's reason; absent when the delivery only carries `involved`. */
  reason?: NotifySpec["participants"][number]["reason"] | undefined;
  /** The item's snapshot, for involvement search (search/involve.ts): the recipient is involved, or owns an agent that is. */
  involved?: Involved | undefined;
  /** Who caused it: the page's Who mark. */
  actor?: ActorRef | undefined;
  /** A mention of this retired agent, delivered to the recipient as its nearest active ancestor (V2-3). */
  retired_mention?: string | undefined;
  /** A watch's match (reason `watch`): the thread is the watch's own, and holds while unread. */
  watch?: WatchMatch | undefined;
  /** The subject's state in the reason's terms (events/slots.ts): what settling compares. */
  state?: SlotState | undefined;
  /** The actor's own change: a look at the subject as it made it, never a notification. */
  look?: boolean | undefined;
  /** The recipient reads the repository as a site administrator (the fire-time readability check). */
  admin?: boolean | undefined;
  /** A mention's reach, as its commenter chose (events/emit.ts NotifySpec): `send` never wakes. */
  reach?: "now" | "send" | undefined;
  at: number;
}

/** A `notify-deliver` message's body is a Delivery: its required fields, checked as it's consumed. */
export function isDelivery(b: unknown): b is Delivery {
  return (
    typeof b === "object" &&
    b !== null &&
    "login" in b &&
    typeof b.login === "string" &&
    "event" in b &&
    typeof b.event === "string" &&
    "subject" in b &&
    typeof b.subject === "object" &&
    b.subject !== null &&
    "at" in b &&
    typeof b.at === "number"
  );
}

/** A watch as its watcher's Inbox keeps it (GET /user/watches). */
export interface InboxWatch {
  repo: RepoRef;
  id: string;
  ref: string | null;
  paths: string[];
  created_at: number;
  updated_at: number;
  last_rang_at: number | undefined;
}

export interface Thread {
  id: number;
  /** undefined for an account notice. */
  repo: RepoRef | undefined;
  subject: NotifySpec["subject"];
  reason: string;
  unread: boolean;
  updated_at: number;
  last_read_at: number | undefined;
  actor: ActorRef | undefined;
  /** The retired agent the latest mention named, when it reached this principal for it (V2-3). */
  retired_mention: string | undefined;
  /** A watch's thread: what it covers since it last rang. */
  watch: WatchMatch | undefined;
  /** What changed since its owner last saw it, as its slot settled it (events/slots.ts); undefined once read. */
  change: NetChange | undefined;
  /** A message's whole text (subject Message, events/messages.ts), read or not. */
  text: string | undefined;
}

type Raw = {
  id: number;
  repo_name: string;
  repo: string;
  subject: string;
  reason: string;
  unread: number;
  updated_at: number;
  last_read_at: number | null;
  actor: string | null;
  retired_mention: string | null;
  watch: string | null;
  change: string | null;
  text: string | null;
};

// The row's own spellings of absence (repo_name '' for an account notice, SQL nulls) end here.
const threadOf = (r: Raw): Thread => ({
  id: r.id,
  repo: r.repo_name !== "" ? (JSON.parse(r.repo) as RepoRef) : undefined,
  subject: JSON.parse(r.subject) as Thread["subject"],
  reason: r.reason,
  unread: r.unread !== 0,
  updated_at: r.updated_at,
  last_read_at: r.last_read_at ?? undefined,
  actor:
    r.actor !== null ? (JSON.parse(r.actor) as Thread["actor"]) : undefined,
  retired_mention: r.retired_mention ?? undefined,
  watch: r.watch !== null ? (JSON.parse(r.watch) as WatchMatch) : undefined,
  change:
    r.change !== null && r.unread !== 0
      ? (JSON.parse(r.change) as NetChange)
      : undefined,
  text: r.text ?? undefined,
});

// `change`: the thread's slot's net change (one primary-key read per row; the slot shares its key).
// `text`: a message's, from its slot's state, which keeps it after a read clears `change`; only a
// thread with no repository looks (a goal's slot has no `message` facet, so it's null there).
const COLS =
  "id, repo_name, repo, subject, reason, unread, updated_at, last_read_at, actor, retired_mention, watch, (SELECT change FROM slots WHERE slots.key = threads.key) AS change, CASE WHEN repo_name = '' THEN (SELECT json_extract(now, '$.message[0]') FROM slots WHERE slots.key = threads.key) END AS text";

const PARTICIPATING = [
  "author",
  "comment",
  "mention",
  "review_requested",
  "assign",
  "state_change",
  "team_mention",
  "delegated",
];

/**
 * The inbox schema from before versions began (githost 50c603ee), frozen: version 1 of
 * INBOX_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function inboxBaseline(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      repo_name TEXT NOT NULL,
      repo TEXT NOT NULL,
      subject TEXT NOT NULL,
      reason TEXT NOT NULL,
      unread INTEGER NOT NULL DEFAULT 1,
      done INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      last_read_at INTEGER,
      last_event TEXT
    );
    CREATE INDEX IF NOT EXISTS threads_updated ON threads(done, updated_at);
    CREATE TABLE IF NOT EXISTS seen (event TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `);
  // When anything in the inbox last changed (Last-Modified for the notifications API).
  sql.exec(
    "CREATE TABLE IF NOT EXISTS changed (k INTEGER PRIMARY KEY CHECK (k = 1), at INTEGER NOT NULL)",
  );
  // Added after the first inboxes were made: the last event's actor.
  if (
    sql
      .exec("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'actor'")
      .toArray().length === 0
  )
    sql.exec("ALTER TABLE threads ADD COLUMN actor TEXT");
}

/** This class's schema migrations, in the order they apply. Append only (docs/selfhost/upgrading.md). */
export const INBOX_MIGRATIONS: readonly Migration[] = [
  baseline("inbox", (s) => inboxBaseline(s.sql)),
  { aspect: "inbox", version: 2, name: "threads-age", sql: inbox0002 },
  { aspect: "retention", version: 1, name: "due", sql: retention0001 },
  { aspect: "inbox", version: 3, name: "involve", sql: inbox0003 },
  { aspect: "inbox", version: 4, name: "involved-author", sql: inbox0004 },
  { aspect: "inbox", version: 5, name: "owner-type", sql: inbox0005 },
  { aspect: "inbox", version: 6, name: "retired-mention", sql: inbox0006 },
  { aspect: "inbox", version: 7, name: "watches", sql: inbox0007 },
  { aspect: "inbox", version: 8, name: "decisions", sql: inbox0008 },
  { aspect: "push", version: 1, name: "devices", sql: push0001 },
  { aspect: "push", version: 2, name: "mutes", sql: push0002 },
  { aspect: "push", version: 3, name: "viewing", sql: push0003 },
  {
    aspect: "push",
    version: 4,
    name: "repo-mutes-lowercase",
    sql: push0004,
  },
  { aspect: "notify", version: 1, name: "slots", sql: notify0001 },
  { aspect: "notify", version: 2, name: "rings", sql: notify0002 },
  { aspect: "notify", version: 3, name: "wake", sql: notify0003 },
  { aspect: "notify", version: 4, name: "wake-held", sql: notify0004 },
  { aspect: "notify", version: 5, name: "wake-unacked", sql: notify0005 },
  { aspect: "notify", version: 6, name: "reach", sql: notify0006 },
  { aspect: "stats", version: 1, name: "counts", sql: stats0001 },
  {
    aspect: "inbox",
    version: 9,
    name: "watches-lowercase",
    sql: inbox0009,
  },
  // users-and-agents: a person's kind is "user" in rows stored as "human".
  { aspect: "kinds", version: 1, name: "user", sql: kinds0001 },
];

/** How long a decision's removal is remembered (events/inbox.ts feed): far past any queue's retries. */
export const DECISION_MARKER_MS = 7 * 86_400_000;

/** Slots one alarm turn fires at most; the rest wait for the next turn, which comes at once. */
export const SETTLE_TURN = 50;

/** A repository's tenant, as the notify consumer finds it without the directory (acceptance's is fixed). */
const tenantOf = (r: RepoRef): number | undefined =>
  r.tenant ??
  (r.full_name.toLowerCase().startsWith("acceptance/")
    ? ACCEPTANCE_TENANT
    : undefined);

/** A thread goes 5 months (152 days) after its last update, read or not, as on GitHub (docs/selfhost/retention.md). */
export const THREAD_KEEP_MS = 152 * 86_400_000;

/** One page of threads past the window, oldest first by updated_at (src/retention.ts). */
export function pruneThreads(sql: SqlStorage, now: number): number | undefined {
  return pruneByTime(sql, {
    table: "threads",
    time: "updated_at",
    cutoff: now - THREAD_KEEP_MS,
    keepMs: THREAD_KEEP_MS,
    page: 2_000,
    now,
  });
}

export class Inbox extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Inbox);
  }

  private sql: SqlStorage;
  /** Takes waiting for a slot to settle (in this instance's memory: a waiting call keeps it). */
  private waiters = new Set<() => void>();
  /** Bumped when the runner says the session slept: a take begun before it answers null. */
  private generation = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, INBOX_MIGRATIONS);
  }

  /** Upsert the event's thread: unread again, newest reason and title. Idempotent per event. */
  async deliver(delivery: Delivery): Promise<boolean> {
    // One push can match several of one principal's watches: each is its own delivery of the event.
    const d =
      delivery.watch !== undefined
        ? { ...delivery, event: `${delivery.event}#${delivery.watch.id}` }
        : delivery;
    if (
      this.sql.exec("SELECT 1 FROM seen WHERE event = ?", d.event).toArray()
        .length > 0
    )
      return false;
    if (d.involved !== undefined && d.repo !== undefined) {
      const item = d.involved;
      const repo = d.repo;
      this.ctx.storage.transactionSync(() =>
        keepInvolved(
          this.sql,
          { ...repo, handle: handleOf(repo.full_name) },
          item,
        ),
      );
    }
    // The actor's look, alone or riding on its snapshot.
    if (d.look === true && d.repo !== undefined)
      return this.deliverToSlot(d, d.repo, d.reason ?? "author");
    if (d.reason === undefined) {
      this.sql.exec(
        "INSERT OR IGNORE INTO seen VALUES (?, ?)",
        d.event,
        Date.now(),
      );
      return true;
    }
    const reason = d.reason;
    if (d.repo !== undefined) return this.deliverToSlot(d, d.repo, reason);
    // A session's goal (subject Session) and a message (events/messages.ts): each settles in a
    // slot of its own, with no repository.
    if (d.subject.type === "Session" || d.subject.type === "Message")
      return this.deliverToSlot(d, NO_REPO, reason);
    // An account notice is its own thread (keyed by its event), delivered at once; repo_name ''
    // keeps it out of GitHub's list, where every thread has a repository.
    const key = `account|${d.subject.type}|${d.event}`;
    // A notice's thread is the notice: once written, a resend changes nothing, even after `seen` forgets it.
    if (
      this.sql.exec("SELECT 1 FROM threads WHERE key = ?", key).toArray()
        .length > 0
    )
      return false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO seen VALUES (?, ?)", d.event, Date.now());
      this.sql.exec(
        `INSERT INTO threads (key, repo_name, repo, subject, reason, unread, done, updated_at, last_event, actor, retired_mention) VALUES (?, '', 'null', ?, ?, 1, 0, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET subject = excluded.subject, reason = excluded.reason, unread = 1, done = 0, actor = excluded.actor, retired_mention = excluded.retired_mention,
           updated_at = MAX(threads.updated_at, excluded.updated_at), last_event = excluded.last_event`,
        key,
        JSON.stringify(d.subject),
        reason,
        d.at,
        d.event,
        d.actor !== undefined ? JSON.stringify(d.actor) : null,
        d.retired_mention ?? null,
      );
      this.touch();
      this.forgetSeen();
    });
    await retainBy(this.ctx.storage, "threads", d.at + THREAD_KEEP_MS);
    return true;
  }

  /** Bounded memory of events seen: a redelivery older than this is long settled. */
  private forgetSeen(): void {
    this.sql.exec(
      "DELETE FROM seen WHERE at < ?",
      Date.now() - 7 * 24 * 3600 * 1000,
    );
  }

  /**
   * A repository's notification (or the actor's look) into its subject's slot (events/slots.ts).
   * Nothing reaches the threads until the slot settles: the alarm fires it, or this call does at
   * once when NOTIFY_SETTLE=0 (then it makes the fire's one Tenant call).
   */
  private async deliverToSlot(
    d: Delivery,
    repo: RepoRef,
    reason: string,
  ): Promise<boolean> {
    const t = Date.now();
    const due = this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO seen VALUES (?, ?)", d.event, t);
      this.forgetSeen();
      const key = slotKey(repo, d.subject, d.watch);
      // Muted (events/mutes.ts): nothing waits, nothing is told. A look still counts.
      if (d.look !== true && isMuted(this.sql, key, repo.full_name))
        return undefined;
      return d.look === true
        ? lookSlot(this.sql, slotKey(repo, d.subject, undefined), stateOf(d), t)
        : deliverSlot(
            this.sql,
            {
              login: d.login,
              repo,
              subject: d.subject,
              reason,
              event: d.event,
              at: d.at,
              actor: d.actor,
              watch: d.watch,
              retired_mention: d.retired_mention,
              admin: d.admin,
              reach: d.reach,
              state: d.state,
            },
            t,
            settleOf(this.env.NOTIFY_SETTLE),
          );
    });
    if (d.look !== true)
      await retainBy(this.ctx.storage, "slots", t + THREAD_KEEP_MS);
    if (due === undefined) return true;
    if (due <= t) {
      const next = await this.settle(t);
      if (next !== undefined) await retainBy(this.ctx.storage, "settle", next);
    } else await retainBy(this.ctx.storage, "settle", due);
    return true;
  }

  /**
   * The settle duty (a pass in the retention sense, src/retention.ts): fire the slots due by `t`,
   * at most SETTLE_TURN, earliest first. Readability is checked as they fire, in one Tenant call
   * for the earliest slot's tenant; slots of other tenants wait for the next turn, due at once.
   * Subrequests: 1 (readersOf), whatever the number of slots. Returns when it's next due, null
   * when nothing is pending.
   */
  private async settle(t: number): Promise<number | undefined> {
    const due = dueSlots(this.sql, t, SETTLE_TURN);
    if (due.length === 0) return nextDue(this.sql) ?? undefined;
    const tenant = due
      .map((s) => tenantOf(s.repo))
      .find((x) => x !== undefined);
    const turn = due.filter((s) => {
      const x = tenantOf(s.repo);
      return x === undefined || x === tenant;
    });
    const readable = new Set<string>();
    if (tenant !== undefined) {
      const mine = turn.filter((s) => tenantOf(s.repo) === tenant);
      const logins = new Map<string, Set<string>>();
      for (const s of mine) {
        const h = handleOf(s.repo.full_name);
        logins.set(h, (logins.get(h) ?? new Set<string>()).add(s.login));
      }
      const admins = [
        ...new Set(mine.filter((s) => s.admin).map((s) => s.login)),
      ];
      // 1 subrequest.
      const readers: Readers = await tenantStub(this.env, tenant).readersOf(
        [...logins].map(([repo, ls]) => ({ repo, logins: [...ls] })),
        admins,
      );
      for (const [repo, ls] of Object.entries(readers))
        if (repo !== "behind" && repo !== "teams" && Array.isArray(ls))
          for (const l of ls)
            readable.add(`${repo}\t${String(l).toLowerCase()}`);
    }
    const fired: Settled[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const s of turn) {
        if (
          tenantOf(s.repo) !== undefined &&
          !readable.has(
            `${handleOf(s.repo.full_name)}\t${s.login.toLowerCase()}`,
          )
        ) {
          dropSlot(this.sql, s.key);
          continue;
        }
        // Muted while it waited (a mute set by any path): dropped, as unreadable is.
        if (isMuted(this.sql, s.key, s.repo.full_name)) {
          dropSlot(this.sql, s.key);
          continue;
        }
        const out = fireSlot(this.sql, s.key, t);
        if (out !== undefined) fired.push(out);
      }
      // The people channels (events/channels.ts): one queued push per device and subject, DO-local.
      if (fired.length > 0) queuePushes(this.sql, fired, t);
    });
    // The push pass sends them, at most PUSH_PER_TURN fetches an alarm turn.
    if (fired.length > 0) await retainBy(this.ctx.storage, "push", t);
    // Whoever is waiting for a delivery (take) looks again; if no one is, what waits may wake
    // the agent (events/wake.ts): at most 1 subrequest. Judged after every turn, fired or folded:
    // a change folded into an unread thread fires nothing, yet still waits.
    if (turn.length > 0) await this.judgeWake(turn[0]?.login, t);
    if (fired.length > 0) for (const w of [...this.waiters]) w();
    if (fired.length > 0)
      await retainBy(
        this.ctx.storage,
        "threads",
        Math.min(...fired.map((f) => f.at)) + THREAD_KEEP_MS,
      );
    return turn.length < due.length || due.length === SETTLE_TURN
      ? t
      : (nextDue(this.sql) ?? undefined);
  }

  /** PUT a watch's copy here (GET /user/watches), after the Repo DO took it. Returns when it last rang. */
  putWatch(w: Omit<InboxWatch, "last_rang_at">): number | undefined {
    this.sql.exec(
      `INSERT INTO watches (repo_name, id, repo, ref, paths, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_name, id) DO UPDATE SET repo = excluded.repo, ref = excluded.ref, paths = excluded.paths, updated_at = excluded.updated_at`,
      w.repo.full_name.toLowerCase(),
      w.id,
      JSON.stringify(w.repo),
      w.ref ?? "",
      JSON.stringify(w.paths),
      w.created_at,
      w.updated_at,
    );
    return this.lastRang(w.repo.full_name, w.id);
  }

  /** DELETE a watch's copy; its thread stays, as a notification already sent. */
  removeWatch(repo: string, id: string): void {
    this.sql.exec(
      "DELETE FROM watches WHERE repo_name = ? AND id = ?",
      repo.toLowerCase(),
      id,
    );
  }

  /** One watch's last ring (PUT's answer): undefined if it never rang. */
  lastRang(repo: string, id: string): number | undefined {
    return (
      this.sql
        .exec<{ t: number | null }>(
          "SELECT last_rang_at AS t FROM watches WHERE repo_name = ? AND id = ?",
          repo.toLowerCase(),
          id,
        )
        .toArray()[0]?.t ?? undefined
    );
  }

  /**
   * This principal's watches, by repository then id, a page at a time (≤ 100); with `scope` (a
   * fine-grained token's repositories), only theirs.
   */
  watches(perPage: number, page: number, scope?: Scope): InboxWatch[] {
    const [w, wa] = inScope("repo_name", scope);
    return this.sql
      .exec<{
        repo: string;
        id: string;
        ref: string;
        paths: string;
        created_at: number;
        updated_at: number;
        last_rang_at: number | null;
      }>(
        `SELECT repo, id, ref, paths, created_at, updated_at, last_rang_at FROM watches WHERE ${w} ORDER BY repo_name, id LIMIT ? OFFSET ?`,
        ...wa,
        Math.min(Math.max(perPage, 1), 100),
        (Math.max(1, page) - 1) * perPage,
      )
      .toArray()
      .map((r) => ({
        repo: JSON.parse(r.repo) as RepoRef,
        id: r.id,
        ref: r.ref === "" ? null : r.ref,
        paths: JSON.parse(r.paths) as string[],
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_rang_at: r.last_rang_at ?? undefined,
      }));
  }

  /**
   * A read marker (a thing that isn't a thread: the Record home of a project): sets it to `at`
   * unless it's already later, so two open tabs can't move it back. Returns the one before.
   */
  mark(thing: string, at: number): number | undefined {
    const before = this.sql
      .exec<{ at: number }>("SELECT at FROM marks WHERE thing = ?", thing)
      .toArray()[0]?.at;
    // `at: 0` only reads: it never writes a marker for a thing never marked.
    if (at > (before ?? 0))
      this.sql.exec(
        "INSERT INTO marks (thing, at) VALUES (?, ?) ON CONFLICT (thing) DO UPDATE SET at = MAX(marks.at, excluded.at)",
        thing,
        at,
      );
    return before;
  }

  /**
   * One repository's record feed entries for this principal (repo/record-feed.ts), each by its
   * kind; a kind this version doesn't know is skipped. A decision is applied unless a newer entry
   * for it is already here; its removal stays a week as a marker, then goes. Returns how many applied.
   */
  feed(m: FeedMessageIn): number {
    let n = 0;
    this.ctx.storage.transactionSync(() => {
      for (const e of m.entries) {
        if (!isDecisionEntry(e)) continue;
        const asked =
          e.card === null
            ? 0
            : Date.parse(e.card.asked_by?.at ?? e.card.updated);
        n += this.sql.exec(
          `INSERT INTO decisions (repo_id, path, v, open, asked_at, card) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo_id, path) DO UPDATE SET v = excluded.v, open = excluded.open, asked_at = excluded.asked_at, card = excluded.card
           WHERE excluded.v > decisions.v`,
          m.repo_id,
          e.path,
          e.v,
          e.card === null ? 0 : 1,
          Number.isNaN(asked) ? 0 : asked,
          e.card === null ? null : JSON.stringify(e.card),
        ).rowsWritten;
      }
      this.sql.exec(
        "DELETE FROM decisions WHERE open = 0 AND v < ?",
        Date.now() - DECISION_MARKER_MS,
      );
    });
    return n;
  }

  /**
   * The open decisions asked of this principal in the repositories `readable` names (by id), oldest
   * asked first, a page at a time (≤ 100), and how many there are in all of them.
   */
  decisionsFor(
    readable: readonly number[],
    perPage: number,
    page: number,
  ): {
    items: { repo_id: number; path: string; card: DecisionCard }[];
    total: number;
  } {
    const ids = JSON.stringify(readable);
    const per = Math.min(Math.max(perPage, 1), 100);
    const where = "open = 1 AND repo_id IN (SELECT value FROM json_each(?))";
    const items = this.sql
      .exec<{ repo_id: number; path: string; card: string }>(
        `SELECT repo_id, path, card FROM decisions WHERE ${where} ORDER BY asked_at, repo_id, path LIMIT ? OFFSET ?`,
        ids,
        per,
        (Math.max(1, page) - 1) * per,
      )
      .toArray()
      .map((r) => ({
        repo_id: r.repo_id,
        path: r.path,
        card: JSON.parse(r.card) as DecisionCard,
      }));
    const total = this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM decisions WHERE ${where}`,
        ids,
      )
      .one().n;
    return { items, total };
  }

  /**
   * The repositories holding open decisions asked of this principal, by id: at most `limit`, and
   * whether there are more (GET /api/user/decisions looks in these, then keeps the readable ones).
   */
  decisionRepos(limit: number): { ids: number[]; more: boolean } {
    const n = Math.max(1, limit);
    const ids = this.sql
      .exec<{ repo_id: number }>(
        "SELECT DISTINCT repo_id FROM decisions WHERE open = 1 ORDER BY repo_id LIMIT ?",
        n + 1,
      )
      .toArray()
      .map((r) => r.repo_id);
    return { ids: ids.slice(0, n), more: ids.length > n };
  }

  /** Involvement search for this principal (search/involve.ts searchInvolved), in the repositories `readable` names. */
  searchInvolved(
    q: MetaQuery,
    readable: string[],
    kinds: { issues: boolean; pulls: boolean },
    page: Page,
  ) {
    return searchInvolved(this.sql, q, readable, kinds, page);
  }

  /** A page of this principal's open work (search/involve.ts openWork): retiring it hands these back. */
  openWork(login: string, after: number, limit: number) {
    return openWork(this.sql, login, after, Math.min(Math.max(limit, 1), 50));
  }

  /** This principal's devices (GET /user/push/devices). */
  devices(): Device[] {
    return listDevices(this.sql);
  }

  /** Subscribe a device, or update the one with this address; "full" past MAX_DEVICES. */
  putDevice(
    address: Address,
    name: string | undefined,
    quiet: Quiet | undefined,
    renews?: string,
  ): Device | "full" {
    return putDevice(this.sql, address, name, quiet, Date.now(), renews);
  }

  updateDevice(
    id: string,
    change: { name?: string | undefined; quiet?: Quiet | null | undefined },
  ): Device | undefined {
    return getDevice(this.sql, id) !== undefined
      ? updateDevice(this.sql, id, change)
      : undefined;
  }

  removeDevice(id: string): boolean {
    return removeDevice(this.sql, id);
  }

  /** A page of what this principal muted, newest first, and the total (Settings › Notifications). */
  mutes(
    offset: number,
    limit: number,
    repos: readonly string[] | undefined,
  ): MutePage {
    return mutesPage(this.sql, offset, limit, repos);
  }

  /** A thread's key and repository (its mute's target), if it's this principal's. */
  private threadTarget(
    id: number,
  ): { key: string; repo: string; title: string } | undefined {
    const r = this.sql
      .exec<{ key: string; repo_name: string; subject: string }>(
        "SELECT key, repo_name, subject FROM threads WHERE id = ? AND repo_name != ''",
        id,
      )
      .toArray()[0];
    if (r === undefined) return undefined;
    const subject = JSON.parse(r.subject) as Thread["subject"];
    return { key: r.key, repo: r.repo_name, title: subject.title };
  }

  /** A thread's mute (GitHub's thread subscription, `ignored`); undefined: no such thread. */
  threadMute(id: number): { muted: Mute | undefined } | undefined {
    const t = this.threadTarget(id);
    return t !== undefined
      ? { muted: getMute(this.sql, "thread", t.key) }
      : undefined;
  }

  /** Mute or unmute a thread's subject; undefined: no such thread; "full": past MAX_MUTES. */
  setThreadMute(
    id: number,
    on: boolean,
  ): { muted: Mute | undefined } | "full" | undefined {
    const t = this.threadTarget(id);
    if (t === undefined) return undefined;
    if (!on) {
      unmute(this.sql, "thread", t.key);
      return { muted: undefined };
    }
    const m = this.ctx.storage.transactionSync(() =>
      mute(this.sql, {
        kind: "thread",
        target: t.key,
        repo: t.repo,
        label: t.title,
        created_at: Date.now(),
      }),
    );
    return m === "full" ? m : { muted: m };
  }

  repoMute(repo: string): Mute | undefined {
    return getMute(this.sql, "repo", repo);
  }

  /** Mute or unmute a repository; "full": a new mute past MAX_MUTES. */
  setRepoMute(repo: string, on: boolean): Mute | "full" | undefined {
    if (!on) {
      unmute(this.sql, "repo", repo);
      return undefined;
    }
    return this.ctx.storage.transactionSync(() =>
      mute(this.sql, {
        kind: "repo",
        target: repo,
        repo,
        label: repo,
        created_at: Date.now(),
      }),
    );
  }

  /** Unmute by kind and target (Settings' Unmute, which lists mutes rather than threads). */
  unmute(kind: Mute["kind"], target: string): boolean {
    return unmute(this.sql, kind, target);
  }

  /** "Send a test": one push to one device, now, quiet hours or not (one subrequest). */
  async testDevice(id: string): Promise<Outcome | undefined> {
    const d = getDevice(this.sql, id);
    if (d === undefined) return undefined;
    const now = Date.now();
    const out = await CHANNELS[d.address.kind].send(
      this.env,
      d.address,
      testPush(d.name, now),
      now,
    );
    if (out.kind === "sent") touchDevice(this.sql, id, now);
    if (out.kind === "gone") removeDevice(this.sql, id);
    return out;
  }

  /**
   * The one alarm, at the earliest due pass: settling (events/slots.ts; 1 subrequest), threads
   * and idle slots past 5 months, a page at a time (src/retention.ts; none), and pushes due to
   * devices, at most PUSH_PER_TURN (events/channels.ts).
   */
  /**
   * Judge a wake now (events/wake.ts checkWake): send it if it's due (1 subrequest) and return
   * when to look again. The caller schedules that, or (wakeTurn) returns it to retain.
   */
  private async wakeTurn(
    login: string | undefined,
    t: number,
  ): Promise<number | undefined> {
    const r = this.ctx.storage.transactionSync(() =>
      checkWake(this.sql, login, this.waiters.size > 0, t),
    );
    if (r.wake !== undefined && r.said !== undefined) {
      const said = r.said;
      try {
        await this.sendWake(r.wake);
      } catch (e) {
        // Not sent: unmarked, so the retried pass (or the next) sends it rather than skipping it.
        this.ctx.storage.transactionSync(() => unsayWake(this.sql, said));
        throw e;
      }
    }
    return r.next;
  }

  /** Every message this Inbox puts on the wake queue goes here (1 subrequest). */
  private async sendWake(m: WakeMessage | TookMessage): Promise<void> {
    await this.env.WakeQueue.send(m);
  }

  /**
   * wakeTurn, with its next look put on the alarm's "wake" pass. A send that fails leaves the
   * pass due at the first retry, so a request (deliver, asleep) that judged it doesn't lose the
   * wake: on the alarm, retain's own backoff covers it; on a request, nothing else would arm it.
   */
  private async judgeWake(login: string | undefined, t: number): Promise<void> {
    let next: number | undefined;
    try {
      next = await this.wakeTurn(login, t);
    } catch (e) {
      await retainBy(this.ctx.storage, "wake", t + RETRY_FIRST_MS);
      throw e;
    }
    if (next !== undefined) await retainBy(this.ctx.storage, "wake", next);
  }

  /**
   * The runner says the agent's session went to sleep (runners: Account.sessionMoved). A take
   * still open belonged to it, so it answers null; lines leased to a take that never acknowledged
   * them are offered again; and what waits is judged for a wake at once, so a mention just after
   * the session stopped wakes it within its settle. At most 1 subrequest (the wake).
   */
  async asleep(): Promise<void> {
    const t = Date.now();
    this.generation++;
    for (const w of [...this.waiters]) w();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE slots SET lease = NULL, lease_until = NULL WHERE lease IS NOT NULL AND (delivered IS NULL OR delivered != fired)",
      );
      sleptNow(this.sql, t);
    });
    await this.judgeWake(undefined, t);
  }

  override async alarm(): Promise<void> {
    await retain(this.ctx.storage, "settle", Date.now(), (t) => this.settle(t));
    // What waits judged again for a wake (events/wake.ts): at most 1 send, and none in the same
    // alarm as settle's, which marks it said (the next try is minutes away).
    await retain(this.ctx.storage, "wake", Date.now(), (t) =>
      this.wakeTurn(undefined, t),
    );
    await retain(this.ctx.storage, "threads", Date.now(), (t) =>
      pruneThreads(this.sql, t),
    );
    await retain(this.ctx.storage, "push", Date.now(), (t) =>
      drainPushes(this.sql, this.env, t),
    );
    await retain(this.ctx.storage, "slots", Date.now(), (t) =>
      pruneByTime(this.sql, {
        table: "slots",
        time: "updated_at",
        where: "due IS NULL",
        cutoff: t - THREAD_KEEP_MS,
        keepMs: THREAD_KEEP_MS,
        page: 2_000,
        now: t,
      }),
    );
    await warnIfLarge(this.ctx.storage, `Inbox DO ${this.ctx.id.toString()}`);
  }

  /** Record a change now (monotonic: never earlier than the last). */
  private touch(): void {
    this.sql.exec(
      "INSERT INTO changed (k, at) VALUES (1, ?) ON CONFLICT (k) DO UPDATE SET at = MAX(changed.at, excluded.at)",
      Date.now(),
    );
  }

  /** `list`, and when the inbox last changed (undefined: never), in one call. */
  listPage(q: Parameters<Inbox["list"]>[0]): {
    threads: Thread[];
    changedAt: number | undefined;
  } {
    return {
      threads: this.list(q),
      changedAt: this.sql
        .exec<{ at: number }>("SELECT at FROM changed")
        .toArray()[0]?.at,
    };
  }

  /** GitHub's list: unread unless `all`; newest first; page-numbered. Done threads never. */
  list(q: {
    all: boolean;
    participating: boolean;
    since: number | undefined;
    before: number | undefined;
    repo: string | undefined;
    perPage: number;
    page: number;
    notices?: boolean | undefined;
    reason?: string | undefined;
    /** A fine-grained token's repositories (events/slots.ts Scope): only their threads. */
    scope?: Scope;
  }): Thread[] {
    // GitHub's list has repository threads only; `notices` lists the account notices instead.
    const where = [
      "done = 0",
      q.notices === true ? "repo_name = ''" : "repo_name != ''",
    ];
    const args: (string | number)[] = [];
    if (!q.all) where.push("unread = 1");
    if (q.participating) {
      where.push("reason IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(PARTICIPATING));
    }
    if (q.since !== undefined) {
      where.push("updated_at >= ?");
      args.push(q.since);
    }
    if (q.before !== undefined) {
      where.push("updated_at < ?");
      args.push(q.before);
    }
    if (q.repo !== undefined) {
      where.push("repo_name = ?");
      args.push(q.repo);
    }
    if (q.reason !== undefined) {
      where.push("reason = ?");
      args.push(q.reason);
    }
    if (q.scope !== undefined) {
      const [w, wa] = inScope("repo_name", q.scope);
      where.push(w);
      args.push(...wa);
    }
    return this.sql
      .exec<Raw>(
        `SELECT ${COLS} FROM threads WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        ...args,
        q.perPage,
        (Math.max(1, q.page) - 1) * q.perPage,
      )
      .toArray()
      .map(threadOf);
  }

  get(id: number, scope?: Scope): Thread | undefined {
    const [w, wa] = inScope("repo_name", scope);
    const r = this.sql
      .exec<Raw>(
        `SELECT ${COLS} FROM threads WHERE id = ? AND done = 0 AND ${w}`,
        id,
        ...wa,
      )
      .toArray()[0];
    return r !== undefined ? threadOf(r) : undefined;
  }

  count(scope?: Scope): { unread: number } {
    const [w, wa] = inScope("repo_name", scope);
    return {
      unread: this.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM threads WHERE unread = 1 AND done = 0 AND ${w}`,
          ...wa,
        )
        .one().n,
    };
  }

  /**
   * Its owner has the subject `key` (a thread key, push/presence.ts threadKey) on screen: mark
   * its thread read and hold its pushes for a few minutes.
   */
  viewing(key: string): void {
    if (key.length > 1024) return;
    // Looking at it is reading it: its slot closes too (events/slots.ts).
    readSlotKeys(this.sql, [key.toLowerCase()]);
    if (markViewing(this.sql, key, Date.now())) this.touch();
  }

  /**
   * The agents' channel (events/slots.ts): what settled and wasn't acknowledged, as one delivery
   * leased for LEASE_MS, or null. With nothing ready it waits up to `waitS` (≤ WAIT_MAX_S) for a
   * slot to settle or a lease to lapse, in this one call. At most one subrequest: the first take
   * after a wake was said tells the wake queue the agent is listening (events/wake.ts).
   */
  async take(
    login: string,
    waitS: number,
    scope?: Scope,
  ): Promise<{ delivery: AgentDelivery | null }> {
    const deadline =
      Date.now() + Math.min(Math.max(waitS, 0), WAIT_MAX_S) * 1000;
    const generation = this.generation;
    // The agent is taking: no wake while it does (events/wake.ts).
    const begun = Date.now();
    const took = tookNow(this.sql, login, begun);
    if (took !== undefined) await this.sendWake(took);
    for (;;) {
      const t = Date.now();
      const ready = readyLines(this.sql, t, scope);
      if (ready.lines.length > 0) {
        const pairs = ready.lines
          .map((l): [string, string] => [l.thread, l.token])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify(pairs)),
        );
        const id = [...new Uint8Array(digest).slice(0, 8)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        // The session slept during the await: nothing goes to it.
        if (this.generation !== generation) return { delivery: null };
        // Looked again after the await: another take may have leased them meanwhile.
        const now = readyLines(this.sql, Date.now(), scope);
        if (
          now.lines.length === ready.lines.length &&
          now.lines.every((l, i) => l.token === ready.lines[i]?.token)
        ) {
          leaseLines(this.sql, id, now.lines, Date.now() + LEASE_MS);
          // Handed out, not yet acknowledged: if this session has gone, nothing acks it, so what
          // waits is judged for a wake once this take is a minute old (events/wake.ts).
          await retainBy(this.ctx.storage, "wake", begun + WAKE_AFTER_MS);
          return {
            delivery: {
              id,
              lease_s: LEASE_MS / 1000,
              lines: now.lines.map(({ key: _k, token: _t, ...line }) => line),
              more: now.more,
            },
          };
        }
        continue;
      }
      if (t >= deadline) return { delivery: null };
      const lapse = nextLeaseEnd(this.sql, t);
      const until = Math.min(deadline, lapse ?? deadline) - t;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(until, 0));
        this.waiters.add(wake);
      });
      // The runner said the session slept while this waited: it belonged to that session.
      if (this.generation !== generation) return { delivery: null };
    }
  }

  /** The agent took delivery `id` in: its slots still at the tokens it carried are delivered. */
  ack(id: string, scope?: Scope): { acked: true } {
    ackDelivery(this.sql, id, scope);
    return { acked: true };
  }

  /**
   * The recipient opened the subject itself (MCP issue or pull_request): its slot's `seen` moves
   * to `now`, nothing is pending, and its thread is read.
   */
  readSubject(key: string, scope?: Scope): boolean {
    // `repo|Type|n`: outside the caller's scope, nothing (and the route answers as for no thread).
    if (
      scope !== undefined &&
      !scope.includes((key.split("|")[0] ?? "").toLowerCase())
    )
      return false;
    return this.ctx.storage.transactionSync(() => {
      // The caller names the repository as it typed it: keys match without case.
      readSlot(this.sql, key);
      if (
        this.sql.exec(
          "UPDATE threads SET unread = 0, last_read_at = ? WHERE key = ? COLLATE NOCASE AND unread = 1 AND done = 0",
          Date.now(),
          key,
        ).rowsWritten > 0
      )
        this.touch();
      return true;
    });
  }

  /** How much reached this principal in the last `hours` hours (events/stats.ts), for an admin. */
  stats(hours: number): StatsHour[] {
    return readStats(this.sql, hours, Date.now());
  }

  /** Read: the thread, and its slot's `seen` moves to `now` (events/slots.ts). */
  markRead(id: number, scope?: Scope): boolean {
    const [w, wa] = inScope("repo_name", scope);
    readSlots(this.sql, `id = ? AND done = 0 AND ${w}`, id, ...wa);
    const ok =
      this.sql.exec(
        `UPDATE threads SET unread = 0, last_read_at = ? WHERE id = ? AND done = 0 AND ${w}`,
        Date.now(),
        id,
        ...wa,
      ).rowsWritten > 0;
    if (ok) this.touch();
    return ok;
  }

  /** Mark everything updated up to `lastReadAt` read (optionally in one repository). */
  markAllRead(
    lastReadAt: number,
    repo: string | undefined,
    scope?: Scope,
  ): number {
    const [w, wa] = inScope("repo_name", scope);
    const where = `unread = 1 AND updated_at <= ? ${repo !== undefined ? "AND repo_name = ?" : ""} AND ${w}`;
    const args = [lastReadAt, ...(repo !== undefined ? [repo] : []), ...wa];
    readSlots(this.sql, where, ...args);
    const n = this.sql.exec(
      `UPDATE threads SET unread = 0, last_read_at = ? WHERE ${where}`,
      Date.now(),
      ...args,
    ).rowsWritten;
    if (n > 0) this.touch();
    return n;
  }

  done(id: number, scope?: Scope): boolean {
    const [w, wa] = inScope("repo_name", scope);
    readSlots(this.sql, `id = ? AND ${w}`, id, ...wa);
    const ok =
      this.sql.exec(
        `UPDATE threads SET done = 1, unread = 0 WHERE id = ? AND ${w}`,
        id,
        ...wa,
      ).rowsWritten > 0;
    if (ok) this.touch();
    return ok;
  }
}
