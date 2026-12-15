// Events and the outbox (program repository, projects/platform/MODEL.md §5).
//
// Every Repo DO state change appends a `RepoEvent` with `emit(sql, ev)` inside the transaction
// that made the change; an organization's Account DO does the same for membership and teams
// (`setOrgIdentity` once, then `emit`; its envelopes have `repo: null` and `organization`). After the transaction, `Outbox.flush()` sends what is unsent to the
// `events` queue with one `sendBatch` (at most 100 messages, under 256 KB), marks it sent, and
// an alarm retries anything left. Delivery is at least once: every consumer is idempotent on `id`.
// The outbox isn't a record: sent events go after 7 days (`pruneOutbox`, from the alarm), except
// that a repository keeps its newest REPO_EVENTS_MAX for up to 90 days (GET /repos/:o/:r/events).

import type {
  DurableObjectStorage,
  Queue,
  SqlStorage,
} from "@cloudflare/workers-types";
import { alarmBy, prunePrefix, retain, retainBy } from "../retention";
import { NOT_IN_FEED } from "./feed";
import type { InvolveMessage } from "../search/involve";
import type { JsonObject } from "../json";
import { type Involved, itemOf } from "../search/involve";

/** GitHub's account type, plus `kind` (ours: agent, human or admin) for today's feed. */
export interface EventActor {
  /** The account's id; null for none (anonymous, the site administrator's token, a job, or not known). Events stored before ids were nullable say 0: read them through `actorId`. */
  id: number | null;
  login: string;
  type: "User" | "Bot";
  kind?: string | undefined;
}

// A type alias, not an interface: a feed row carries it as JSON (events/feed.ts feedRow), and only
// an alias's fields satisfy JsonObject's index signature.
export type NotifySpec = {
  // "AccountNotice": githost's, about the account itself (a plan's warning, billing), with no
  // repository; it never appears in GitHub's notifications list (events/notifications.ts).
  subject: {
    type:
      | "Issue"
      | "PullRequest"
      | "Commit"
      | "Release"
      | "CheckSuite"
      | "Discussion"
      // An issue file (the record pass, repo/record.ts): its thread is keyed by `path`.
      | "File"
      | "AccountNotice"
      // An agent's live session (runners/sessions-routes.ts setGoal): its goal set anew. No
      // repository; only the agent's own channel offers it (events/slots.ts NO_REPO).
      | "Session"
      // A message from one account to another (events/messages.ts). No repository; each is its
      // own thread, keyed by `id`.
      | "Message"
      | "RepositoryInvitation"
      | "OrganizationInvitation"
      // A push hook's notice (pushhooks/pushed.ts): its thread is keyed by `path`, the hook's name
      // and its key, so a hook firing on every push holds one line per recipient and key.
      | "Hook";
    number?: number | undefined;
    /** A File subject's path in the repository (issues/<slug>.md). */
    path?: string | undefined;
    /** A Message subject's id: its thread is keyed by it, so no message supersedes another. */
    id?: string | undefined;
    title: string;
    url: string;
  };
  participants: {
    login: string;
    reason:
      | "author"
      | "assign"
      | "comment"
      | "mention"
      | "review_requested"
      | "team_mention"
      | "state_change"
      | "ci_activity"
      | "manual"
      | "delegated"
      | "account"
      | "invitation"
      | "subscribed"
      | "watch"
      // A rule the repository's people wrote (a `pushed` hook's $.notify), not a person: facet
      // `said:<hook>`, what it said (events/slots.ts).
      | "hook"
      // The record pass's (events/slots.ts): your card is now the top of your column, facet `top`
      // 0/1; and a goal you set was closed, for you to confirm, facet `state` open/closed.
      | "next"
      | "goal_closed"
      // A decision file's `for:` names you (facet `asked` 1/0), or its text changed while it does.
      | "decision"
      // An agent's session's goal set anew or cleared (facet `goal`): told to the agent alone.
      | "goal"
      // A message to you (facet `message`, its text): events/messages.ts.
      | "message"
      // An agent's budget spent (told to its supervisor) or funded again (told to it): events/budget.ts.
      | "budget";
    /** Notify this participant even when they are the event's actor (ci_activity: your run failed). */
    self?: boolean | undefined;
    /** This participant's own subject, and so its own thread (collab.overlap: each side is told
     *  about the other branch); the event's `subject` otherwise. */
    subject?: NotifySpec["subject"] | undefined;
    /** A watch's match (reason `watch`, watches/store.ts): its own thread, which the Inbox widens
     *  while unread rather than ringing again. */
    watch?: WatchMatch | undefined;
    /** This participant's own state in the subject (events/slots.ts): {assigned: "1"} for an assignee. */
    state?: FacetChange | undefined;
    /**
     * How a mentioned agent hears this, as its commenter chose and collab judged (issues/reach.ts):
     * `now` interrupts a working agent or wakes an asleep one; `send` is read at its next pause and
     * never wakes it. Absent: no choice was made, and the default for the agent's state applies.
     */
    reach?: "now" | "send" | undefined;
  }[];
  /** The subject's state for everyone told (events/slots.ts): a comment count, the issue's fields' digest. */
  state?: FacetChange | undefined;
  /** The actor's own facets, when it changed its own part (unassigned itself): carried by its look. */
  look?: FacetChange | undefined;
  /**
   * A further slice of an event's participants (`githost.notify_part`, emit): the event itself
   * carries the first, and the actor's look; a part tells only its own participants.
   */
  part?: boolean | undefined;
};

