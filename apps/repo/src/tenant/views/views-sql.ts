// The views aspect's tables (migrations/views): a home's sources and its receive cursors, and a
// sender's outbox and its cursors. Every statement is by key or a bounded seq range, and every write
// runs in the caller's transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/views/0001-views.sql";
import migration0002 from "../../../migrations/views/0002-received.sql";
import migration0003 from "../../../migrations/views/0003-received-limits.sql";
import migration0004 from "../../../migrations/views/0004-received-grants.sql";
import migration0005 from "../../../migrations/views/0005-actor-feed.sql";
import migration0006 from "../../../migrations/views/0006-actor-kinds.sql";
import migration0007 from "../../../migrations/views/0007-grants-public.sql";
import migration0008 from "../../../migrations/views/0008-agent-reach.sql";
import migration0009 from "../../../migrations/views/0009-agents-made.sql";
import migration0010 from "../../../migrations/views/0010-words.sql";
import { POSTED_SQL } from "../../events/excerpt.ts";
import migration0011 from "../../../migrations/views/0011-actor-repo.sql";
import migration0012 from "../../../migrations/views/0012-branches-and-tags.sql";
import migration0013 from "../../../migrations/views/0013-agent-ids-int.sql";
import migration0014 from "../../../migrations/views/0014-mention-words.sql";
import migration0015 from "../../../migrations/views/0015-ended-branches.sql";
import migration0016 from "../../../migrations/views/0016-agent-reach-kept.sql";
import type * as Feed from "../feed/feed.ts";
import type * as Reach from "../reach/reach.ts";
import type * as Views from "./views.ts";

const viewsMigrations: readonly Migration[] = [
  { aspect: "views", version: 1, name: "views", sql: migration0001 },
  { aspect: "views", version: 2, name: "received", sql: migration0002 },
  { aspect: "views", version: 3, name: "received-limits", sql: migration0003 },
  { aspect: "views", version: 4, name: "received-grants", sql: migration0004 },
  { aspect: "views", version: 5, name: "actor-feed", sql: migration0005 },
  { aspect: "views", version: 6, name: "actor-kinds", sql: migration0006 },
  { aspect: "views", version: 7, name: "grants-public", sql: migration0007 },
  { aspect: "views", version: 8, name: "agent-reach", sql: migration0008 },
  { aspect: "views", version: 9, name: "agents-made", sql: migration0009 },
  { aspect: "views", version: 10, name: "words", sql: migration0010 },
  { aspect: "views", version: 11, name: "actor-repo", sql: migration0011 },
  {
    aspect: "views",
    version: 12,
    name: "branches-and-tags",
    sql: migration0012,
  },
  { aspect: "views", version: 13, name: "agent-ids-int", sql: migration0013 },
  { aspect: "views", version: 14, name: "mention-words", sql: migration0014 },
  { aspect: "views", version: 15, name: "ended-branches", sql: migration0015 },
  {
    aspect: "views",
    version: 16,
    name: "agent-reach-kept",
    sql: migration0016,
  },
];

// ---- a home's sources ----

type SourceRow = {
  readonly sourceId: number;
  readonly role: Reach.MemberRole | null;
  readonly sig: string | null;
  readonly epoch: number;
};

/** An account's sources, by id: at most `limit`. */
/** How many sources an account has (its primary key's range). */
function countSources(sql: SqlStorage, accountId: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM sources WHERE account_id = ?",
      accountId,
    )
    .one().n;
}

/** The Tenants that count this account among their members. */
function selectMemberSources(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly sourceId: number }>(
      "SELECT source_id AS sourceId FROM sources WHERE account_id = ? AND role IS NOT NULL",
      accountId,
    )
    .toArray()
    .map((r) => r.sourceId);
}

function selectSources(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): SourceRow[] {
  return sql
    .exec<SourceRow>(
      "SELECT source_id AS sourceId, role, sig, epoch FROM sources WHERE account_id = ? " +
        "ORDER BY source_id LIMIT ?",
      accountId,
      limit,
    )
    .toArray();
}

/** A source gained or its role changed: what it signed before no longer holds, so it's cleared. */
function putSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  role: Reach.MemberRole | null,
): void {
  sql
    .exec(
      "INSERT INTO sources (account_id, source_id, role, sig, epoch) VALUES (?, ?, ?, NULL, 0) " +
        "ON CONFLICT (account_id, source_id) DO UPDATE SET role = excluded.role, sig = NULL, " +
        "epoch = 0 RETURNING source_id",
      accountId,
      sourceId,
      role,
    )
    .toArray();
}

