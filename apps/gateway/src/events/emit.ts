// Events and the outbox (program repository, projects/platform/MODEL.md §5).
//
// Every Repo DO state change appends a `RepoEvent` with `emit(sql, ev)` inside the transaction
// that made the change; an organization's Account DO does the same for membership and teams
// (`setOrgIdentity` once, then `emit`; its envelopes have `repo: null` and `organization`). After the transaction, `Outbox.flush()` sends what is unsent to the
// `events` queue with one `sendBatch` (at most 100 messages, under 256 KB), marks it sent, and
// an alarm retries anything left. Delivery is at least once: every consumer is idempotent on `id`.
// The outbox isn't a record: sent events go after 7 days (`pruneOutbox`, from the alarm).

import { prunePrefix, retain, retainBy } from "../retention";
import { type Involved, itemOf } from "../search/involve";

/** GitHub's account type, plus `kind` (ours: agent, human or admin) for today's feed. */
export interface EventActor {
  id: number;
  login: string;
  type: "User" | "Bot";
  kind?: string;
}

export interface NotifySpec {
  subject: { type: "Issue" | "PullRequest" | "Commit" | "Release" | "CheckSuite" | "Discussion"; number?: number; title: string; url: string };
  participants: {
    login: string;
    reason: "author" | "assign" | "comment" | "mention" | "review_requested" | "team_mention" | "state_change" | "ci_activity" | "manual" | "delegated";
    /** Notify this participant even when they are the event's actor (ci_activity: your run failed). */
    self?: boolean;
  }[];
}

export interface RepoRef {
  id: number;
  full_name: string;
  visibility: "private" | "public";
}

/** The envelope every queue carries (MODEL.md §5). */
export interface RepoEvent {
  seq: number;
  id: string;
  repo: RepoRef;
  type: string;
  action: string | null;
  actor: EventActor;
  at: string;
  payload: Record<string, unknown>;
  notify?: NotifySpec;
  /** The issue or pull request's snapshot as the event is sent, for involvement search (search/involve.ts); beside notify, never in payload. */
  involved?: Involved;
}

/** What a Repo DO emits; the outbox fills in seq, id, repo and time. */
export interface NewEvent {
  type: string;
  action?: string | null;
  actor: EventActor;
  payload: Record<string, unknown>;
  notify?: NotifySpec;
  at?: number;
}

/**
 * The repository's own state for the cross-repository index: its summary and changed reviews,
 * sent with the events (type `githost.state`; the router gives it to `index` only). `v` orders
 * them per repository, so a late one never overwrites a newer one.
 */
export interface StateMessage {
  type: "githost.state";
  id: string;
  repo: RepoRef;
  v: number;
  summary: unknown | null;
  reviews: { id: number; kind: string; state: string; updated_at: number; data: unknown }[];
  /** For the Registry's repository search (registry.ts repo_facts): present only when it changed, or pushed_at moved an hour. */
  registry?: RepoFacts;
}

/** pushed_at reaches the Registry only when it moves this far (S2: ≤1 write per repository per hour). */
export const PUSHED_AT_STEP_MS = 3_600_000;

/** What repository search shows of a repository, as its Repo DO last sent it to the Registry. */
export interface RepoFacts {
  description: string | null;
  default_branch: string | null;
  pushed_at: number | null;
}

/** An organization, as org events (from its Account DO) name it. */
export interface OrgRef {
  id: number;
  login: string;
}

/**
 * An event from an organization's Account DO (membership, teams, base role): the same
 * envelope with `repo: null` and `organization`. The router gives these to `index` only.
 */
export type OrgEvent = Omit<RepoEvent, "repo" | "notify"> & { repo: null; organization: OrgRef };

export type QueueBody = RepoEvent | OrgEvent | StateMessage;

/** A repository's event (not an org event, not a state message). */
export const isRepoEvent = (b: QueueBody): b is RepoEvent => b.type !== "githost.state" && (b as RepoEvent).repo !== null;
export const isOrgEvent = (b: QueueBody): b is OrgEvent => b.type !== "githost.state" && (b as OrgEvent).repo === null;

/** Queue limits: a message is at most 128 KB, a sendBatch at most 100 messages and 256 KB. */
export const MAX_MESSAGE = 120_000;
export const MAX_BATCH_BYTES = 240_000;
export const MAX_BATCH_MESSAGES = 100;