/** Facets of a subject's state (events/slots.ts) after an event, and before it where the emitter knows. */
export type FacetChange = {
  now: Record<string, string>;
  was: Record<string, string>;
};

/** What a watch's notification covers: its id, the ref, the range, and the paths it matched (≤ 5 named, `total` in all). */
export type WatchMatch = {
  id: string;
  ref: string;
  before: string;
  after: string;
  paths: string[];
  total: number;
};

export interface RepoRef {
  /** Absent from DOs made before ids were stored: the name stands in where an id is wanted. */
  id: number | undefined;
  full_name: string;
  visibility: "private" | "public";
  /** Its tenant's id (program reads.md "Tenants"): the owner's root account. Absent from DOs made before tenants; consumers then ask the directory. */
  tenant?: number | undefined;
  /** Its owner's type as GitHub's repository object gives it (repo/access.ts: a Bot's reads as a User's). Absent from envelopes sent before it was carried. */
  owner_type?: "User" | "Organization" | undefined;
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
  /** JSON (stored as text, and Serializable across DO RPC: Repo.event). */
  payload: JsonObject;
  notify?: NotifySpec | undefined;
  /** The issue or pull request's snapshot as the event is sent, for involvement search (search/involve.ts); beside notify, never in payload. */
  involved?: Involved | undefined;
}

/** What a Repo DO emits; the outbox fills in seq, id, repo and time. */
export interface NewEvent {
  type: string;
  action?: string | null | undefined;
  actor: EventActor;
  payload: Record<string, unknown>;
  notify?: NotifySpec | undefined;
  at?: number | undefined;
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
  summary: unknown;
  reviews: {
    id: number;
    kind: string;
    state: string;
    updated_at: number;
    data: unknown;
  }[];
  /** For the directory's repository search (directory/facts-d1.ts repo_facts): present only when it changed, or pushed_at moved an hour. */
  registry?: RepoFacts | undefined;
}

/** pushed_at reaches the directory only when it moves this far (S2: ≤1 write per repository per hour). */
export const PUSHED_AT_STEP_MS = 3_600_000;

/** What repository search shows of a repository, as its Repo DO last sent it to the directory. */
export interface RepoFacts {
  description: string | null;
  default_branch: string | null;
  pushed_at: number | null;
}

/** An organization, as org events (from its Account DO) name it. */
export interface OrgRef {
  /** Absent from Account DOs made before ids were stored. */
  id: number | undefined;
  login: string;
  /** The account's tenant: its own id, or a Bot's owner's. Absent from DOs made before tenants. */
  tenant?: number | undefined;
  /** The account's type ("Organization", "User", "Bot"): an org's own events say so. Absent from envelopes sent before it was carried. */
  type?: string | undefined;
}

/**
 * An event from an organization's Account DO (membership, teams, base role): the same
 * envelope with `repo: null` and `organization`. The router gives these to `index` only.
 */