function removeSource(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
): void {
  sql
    .exec(
      "DELETE FROM sources WHERE account_id = ? AND source_id = ? RETURNING source_id",
      accountId,
      sourceId,
    )
    .toArray();
}

/** Record what a source answered after a miss; false when the account doesn't read that source. */
function setSignature(
  sql: SqlStorage,
  accountId: number,
  sourceId: number,
  put: Views.SourcePut,
): boolean {
  return (
    sql
      .exec(
        "UPDATE sources SET sig = ?, epoch = ? WHERE account_id = ? AND source_id = ? RETURNING source_id",
        put.sig,
        put.epoch,
        accountId,
        sourceId,
      )
      .toArray().length > 0
  );
}

/** How far a sender's items are applied here: 0 before any. */
function selectApplied(sql: SqlStorage, from: number): number {
  return (
    sql
      .exec<{ readonly applied: number }>(
        "SELECT applied FROM views_in WHERE from_tenant = ?",
        from,
      )
      .toArray()[0]?.applied ?? 0
  );
}

function setApplied(sql: SqlStorage, from: number, applied: number): void {
  sql
    .exec(
      "INSERT INTO views_in (from_tenant, applied) VALUES (?, ?) " +
        "ON CONFLICT (from_tenant) DO UPDATE SET applied = excluded.applied RETURNING applied",
      from,
      applied,
    )
    .toArray();
}

// ---- a sender's outbox ----

type CursorRow = {
  readonly home: number;
  readonly lastSeq: number;
  readonly acked: number;
  readonly dueAt: number | null;
};

function selectCursor(sql: SqlStorage, home: number): CursorRow | undefined {
  return sql
    .exec<CursorRow>(
      "SELECT home, last_seq AS lastSeq, acked, due_at AS dueAt FROM views_cursor WHERE home = ?",
      home,
    )
    .toArray()[0];
}

/** Append an item to `home`'s outbox: its seq. */
function append(sql: SqlStorage, home: number, item: Views.Item): number {
  const seq = sql
    .exec<{ readonly lastSeq: number }>(
      "INSERT INTO views_cursor (home, last_seq, acked) VALUES (?, 1, 0) " +
        "ON CONFLICT (home) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq AS lastSeq",
      home,
    )
    .one().lastSeq;
  sql
    .exec(
      "INSERT INTO views_out (home, seq, item) VALUES (?, ?, ?) RETURNING seq",
      home,
      seq,
      JSON.stringify(item),
    )
    .toArray();
  return seq;
}

/** `home`'s items after `acked`, in order: at most `limit`, each with its seq. */
function selectPending(
  sql: SqlStorage,
  home: number,
  acked: number,
  limit: number,
): { readonly seq: number; readonly item: string }[] {
  return sql
    .exec<{ readonly seq: number; readonly item: string }>(
      "SELECT seq, item FROM views_out WHERE home = ? AND seq > ? ORDER BY seq LIMIT ?",
      home,
      acked,
      limit,
    )
    .toArray();
}

/** Ack through `seq`: its items go. The new acked. */
function ackThrough(sql: SqlStorage, home: number, seq: number): number {
  sql
    .exec(
      "DELETE FROM views_out WHERE home = ? AND seq <= ? RETURNING seq",
      home,
      seq,
    )
    .toArray();
  return sql
    .exec<{ readonly acked: number }>(
      "UPDATE views_cursor SET acked = MAX(acked, ?) WHERE home = ? RETURNING acked",
      seq,
      home,
    )
    .one().acked;
}

function setDue(sql: SqlStorage, home: number, dueAt: number | null): void {
  sql
    .exec(
      "UPDATE views_cursor SET due_at = ? WHERE home = ? RETURNING home",
      dueAt,
      home,
    )
    .toArray();
}

/** A home that's gone: its outbox and cursor go. */
function dropHome(sql: SqlStorage, home: number): void {
  sql
    .exec("DELETE FROM views_out WHERE home = ? RETURNING seq", home)
    .toArray();
  sql
    .exec("DELETE FROM views_cursor WHERE home = ? RETURNING home", home)
    .toArray();
}

// ---- a home's received invitations ----

/** The most invitations a home holds for one account, waiting (main's MAX_HELD_INVITATIONS). */
const MAX_HELD_INVITATIONS = 100;

/**
 * The sender invited the account: it replaces any for the same target from the same sender. Past
 * MAX_HELD_INVITATIONS waiting, a new one isn't kept: the account sees it once some are answered or
 * lapse and the sender invites again, so no number of senders can pile invitations on one person.
 */