const enc = new TextEncoder();
export const byteSize = (v: unknown) => enc.encode(JSON.stringify(v)).length;

export const actorOf = (login: string, kind: string, id = 0): EventActor => ({
  id,
  login,
  type: kind === "agent" ? "Bot" : "User",
  kind,
});

// Frozen: version 1 of the Repo and Account DOs' migrations (repo/schema.ts, accounts/account.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/UPGRADING.md).
/** Create the event and meta tables (idempotent); call from the Repo DO's constructor. */
export function ensureEventTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repo_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      action TEXT,
      actor TEXT NOT NULL,
      at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      notify TEXT,
      sent INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS repo_events_unsent ON repo_events(sent, seq);
  `);
}

const getMeta = (sql: SqlStorage, k: string) => sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
const setMeta = (sql: SqlStorage, k: string, v: string) => sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);

/** The repository this DO holds, as events name it. Set once it is known (creation, first write). */
// The envelope's name is `owner/name` (meta `full_name`); meta `name` is the Repo DO's handle
// (`<name>` for acceptance repositories), which older DOs have alone.
export function setRepoIdentity(sql: SqlStorage, r: Partial<RepoRef> & { full_name: string }): void {
  setMeta(sql, "full_name", r.full_name);
  if (r.id !== undefined) setMeta(sql, "repo_id", String(r.id));
  if (r.visibility) setMeta(sql, "visibility", r.visibility);
}

export function repoIdentity(sql: SqlStorage): RepoRef | null {
  const named = getMeta(sql, "full_name") ?? getMeta(sql, "name");
  if (!named) return null;
  const full_name = named.includes("/") ? named : `acceptance/${named}`;
  return {
    id: Number(getMeta(sql, "repo_id") ?? 0),
    full_name,
    visibility: (getMeta(sql, "visibility") as RepoRef["visibility"]) ?? "private",
  };
}

/** The name the index, `/api/*` and the UI use: `<name>` for acceptance repositories. */
export const handleOf = (fullName: string): string => (fullName.toLowerCase().startsWith("acceptance/") ? fullName.slice("acceptance/".length) : fullName);

/** The organization an Account DO's events come from (instead of a repository). Set once. */
export function setOrgIdentity(sql: SqlStorage, o: OrgRef): void {
  setMeta(sql, "org_id", String(o.id));
  setMeta(sql, "org_login", o.login);
}

export function orgIdentity(sql: SqlStorage): OrgRef | null {
  const login = getMeta(sql, "org_login");
  return login ? { id: Number(getMeta(sql, "org_id") ?? 0), login } : null;
}

/** Where this DO's events come from: a repository, or an organization. */
type Source = { repo: RepoRef } | { org: OrgRef };
const sourceOf = (sql: SqlStorage): Source | null => {
  const repo = repoIdentity(sql);
  if (repo) return { repo };
  const org = orgIdentity(sql);
  return org ? { org } : null;
};

/** Mark the index's view of this repository stale: the next flush sends a state message. */
export function touchState(sql: SqlStorage): void {
  setMeta(sql, "state_dirty", String(Number(getMeta(sql, "state_dirty") ?? 0) + 1));
}

/** Append an event. Call inside the transaction that made the change. Returns its seq. */
export function emit(sql: SqlStorage, ev: NewEvent): number {
  sql.exec(
    "INSERT INTO repo_events (type, action, actor, at, payload, notify) VALUES (?, ?, ?, ?, ?, ?)",
    ev.type,
    ev.action ?? null,
    JSON.stringify(ev.actor),
    ev.at ?? Date.now(),
    JSON.stringify(ev.payload),
    ev.notify ? JSON.stringify(ev.notify) : null,
  );
  touchState(sql);
  return sql.exec<{ s: number }>("SELECT last_insert_rowid() AS s").one().s;
}

type Row = { seq: number; type: string; action: string | null; actor: string; at: number; payload: string; notify: string | null };

const eventId = (src: Source, seq: number) => ("repo" in src ? `${src.repo.id || src.repo.full_name}:${seq}` : `org:${src.org.id || src.org.login}:${seq}`);