export type OrgEvent = Omit<RepoEvent, "repo" | "notify"> & {
  repo: null;
  organization: OrgRef;
};

export type QueueBody = RepoEvent | OrgEvent | StateMessage;

/**
 * What the notify queue carries: the router's envelopes, a Repo DO's involvement messages
 * (search/involve.ts), and an event the notify consumer delivered in part, which goes on after
 * `resume_after`, the last recipient key it delivered (events/notify.ts: past a page's
 * PER_EVENT people or a team's TEAM_MEMBERS, or past MAX_SENDS).
 */
export type NotifyMessage = (QueueBody | InvolveMessage) & {
  resume_after?: string | undefined;
};

/**
 * A repository's event (not an org event, not a state message). An org event's `repo` is null on
 * the wire, so the two are told apart by it; the cast is to the union, never to one side, so the
 * comparison stays one TypeScript can check.
 */
export const isRepoEvent = (b: QueueBody): b is RepoEvent =>
  b.type !== "githost.state" && (b as RepoEvent | OrgEvent).repo !== null;
export const isOrgEvent = (b: QueueBody): b is OrgEvent =>
  b.type !== "githost.state" && (b as RepoEvent | OrgEvent).repo === null;

/** Queue limits: a message is at most 128 KB, a sendBatch at most 100 messages and 256 KB. */
export const MAX_MESSAGE = 120_000;
export const MAX_BATCH_BYTES = 240_000;
export const MAX_BATCH_MESSAGES = 100;

const enc = new TextEncoder();
export const byteSize = (v: unknown) => enc.encode(JSON.stringify(v)).length;

/**
 * An event actor's account id, null for none. The one place an id of 0 still means none: events
 * stored or queued before ids were nullable (feeds keep them) say 0 for "no account".
 */
export const actorId = (a: EventActor): number | null =>
  a.id === null || a.id === 0 ? null : a.id;

export const actorOf = (
  login: string,
  kind: string,
  id: number | null = null,
): EventActor => ({
  id,
  login,
  type: kind === "agent" ? "Bot" : "User",
  kind,
});

// Frozen: version 1 of the Repo and Account DOs' migrations (repo/schema.ts, accounts/account.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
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

const getMeta = (sql: SqlStorage, k: string): string | undefined =>
  sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
/** A meta value that holds a number, if it's set. */
const metaNumber = (sql: SqlStorage, k: string): number | undefined => {
  const v = getMeta(sql, k);
  return v === undefined ? undefined : Number(v);
};
const setMeta = (sql: SqlStorage, k: string, v: string) =>
  sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);

/** The repository this DO holds, as events name it. Set once it is known (creation, first write). */
// The envelope's name is `owner/name` (meta `full_name`); meta `name` is the Repo DO's handle
// (`<name>` for acceptance repositories), which older DOs have alone.
export function setRepoIdentity(
  sql: SqlStorage,
  r: Partial<RepoRef> & { full_name: string },
): void {
  setMeta(sql, "full_name", r.full_name);
  if (r.id !== undefined) setMeta(sql, "repo_id", String(r.id));
  if (r.visibility !== undefined) setMeta(sql, "visibility", r.visibility);
  if (r.tenant !== undefined) setMeta(sql, "tenant_id", String(r.tenant));
}

/** The repository's owner type from its access row (repo/access.ts), as REST's repository object gives it; undefined in a DO without one. */
export function ownerTypeOf(sql: SqlStorage): RepoRef["owner_type"] {
  const has = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'access_meta'",
    )
    .one().n;
  if (has === 0) return undefined;
  const r = sql
    .exec<{ t: string }>("SELECT owner_type AS t FROM access_meta LIMIT 1")
    .toArray()[0];
  if (r === undefined) return undefined;
  return r.t === "Organization" ? "Organization" : "User";
}

/** The repository's identity, once it is known (undefined before: a DO not yet created). */
export function repoIdentity(sql: SqlStorage): RepoRef | undefined {
  const named = getMeta(sql, "full_name") ?? getMeta(sql, "name");
  if (named === undefined) return undefined;
  const full_name = named.includes("/") ? named : `acceptance/${named}`;
  const tenant = metaNumber(sql, "tenant_id");
  const owner_type = ownerTypeOf(sql);
  return {
    id: metaNumber(sql, "repo_id"),
    full_name,
    visibility:
      (getMeta(sql, "visibility") as RepoRef["visibility"] | undefined) ??
      "private",
    ...(tenant !== undefined ? { tenant } : {}),
    ...(owner_type !== undefined ? { owner_type } : {}),
  };
}