function putReceived(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  i: Reach.Invitation,
): void {
  const held = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM received_invitations WHERE account_id = ? " +
        "AND expires_at > ? AND NOT (tenant_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ?) LIMIT ?)",
      accountId,
      i.createdAt,
      tenantId,
      i.kind,
      i.repoId ?? 0,
      MAX_HELD_INVITATIONS,
    )
    .one().n;
  if (held >= MAX_HELD_INVITATIONS) return;
  sql
    .exec(
      "DELETE FROM received_invitations WHERE account_id = ? AND tenant_id = ? AND kind = ? " +
        "AND COALESCE(repo_id, 0) = ? RETURNING invite_id",
      accountId,
      tenantId,
      i.kind,
      i.repoId ?? 0,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO received_invitations (account_id, tenant_id, invite_id, kind, repo_id, role, " +
        "invited_by, created_at, expires_at, refs, paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, tenant_id, invite_id) DO NOTHING RETURNING invite_id",
      accountId,
      tenantId,
      i.inviteId,
      i.kind,
      i.repoId,
      i.role,
      i.invitedBy,
      i.createdAt,
      i.expiresAt,
      i.refs === null ? null : JSON.stringify(i.refs),
      i.paths === null ? null : JSON.stringify(i.paths),
    )
    .toArray();
}

function removeReceived(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  inviteId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_invitations WHERE account_id = ? AND tenant_id = ? AND invite_id = ? " +
        "RETURNING invite_id",
      accountId,
      tenantId,
      inviteId,
    )
    .toArray();
}

type ReceivedRow = {
  readonly tenantId: number;
  readonly inviteId: number;
  readonly kind: Reach.Invitation["kind"];
  readonly repoId: number | null;
  readonly inviteeId: number;
  readonly role: Reach.Invitation["role"];
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** JSON lists of patterns; null for every one. */
  readonly refs: string | null;
  readonly paths: string | null;
};

/**
 * The account's unexpired received invitations, oldest first, after `after` (created_at, tenant,
 * invite of the last one read; null from the start): at most `limit`.
 */