function envelope(src: Source, r: Row): RepoEvent | OrgEvent {
  if ("org" in src)
    return { seq: r.seq, id: eventId(src, r.seq), repo: null, organization: src.org, type: r.type, action: r.action, actor: JSON.parse(r.actor), at: new Date(r.at).toISOString(), payload: JSON.parse(r.payload) };
  const ev: RepoEvent = {
    seq: r.seq,
    id: eventId(src, r.seq),
    repo: src.repo,
    type: r.type,
    action: r.action,
    actor: JSON.parse(r.actor),
    at: new Date(r.at).toISOString(),
    payload: JSON.parse(r.payload),
  };
  if (r.notify) ev.notify = JSON.parse(r.notify);
  return ev;
}

/** One stored event as the envelope, payload untruncated (consumers re-fetch truncated ones). */
export function storedEvent(sql: SqlStorage, seq: number): RepoEvent | null {
  const repo = repoIdentity(sql);
  const r = sql.exec<Row>("SELECT seq, type, action, actor, at, payload, notify FROM repo_events WHERE seq = ?", seq).toArray()[0];
  return repo && r ? (envelope({ repo }, r) as RepoEvent) : null;
}

/** Fit an envelope in one queue message: past the cap the payload is `{truncated: true}`. */
function fit(ev: RepoEvent | OrgEvent): RepoEvent | OrgEvent {
  if (byteSize(ev) <= MAX_MESSAGE) return ev;
  // The snapshot goes first (the item's next event carries a new one), then the payload, then notify.
  if ("involved" in ev && ev.involved) {
    const { involved: _i, ...rest } = ev;
    if (byteSize(rest) <= MAX_MESSAGE) return rest;
    ev = rest;
  }
  const small = { ...ev, payload: { truncated: true } } as RepoEvent | OrgEvent;
  if ("notify" in small && small.notify && byteSize(small) > MAX_MESSAGE) delete small.notify;
  return small;
}

/** How long a sent event stays in the outbox: the queue's redelivery horizon (PRODUCT.md "How long githost keeps things"). */
export const OUTBOX_KEEP_MS = 7 * 86_400_000;
/** Rows one prune pass deletes at most: one alarm's bounded page. */
export const PRUNE_PAGE = 2_000;

/**
 * Delete one page of sent events older than OUTBOX_KEEP_MS by their own `at`, oldest first. The
 * page is a prefix in seq order that stops at the first event still inside the window, so a late
 * `at` never lets a younger event go first. Unsent events are never deleted, and neither is the newest event:
 * MAX(seq) is how a wiped or restored repository continues its sequence (Repo DO deleteRepo,
 * repo/export.ts). The highest seq deleted is kept in meta `events_pruned_through`, so a reader
 * whose cursor falls behind it knows it missed events (issues/search.ts). Returns when to come
 * back: `now` while more are due, the time the oldest kept sent event comes due, or null.
 */
export function pruneOutbox(sql: SqlStorage, now: number): number | null {
  const top = sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events").one().s ?? 0;
  const { through, next } = prunePrefix(sql, {
    table: "repo_events", key: "seq", time: "at", where: "sent = 1", keepAbove: top,
    cutoff: now - OUTBOX_KEEP_MS, keepMs: OUTBOX_KEEP_MS, page: PRUNE_PAGE, now,
  });
  if (through > prunedThrough(sql)) setMeta(sql, "events_pruned_through", String(through));
  return next;
}

/** The highest event seq the outbox has deleted (0 for none): a cursor below it has a gap. */
export function prunedThrough(sql: SqlStorage): number {
  return Number(getMeta(sql, "events_pruned_through") ?? 0);
}

export interface OutboxHost {
  sql: SqlStorage;
  queue: Queue | undefined;
  storage: DurableObjectStorage;
  /** The repository's summary and changed reviews for the index, or null for none (Account DOs). */
  state(): { summary: unknown; reviews: StateMessage["reviews"]; registry?: RepoFacts; clear: (sent: number[]) => boolean } | null;
  /** Snapshots of the issues and pull requests a batch's events are about (Repo DOs; search/involve.ts). */
  involved?(numbers: number[]): Involved[];
}

/**
 * A DO's outbox (Repo DOs; Account DOs pass `state: () => null`). `flush()` is what a request awaits after its transaction: it coalesces
 * concurrent callers, so a request's events are queued before it answers, with one sendBatch.
 */
export class Outbox {
  private running: Promise<void> | null = null;
  private again = false;

  constructor(private readonly h: OutboxHost) {}