/** The name the index, `/api/*` and the UI use: `<name>` for acceptance repositories. */
export const handleOf = (fullName: string): string =>
  fullName.toLowerCase().startsWith("acceptance/")
    ? fullName.slice("acceptance/".length)
    : fullName;

/** The organization an Account DO's events come from (instead of a repository). Set once. */
export function setOrgIdentity(sql: SqlStorage, o: OrgRef): void {
  if (o.id !== undefined) setMeta(sql, "org_id", String(o.id));
  setMeta(sql, "org_login", o.login);
  if (o.tenant !== undefined) setMeta(sql, "org_tenant", String(o.tenant));
  if (o.type !== undefined) setMeta(sql, "org_type", o.type);
}

/** The organization this Account DO speaks for, once set (undefined for a person's account). */
export function orgIdentity(sql: SqlStorage): OrgRef | undefined {
  const login = getMeta(sql, "org_login");
  if (login === undefined) return undefined;
  const tenant = metaNumber(sql, "org_tenant");
  const type = getMeta(sql, "org_type");
  return {
    id: metaNumber(sql, "org_id"),
    login,
    ...(tenant !== undefined ? { tenant } : {}),
    ...(type !== undefined ? { type } : {}),
  };
}

/** Where this DO's events come from: a repository, or an organization. */
type Source = { repo: RepoRef } | { org: OrgRef };
const sourceOf = (sql: SqlStorage): Source | undefined => {
  const repo = repoIdentity(sql);
  if (repo !== undefined) return { repo };
  const org = orgIdentity(sql);
  return org !== undefined ? { org } : undefined;
};

/** Mark the index's view of this repository stale: the next flush sends a state message. */
export function touchState(sql: SqlStorage): void {
  setMeta(
    sql,
    "state_dirty",
    String((metaNumber(sql, "state_dirty") ?? 0) + 1),
  );
}

/** Append an event. Call inside the transaction that made the change. Returns its seq. */
export function emit(sql: SqlStorage, ev: NewEvent): number {
  const at = ev.at ?? Date.now();
  const [first, ...rest] =
    ev.notify !== undefined ? notifyParts(ev.notify) : [undefined];
  const insert = (
    type: string,
    action: string | null,
    payload: JsonObject,
    notify: NotifySpec | undefined,
  ) => {
    sql.exec(
      "INSERT INTO repo_events (type, action, actor, at, payload, notify) VALUES (?, ?, ?, ?, ?, ?)",
      type,
      action,
      JSON.stringify(ev.actor),
      at,
      JSON.stringify(payload),
      notify !== undefined ? JSON.stringify(notify) : null,
    );
    return sql.exec<{ s: number }>("SELECT last_insert_rowid() AS s").one().s;
  };
  const seq = insert(
    ev.type,
    ev.action ?? null,
    ev.payload as JsonObject,
    first,
  );
  // The participants past one message's room, each slice an event of its own that only notify
  // reads (events/queue.ts ROUTES; never in the feed or webhooks): everyone named is told.
  rest.forEach((n, i) =>
    insert(
      NOTIFY_PART,
      ev.type,
      { of: seq, part: i + 2, parts: rest.length + 1 },
      n,
    ),
  );
  touchState(sql);
  return seq;
}

/** An event's further slice of participants (emit, notifyParts): notify's alone. */
export const NOTIFY_PART = "githost.notify_part";
/**
 * The most a notify spec takes of one envelope (MAX_MESSAGE): the rest is the event's payload,
 * which fit() truncates first, and the envelope's own fields.
 */
export const NOTIFY_ROOM = 64_000;

/**
 * `n` as specs of at most NOTIFY_ROOM bytes each, participants in order and split between them:
 * one, `n` itself, when it fits. The first keeps the actor's look; the others are parts.
 */