function selectReceived(
  sql: SqlStorage,
  /** Null: every account's this home holds. */
  accountId: number | null,
  now: number,
  after: readonly [number, number, number] | null,
  limit: number,
): ReceivedRow[] {
  const args: number[] = accountId === null ? [now] : [accountId, now];
  let keyset = "";
  if (after !== null) {
    keyset = " AND (created_at, tenant_id, invite_id) > (?, ?, ?)";
    args.push(...after);
  }
  return sql
    .exec<ReceivedRow>(
      "SELECT tenant_id AS tenantId, invite_id AS inviteId, kind, repo_id AS repoId, " +
        "account_id AS inviteeId, role, invited_by AS invitedBy, created_at AS createdAt, " +
        "expires_at AS expiresAt, refs, paths FROM received_invitations WHERE " +
        (accountId === null ? "" : "account_id = ? AND ") +
        "expires_at > ?" +
        keyset +
        " ORDER BY created_at, tenant_id, invite_id LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

// ---- a home's received grants ----

function putGrant(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  repoId: number,
  role: Reach.Role,
  isPublic: boolean,
): void {
  sql
    .exec(
      "INSERT INTO received_grants (account_id, repo_id, tenant_id, role, public) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, repo_id) DO UPDATE SET tenant_id = excluded.tenant_id, " +
        "role = excluded.role, public = excluded.public RETURNING repo_id",
      accountId,
      repoId,
      tenantId,
      role,
      isPublic ? 1 : 0,
    )
    .toArray();
}

/** The grant on `repoId` goes, if it came from `tenantId` (a repository's id is never reused). */
function removeGrant(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  repoId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_grants WHERE account_id = ? AND repo_id = ? AND tenant_id = ? " +
        "RETURNING repo_id",
      accountId,
      repoId,
      tenantId,
    )
    .toArray();
}

/** Every grant from `tenantId` goes: the account holds no reach there any more. */
function removeGrantsFrom(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
): void {
  sql
    .exec(
      "DELETE FROM received_grants WHERE account_id = ? AND tenant_id = ? RETURNING repo_id",
      accountId,
      tenantId,
    )
    .toArray();
}

type GrantRow = {
  readonly repoId: number;
  readonly tenantId: number;
  readonly role: Reach.Role;
};

/**
 * The account's received grants on repositories in (after, through], by id, at most `limit`: every
 * one, or (`publicOnly`) those on repositories public at their Tenant, and of those only the ones
 * `only` names (null: no filter).
 */
function selectGrants(
  sql: SqlStorage,
  accountId: number,
  after: number,
  through: number | null,
  limit: number,
  publicOnly: boolean,
  only: readonly number[] | null,
): GrantRow[] {
  return sql
    .exec<GrantRow>(
      "SELECT repo_id AS repoId, tenant_id AS tenantId, role FROM received_grants " +
        "WHERE account_id = ? AND repo_id > ?" +
        (through === null ? "" : " AND repo_id <= ?") +
        (publicOnly ? " AND public = 1" : "") +
        (only === null
          ? ""
          : " AND repo_id IN (SELECT value FROM json_each(?))") +
        " ORDER BY repo_id LIMIT ?",
      accountId,
      after,
      ...(through === null ? [] : [through]),
      ...(only === null ? [] : [JSON.stringify(only)]),
      limit,
    )
    .toArray();
}

// ---- an agent's activity, at its home ----

/** An event the agent acted in at `tenantId`, kept once by (tenant, seq). */
function putActed(
  sql: SqlStorage,
  accountId: number,
  tenantId: number,
  e: Feed.Item,
): void {
  sql
    .exec(
      "INSERT INTO actor_feed (account_id, tenant_id, seq, at, repo_id, kind, payload, " +
        "subject_kind, subject_id, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id, tenant_id, seq) DO NOTHING RETURNING seq",
      accountId,
      tenantId,
      e.seq,
      e.at,
      e.repoId,
      e.kind,
      JSON.stringify(e.payload),
      e.subject?.kind ?? null,
      e.subject?.id ?? null,
      e.title,
    )
    .toArray();
}

/**
 * Replace the words on the account's one row that posted the item's subject, by its index. Found by
 * repository and subject, not the sender's seq, so a repository transferred since still reaches it.
 */
function rewordActed(sql: SqlStorage, r: Omit<Views.Reworded, "kind">): void {
  sql.exec(
    "UPDATE actor_feed SET payload = json_set(payload, '$.excerpt', json(?)) " +
      "WHERE account_id = ? AND repo_id = ? AND subject_kind = ? AND subject_id = ? AND " +
      POSTED_SQL,
    JSON.stringify(r.excerpt),
    r.accountId,
    r.repoId,
    r.subject.kind,
    r.subject.id,
  );
}

type ActedRow = {
  readonly tenantId: number;
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly kind: string;
  readonly payload: string;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
  readonly title: string | null;
};

/**
 * The account's activity at or after `since`, before `before` (at, tenant, seq; null: the newest),
 * newest first, at most `limit`, without the kinds in `except` and, given `about`, only what's about
 * those subject kinds: one index.
 */
function selectActed(
  sql: SqlStorage,
  accountId: number,
  since: number,
  before: readonly [number, number, number] | null,
  kind: string | null,
  limit: number,
  except: readonly string[] = [],
  about?: readonly string[],
): ActedRow[] {
  return sql
    .exec<ActedRow>(
      "SELECT tenant_id AS tenantId, seq, at, repo_id AS repoId, kind, payload, " +
        "subject_kind AS subjectKind, subject_id AS subjectId, title FROM actor_feed " +
        "WHERE account_id = ?" +
        (kind === null ? "" : " AND kind = ?") +
        (except.length === 0
          ? ""
          : " AND kind NOT IN (SELECT value FROM json_each(?))") +
        (about === undefined
          ? ""
          : " AND subject_kind IN (SELECT value FROM json_each(?))") +
        " AND at >= ?" +
        (before === null ? "" : " AND (at, tenant_id, seq) < (?, ?, ?)") +
        " ORDER BY at DESC, tenant_id DESC, seq DESC LIMIT ?",
      accountId,
      ...(kind === null ? [] : [kind]),
      ...(except.length === 0 ? [] : [JSON.stringify(except)]),
      ...(about === undefined ? [] : [JSON.stringify(about)]),
      since,
      ...(before ?? []),
      limit,
    )
    .toArray();
}

/**
 * The pushes of `accountIds` (the caller bounds them), wherever they pushed, from `since` and older
 * than `before` by (at, tenant_id, seq), newest first: the timeline's (timeline-ops.ts).
 */
function selectPushesOf(
  sql: SqlStorage,
  accountIds: readonly number[],
  since: number,
  before: readonly [number, number, number],
  limit: number,
): (ActedRow & { readonly accountId: number })[] {
  return sql
    .exec<ActedRow & { readonly accountId: number }>(
      "SELECT account_id AS accountId, tenant_id AS tenantId, seq, at, repo_id AS repoId, kind, payload, " +
        "subject_kind AS subjectKind, subject_id AS subjectId, title FROM actor_feed " +
        "WHERE account_id IN (SELECT value FROM json_each(?)) AND kind = 'refs.pushed' AND at >= ? " +
        "AND (at, tenant_id, seq) < (?, ?, ?) ORDER BY at DESC, tenant_id DESC, seq DESC LIMIT ?",
      JSON.stringify(accountIds),
      since,
      ...before,
      limit,
    )
    .toArray();
}

/**
 * An agent's activity at its home, wherever it acted: its events counted to at most `cap` (so
 * `cap` reads as "at least"), its latest event's time and its latest push's, each over its own
 * index range.
 */
function actedSummary(
  sql: SqlStorage,
  accountId: number,
  cap: number,
): { events: number; lastAt: number | null; lastPushAt: number | null } {
  const events = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM actor_feed WHERE account_id = ? LIMIT ?)",
      accountId,
      cap,
    )
    .one().n;
  const latest = (kind: string | null): number | null =>
    sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM actor_feed WHERE account_id = ?" +
          (kind === null ? "" : " AND kind = ?") +
          " ORDER BY at DESC LIMIT 1",
        accountId,
        ...(kind === null ? [] : [kind]),
      )
      .toArray()[0]?.at ?? null;
  return { events, lastAt: latest(null), lastPushAt: latest("refs.pushed") };
}