  flush(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        let rounds = 0;
        do {
          this.again = false;
          const more = await this.once();
          if (more) {
            // Bounded per invocation: the rest goes out from the alarm.
            await this.h.storage.setAlarm(Date.now());
            break;
          }
        } while (this.again && ++rounds < 3);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** One prune pass (pruneOutbox) if it's due, from the DO's alarm (src/retention.ts). */
  prune(now = Date.now()): Promise<void> {
    return retain(this.h.storage, "outbox", now, (t) => pruneOutbox(this.h.sql, t));
  }

  /** Send one batch. True if unsent events remain. */
  private async once(): Promise<boolean> {
    const { sql, queue } = this.h;
    const src = sourceOf(sql);
    if (!src || !queue) return false;
    const rows = sql
      .exec<Row>("SELECT seq, type, action, actor, at, payload, notify FROM repo_events WHERE sent = 0 ORDER BY seq LIMIT ?", MAX_BATCH_MESSAGES - 1)
      .toArray();
    const dirtyMark = getMeta(sql, "state_dirty") ?? "0";
    const dirty = dirtyMark !== "0";
    if (!rows.length && !dirty) return false;
    const bodies: QueueBody[] = [];
    let bytes = 0;
    let sentThrough = 0;
    // Each issue or pull request's snapshot once per batch, as it is now (search/involve.ts).
    const items = new Map<number, Involved>();
    if (this.h.involved && "repo" in src) {
      const nums = [...new Set(rows.map((r) => (r.notify ? itemOf({ type: r.type, notify: JSON.parse(r.notify) }) : null)).filter((n): n is number => n !== null))];
      for (const it of this.h.involved(nums)) items.set(it.number, it);
    }
    for (const r of rows) {
      const base = envelope(src, r);
      const num = "notify" in base ? itemOf(base) : null;
      const ev = fit(num !== null && items.has(num) ? { ...(base as RepoEvent), involved: items.get(num) } : base);
      const n = byteSize(ev);
      if (bytes + n > MAX_BATCH_BYTES) break;
      bodies.push(ev);
      bytes += n;
      sentThrough = r.seq;
    }
    const more = sentThrough !== (rows[rows.length - 1]?.seq ?? 0) || rows.length === MAX_BATCH_MESSAGES - 1;
    let st: ReturnType<OutboxHost["state"]> = null;
    const sentReviews: number[] = [];
    if (dirty && "org" in src) setMeta(sql, "state_dirty", "0"); // org events carry no state
    if (dirty && "repo" in src) {
      const repo = src.repo;
      st = this.h.state();
      if (st) {
        const v = Number(getMeta(sql, "state_v") ?? 0) + 1;
        const msg: StateMessage = { type: "githost.state", id: `${eventId(src, sentThrough)}:state:${v}`, repo, v, summary: st.summary, reviews: [], ...(st.registry ? { registry: st.registry } : {}) };
        // Reviews go in as long as the message stays under the cap; the rest stay dirty.
        let size = byteSize(msg);
        const room = Math.min(MAX_MESSAGE, MAX_BATCH_BYTES - bytes);
        for (const rv of st.reviews) {
          const n = byteSize(rv) + 1;
          if (size + n > room) break;
          msg.reviews.push(rv);
          sentReviews.push(rv.id);
          size += n;
        }
        if (size <= room) {
          bodies.push(msg);
          setMeta(sql, "state_v", String(v));
        } else st = null;
      }
    }
    if (!bodies.length) return false;
    try {
      await queue.sendBatch(bodies.map((body) => ({ body, contentType: "json" as const })));
    } catch (e) {
      console.error(`outbox: sendBatch failed: ${(e as Error).message}`);
      await this.h.storage.setAlarm(Date.now() + 2000);
      return false;
    }
    if (sentThrough) {
      sql.exec("UPDATE repo_events SET sent = 1 WHERE sent = 0 AND seq <= ?", sentThrough);
      // The alarm comes back when these are due to go, unless a prune pass is due sooner.
      await retainBy(this.h.storage, "outbox", Date.now() + OUTBOX_KEEP_MS);
    }
    if (st) {
      // Reviews changed since the snapshot stay dirty; so does the mark if anything emitted since.
      const remaining = st.clear(sentReviews);
      if (remaining) return true;
      sql.exec("UPDATE meta SET v = '0' WHERE k = 'state_dirty' AND v = ?", dirtyMark);
    }
    return more;
  }
}