export function notifyParts(n: NotifySpec): NotifySpec[] {
  if (byteSize(n) <= NOTIFY_ROOM) return [n];
  const { look: _l, ...rest } = n;
  const base = byteSize({ ...rest, participants: [], part: true });
  const out: NotifySpec[] = [];
  let slice: NotifySpec["participants"] = [];
  let size = base;
  for (const p of n.participants) {
    const k = byteSize(p) + 1;
    if (slice.length > 0 && size + k > NOTIFY_ROOM) {
      out.push({ ...rest, participants: slice });
      slice = [];
      size = base;
    }
    slice.push(p);
    size += k;
  }
  out.push({ ...rest, participants: slice });
  return out.map((s, i) =>
    i === 0
      ? { ...s, ...(n.look !== undefined ? { look: n.look } : {}) }
      : { ...s, part: true },
  );
}

type Row = {
  seq: number;
  type: string;
  action: string | null;
  actor: string;
  at: number;
  payload: string;
  notify: string | null;
};

// A row's JSON columns hold what `emit` wrote from typed values, so each reads back as its type.
const rowActor = (r: Row) => JSON.parse(r.actor) as EventActor;
const rowPayload = (r: Row) => JSON.parse(r.payload) as JsonObject;
const rowNotify = (text: string) => JSON.parse(text) as NotifySpec;

// A DO from before ids were stored has none: its name stands in.
const eventId = (src: Source, seq: number) =>
  "repo" in src
    ? `${src.repo.id ?? src.repo.full_name}:${seq}`
    : `org:${src.org.id ?? src.org.login}:${seq}`;

function envelope(src: Source, r: Row): RepoEvent | OrgEvent {
  if ("org" in src)
    return {
      seq: r.seq,
      id: eventId(src, r.seq),
      repo: null,
      organization: src.org,
      type: r.type,
      action: r.action,
      actor: rowActor(r),
      at: new Date(r.at).toISOString(),
      payload: rowPayload(r),
    };
  const ev: RepoEvent = {
    seq: r.seq,
    id: eventId(src, r.seq),
    repo: src.repo,
    type: r.type,
    action: r.action,
    actor: rowActor(r),
    at: new Date(r.at).toISOString(),
    payload: rowPayload(r),
  };
  if (r.notify !== null) ev.notify = rowNotify(r.notify);
  return ev;
}

/** One stored event as the envelope, payload untruncated (consumers re-fetch truncated ones). */
export function storedEvent(
  sql: SqlStorage,
  seq: number,
): RepoEvent | undefined {
  const repo = repoIdentity(sql);
  const r = sql
    .exec<Row>(
      "SELECT seq, type, action, actor, at, payload, notify FROM repo_events WHERE seq = ?",
      seq,
    )
    .toArray()[0];
  return repo !== undefined && r !== undefined
    ? (envelope({ repo }, r) as RepoEvent)
    : undefined;
}

/** How far back GitHub's repository events API reaches, and how many it returns at most. */
export const REPO_EVENTS_MS = 90 * 86_400_000;
export const REPO_EVENTS_MAX = 300;

/**
 * A page of the repository's own recent events, newest first, payloads whole (GET
 * /repos/:o/:r/events reads them here, as GitHub: the newest REPO_EVENTS_MAX, none older than
 * REPO_EVENTS_MS). `offset` + `limit` stay inside REPO_EVENTS_MAX, so a page reads at most that
 * many rows by the primary key. Our own markers (`githost.*`) aren't events, nor old `review.*`
 * rows (removed, CHANGELOG v0.3.0; each one's pull_request twin is), nor the `skip` types (the feed's
 * NOT_IN_FEED). `top`, the newest event, fixes every page's ETag.
 */