/** How many grants another Tenant told this home of, counted to at most `cap`. */
function countGrants(
  sql: SqlStorage,
  accountId: number,
  only: readonly number[] | null,
  cap: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM received_grants WHERE account_id = ?" +
        (only === null
          ? ""
          : " AND repo_id IN (SELECT value FROM json_each(?))") +
        " LIMIT ?)",
      accountId,
      ...(only === null ? [] : [JSON.stringify(only)]),
      cap,
    )
    .one().n;
}

/** Prune activity from before `cutoff`, oldest first, at most `limit` rows. How many went. */
function pruneActed(sql: SqlStorage, cutoff: number, limit: number): number {
  return sql
    .exec(
      "DELETE FROM actor_feed WHERE rowid IN " +
        "(SELECT rowid FROM actor_feed WHERE at < ? ORDER BY at LIMIT ?) RETURNING seq",
      cutoff,
      limit,
    )
    .toArray().length;
}

/** Whether any activity is held (retention keeps looking while some is). */
function anyActed(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM actor_feed LIMIT 1").toArray().length > 0;
}

/** A stored JSON list of patterns, or null for every one. */
function patterns(stored: string | null): readonly string[] | null {
  if (stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((p): p is string => typeof p === "string")
    : null;
}

export type { ActedRow, CursorRow, GrantRow, ReceivedRow, SourceRow };
/** When each of `accountIds` last acted in a repository, since `since`: one index seek each. */
function selectActedIn(
  sql: SqlStorage,
  accountIds: readonly number[],
  repoId: number,
  since: number,
): Map<number, number> {
  const rows = sql
    .exec<{ readonly id: number; readonly at: number | null }>(
      "SELECT a.value AS id, (SELECT MAX(f.at) FROM actor_feed f WHERE f.account_id = a.value " +
        "AND f.repo_id = ? AND f.at >= ?) AS at FROM json_each(?) a",
      repoId,
      since,
      JSON.stringify(accountIds),
    )
    .toArray();
  return new Map(
    rows.flatMap((row): [number, number][] =>
      row.at === null ? [] : [[row.id, row.at]],
    ),
  );
}

/** The repositories `accountId` acted in, the one it acted in last first. Its rows in the index, once. */
function selectWorkedIn(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT repo_id AS repoId FROM actor_feed WHERE account_id = ? " +
        "GROUP BY repo_id ORDER BY MAX(at) DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

export {
  actedSummary,
  rewordActed,
  countGrants,
  putActed,
  selectActed,
  selectActedIn,
  selectWorkedIn,
  selectPushesOf,
  pruneActed,
  anyActed,
  putGrant,
  removeGrant,
  removeGrantsFrom,
  selectGrants,
  patterns,
  countSources,
  viewsMigrations as migrations,
  ackThrough,
  append,
  dropHome,
  putReceived,
  putSource,
  removeReceived,
  removeSource,
  selectApplied,
  selectCursor,
  selectPending,
  selectReceived,
  selectMemberSources,
  selectSources,
  setApplied,
  setDue,
  setSignature,
};