export function recentEvents(
  sql: SqlStorage,
  offset: number,
  limit: number,
  now: number,
  skip: readonly string[] = [],
): { top: { seq: number; at: number } | undefined; events: RepoEvent[] } {
  const repo = repoIdentity(sql);
  // Types the caller doesn't list are left out here, so a page's LIMIT counts only what it shows.
  const not =
    skip.length > 0
      ? ` AND type NOT IN (${skip.map(() => "?").join(", ")})`
      : "";
  const top = sql
    .exec<{ seq: number; at: number }>(
      `SELECT seq, at FROM repo_events WHERE at >= ? AND type NOT LIKE 'githost.%' AND type NOT LIKE 'review.%'${not} ORDER BY seq DESC LIMIT 1`,
      now - REPO_EVENTS_MS,
      ...skip,
    )
    .toArray()[0];
  if (repo === undefined || top === undefined || offset >= REPO_EVENTS_MAX)
    return { top, events: [] };
  const events = sql
    .exec<Row>(
      `SELECT seq, type, action, actor, at, payload, notify FROM repo_events WHERE at >= ? AND type NOT LIKE 'githost.%' AND type NOT LIKE 'review.%'${not} ORDER BY seq DESC LIMIT ? OFFSET ?`,
      now - REPO_EVENTS_MS,
      ...skip,
      Math.max(0, Math.min(limit, REPO_EVENTS_MAX - offset)),
      offset,
    )
    .toArray()
    .map((r) => envelope({ repo }, r) as RepoEvent);
  return { top, events };
}

/** Fit an envelope in one queue message: past the cap the payload is `{truncated: true}`. */
export function fit(ev: RepoEvent | OrgEvent): RepoEvent | OrgEvent {
  if (byteSize(ev) <= MAX_MESSAGE) return ev;
  // The snapshot goes first (the item's next event carries a new one), then the payload, then notify.
  if ("involved" in ev && ev.involved !== undefined) {
    const { involved: _i, ...rest } = ev;
    if (byteSize(rest) <= MAX_MESSAGE) return rest;
    ev = rest;
  }
  const small = { ...ev, payload: { truncated: true } } as RepoEvent | OrgEvent;
  if (
    "notify" in small &&
    small.notify !== undefined &&
    byteSize(small) > MAX_MESSAGE
  )
    delete small.notify;
  return small;
}

/** How long a sent event stays in the outbox: the queue's redelivery horizon (PRODUCT.md "How long githost keeps things"). */
export const OUTBOX_KEEP_MS = 7 * 86_400_000;
/** Rows one prune pass deletes at most: one alarm's bounded page. */
export const PRUNE_PAGE = 2_000;

/** The events GET /repos/:o/:r/events lists (recentEvents with NOT_IN_FEED skipped), as SQL. */
const LISTED = {
  where: `type NOT LIKE 'githost.%' AND type NOT LIKE 'review.%' AND type NOT IN (${[...NOT_IN_FEED].map(() => "?").join(", ")})`,
  args: [...NOT_IN_FEED],
};

/**
 * Delete one page of sent events older than OUTBOX_KEEP_MS by their own `at`, oldest first. The
 * page is a prefix in seq order that stops at the first event still inside the window, so a late
 * `at` never lets a younger event go first. Unsent events are never deleted, and neither is the newest event:
 * MAX(seq) is how a wiped or restored repository continues its sequence (Repo DO deleteRepo,
 * repo/export.ts). The highest seq deleted is kept in meta `events_pruned_through`, so a reader
 * whose cursor falls behind it knows it missed events (issues/search.ts). Returns when to come
 * back: `now` while more are due, the time the oldest kept sent event comes due, or null.
 *
 * `keepNewest` (a repository: REPO_EVENTS_MAX): the newest that many *listed* events stay past 7
 * days, as GET /repos/:o/:r/events lists them (LISTED: not our `githost.*` markers, `review.*`
 * rows or the types the feed leaves out, such as check runs, which a busy CI writes many of). The
 * unlisted ones go after 7 days on a pass of their own, and a last pass deletes any sent event
 * older than REPO_EVENTS_MS (90 days) all the same, the newest still excepted.
 */
export function pruneOutbox(
  sql: SqlStorage,
  now: number,
  keepNewest = 0,
): number | undefined {
  const top =
    sql
      .exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events")
      .one().s ?? 0;
  // The seq of the keepNewest-th newest listed event: from it up, everything stays the 90 days.
  // Fewer listed than that: all stay (0).
  const kth =
    keepNewest > 0
      ? (sql
          .exec<{ seq: number }>(
            `SELECT seq FROM repo_events WHERE ${LISTED.where} ORDER BY seq DESC LIMIT 1 OFFSET ?`,
            ...LISTED.args,
            keepNewest - 1,
          )
          .toArray()[0]?.seq ?? 0)
      : top;
  const week = prunePrefix(sql, {
    table: "repo_events",
    key: "seq",
    time: "at",
    where: "sent = 1",
    keepAbove: Math.min(top, kth),
    cutoff: now - OUTBOX_KEEP_MS,
    keepMs: OUTBOX_KEEP_MS,
    page: PRUNE_PAGE,
    now,
  });
  // What isn't listed doesn't need the 90 days: it goes after 7, wherever it falls among the kept.
  const unlisted =
    keepNewest > 0
      ? prunePrefix(sql, {
          table: "repo_events",
          key: "seq",
          time: "at",
          where: `sent = 1 AND NOT (${LISTED.where})`,
          args: LISTED.args,
          keepAbove: top,
          cutoff: now - OUTBOX_KEEP_MS,
          keepMs: OUTBOX_KEEP_MS,
          page: PRUNE_PAGE,
          now,
        })
      : { through: 0, next: undefined };
  const old =
    keepNewest > 0
      ? prunePrefix(sql, {
          table: "repo_events",
          key: "seq",
          time: "at",
          where: "sent = 1",
          keepAbove: top,
          cutoff: now - REPO_EVENTS_MS,
          keepMs: REPO_EVENTS_MS,
          page: PRUNE_PAGE,
          now,
        })
      : { through: 0, next: undefined };
  const through = Math.max(week.through, unlisted.through, old.through);
  if (through > prunedThrough(sql))
    setMeta(sql, "events_pruned_through", String(through));
  const due = [week.next, unlisted.next, old.next].filter(
    (t) => t !== undefined,
  );
  return due.length > 0 ? Math.min(...due) : undefined;
}

/**
 * The highest seq this outbox has given an event (0 for none): what a snapshot read now is as of.
 * Every event already emitted has a seq at most this; every later one, a higher one.
 */
export function lastSeq(sql: SqlStorage): number {
  const top =
    sql
      .exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM repo_events")
      .one().s ?? 0;
  return Math.max(top, prunedThrough(sql));
}

/** The highest event seq the outbox has deleted (0 for none): a cursor below it has a gap. */
export function prunedThrough(sql: SqlStorage): number {
  return metaNumber(sql, "events_pruned_through") ?? 0;
}

export interface OutboxState {
  summary: unknown;
  reviews: StateMessage["reviews"];
  registry?: RepoFacts | undefined;
  clear: (sent: number[]) => boolean;
}

export interface OutboxHost {
  sql: SqlStorage;
  /** The `events` queue, or undefined without queues. */
  queue: Queue | undefined;
  storage: DurableObjectStorage;
  /** Sent events kept past the 7 days, newest first (a repository: REPO_EVENTS_MAX; pruneOutbox). */
  keepNewest?: number | undefined;
  /** The repository's summary and changed reviews for the index, or undefined for none (Account DOs). */
  state(): OutboxState | undefined;
  /** Snapshots of the issues and pull requests a batch's events are about, those to send (Repo DOs; search/involve.ts). */
  involved?: ((numbers: number[]) => Involved[]) | undefined;
  /** The snapshots a batch carried, once it's sent. */
  involvedSent?: ((items: Involved[]) => void) | undefined;
}

/**
 * A DO's outbox (Repo DOs; Account DOs pass `state: () => null`). `flush()` is what a request awaits after its transaction: it coalesces
 * concurrent callers, so a request's events are queued before it answers, with one sendBatch.
 */
export class Outbox {
  private running: Promise<void> | undefined;
  private again = false;

  constructor(private readonly h: OutboxHost) {}

  /** Whether a flush came in while this one ran (set by another call, across the await). */
  private askedAgain(): boolean {
    return this.again;
  }

  flush(): Promise<void> {
    if (this.running !== undefined) {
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
            await alarmBy(this.h.storage, Date.now());
            break;
          }
        } while (this.askedAgain() && ++rounds < 3);
        // Stopped at the bound with a flush asked for meanwhile: what its caller wrote goes out
        // from the alarm, not whenever the next write comes (program issues/do-outbox-flush-tail.md).
        if (this.askedAgain()) await alarmBy(this.h.storage, Date.now());
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** One prune pass (pruneOutbox) if it's due, from the DO's alarm (src/retention.ts). */
  prune(now = Date.now()): Promise<void> {
    return retain(this.h.storage, "outbox", now, (t) =>
      pruneOutbox(this.h.sql, t, this.h.keepNewest),
    );
  }

  /** Send one batch. True if unsent events remain. */
  private async once(): Promise<boolean> {
    const { sql } = this.h;
    const src = sourceOf(sql);
    const queue = this.h.queue;
    if (src === undefined || queue === undefined) return false;
    const rows = sql
      .exec<Row>(
        "SELECT seq, type, action, actor, at, payload, notify FROM repo_events WHERE sent = 0 ORDER BY seq LIMIT ?",
        MAX_BATCH_MESSAGES - 1,
      )
      .toArray();
    const dirtyMark = getMeta(sql, "state_dirty") ?? "0";
    const dirty = dirtyMark !== "0";
    if (rows.length === 0 && !dirty) return false;
    const bodies: QueueBody[] = [];
    let bytes = 0;
    let sentThrough = 0;
    // An issue or pull request's snapshot, as it is now, on the batch's first event about it, and
    // only if the index would see a change (search/involve.ts involveChanged).
    const items = new Map<number, Involved>();
    const attached: Involved[] = [];
    if (this.h.involved !== undefined && "repo" in src) {
      const nums = [
        ...new Set(
          rows
            .map((r) =>
              r.notify !== null
                ? itemOf({ type: r.type, notify: rowNotify(r.notify) })
                : undefined,
            )
            .filter((n): n is number => n !== undefined),
        ),
      ];
      for (const it of this.h.involved(nums)) items.set(it.number, it);
    }
    for (const r of rows) {
      const base = envelope(src, r);
      const num = "notify" in base ? itemOf(base) : undefined;
      const it = num !== undefined ? items.get(num) : undefined;
      const ev = fit(
        it !== undefined ? { ...(base as RepoEvent), involved: it } : base,
      );
      const n = byteSize(ev);
      if (bytes + n > MAX_BATCH_BYTES) break;
      bodies.push(ev);
      bytes += n;
      sentThrough = r.seq;
      if (it !== undefined && "involved" in ev && ev.involved !== undefined) {
        attached.push(it);
        items.delete(it.number);
      }
    }
    const more =
      sentThrough !== (rows[rows.length - 1]?.seq ?? 0) ||
      rows.length === MAX_BATCH_MESSAGES - 1;
    let st: OutboxState | undefined;
    const sentReviews: number[] = [];
    if (dirty && "org" in src) setMeta(sql, "state_dirty", "0"); // org events carry no state
    if (dirty && "repo" in src) {
      const repo = src.repo;
      st = this.h.state();
      if (st !== undefined) {
        const v = (metaNumber(sql, "state_v") ?? 0) + 1;
        const msg: StateMessage = {
          type: "githost.state",
          id: `${eventId(src, sentThrough)}:state:${v}`,
          repo,
          v,
          summary: st.summary,
          reviews: [],
          ...(st.registry !== undefined ? { registry: st.registry } : {}),
        };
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
        } else st = undefined;
      }
    }
    if (bodies.length === 0) return false;
    try {
      await queue.sendBatch(
        bodies.map((body) => ({ body, contentType: "json" as const })),
      );
    } catch (e) {
      console.error(`outbox: sendBatch failed: ${(e as Error).message}`);
      await alarmBy(this.h.storage, Date.now() + 2000);
      return false;
    }
    if (attached.length > 0) this.h.involvedSent?.(attached);
    if (sentThrough > 0) {
      sql.exec(
        "UPDATE repo_events SET sent = 1 WHERE sent = 0 AND seq <= ?",
        sentThrough,
      );
      // The alarm comes back when these are due to go, unless a prune pass is due sooner.
      await retainBy(this.h.storage, "outbox", Date.now() + OUTBOX_KEEP_MS);
    }
    if (st !== undefined) {
      // Reviews changed since the snapshot stay dirty; so does the mark if anything emitted since.
      const remaining = st.clear(sentReviews);
      if (remaining) return true;
      sql.exec(
        "UPDATE meta SET v = '0' WHERE k = 'state_dirty' AND v = ?",
        dirtyMark,
      );
    }
    return more;
  }
}
