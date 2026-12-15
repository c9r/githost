// Decisions and delegation (program repository, projects/platform/notebooks/delegation.md).
//
// A Decision is a question put to a person or agent (a review, a merge, a fork run's approval,
// a free-form ask), kept in the Repo DO beside the thing it decides. Each offers approve,
// feedback and delegate; delegating hands the decision on (≤ MAX_CHAIN hops, no cycles), and the
// result is attributed to whoever decides, under the chain of delegations.
//
// Everything here is synchronous, inside the Repo DO's transaction, so asking, delegating and
// deciding cost no subrequest of their own. canDecide (auth/can.ts) decides who may do what.
// Principals are (id, login): acts match by id; an id of 0 is "not yet known" (a review request
// for a collaborator granted before ids were kept), pinned the first time that login acts.

import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import {
  canDecide,
  type DecideResult,
  type Decider,
  type DecisionAct,
  type DecisionFacts,
  type DecisionKind,
  MAX_CHAIN,
  type PrincipalRef,
  sameId,
  samePrincipal,
} from "../auth/can";
import type { Kind } from "../directory/directory";
import { readMeta } from "./access";
import {
  actorOf as eventActor,
  emit as emitRepoEvent,
  type NotifySpec,
} from "../events/emit";
import { refuse, timeline as issueTimeline, type Db } from "../issues/store";

/** A decision note (delegate, hand back, decline), at most (characters). */
const NOTE_CHARS = 2000;

/** Open decisions one subject may have (a review request per reviewer, a merge, asks). */
const MAX_OPEN_PER_SUBJECT = 50;
export const PAGE_MAX = 100;

export const DECISIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    subject INTEGER NOT NULL,
    ref TEXT,
    title TEXT NOT NULL DEFAULT '',
    question TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    asked_by_id INTEGER NOT NULL, asked_by_login TEXT NOT NULL, asked_by_type TEXT NOT NULL DEFAULT 'User',
    asked_of_id INTEGER NOT NULL, asked_of_login TEXT NOT NULL, asked_of_type TEXT NOT NULL DEFAULT 'User',
    holder_id INTEGER NOT NULL, holder_login TEXT NOT NULL, holder_type TEXT NOT NULL DEFAULT 'User',
    author_login TEXT, author_id INTEGER, author_owner TEXT, author_kind TEXT,
    decided_by_id INTEGER, decided_by_login TEXT, decided_at INTEGER,
    note TEXT, counts INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decisions_holder ON decisions(state, holder_id, updated_at);
  CREATE INDEX IF NOT EXISTS decisions_subject ON decisions(kind, subject, state);
  CREATE TABLE IF NOT EXISTS decision_hops (
    decision INTEGER NOT NULL, seq INTEGER NOT NULL,
    from_id INTEGER NOT NULL, from_login TEXT NOT NULL, from_type TEXT NOT NULL DEFAULT 'User',
    to_id INTEGER NOT NULL, to_login TEXT NOT NULL, to_type TEXT NOT NULL DEFAULT 'User',
    note TEXT, at INTEGER NOT NULL,
    PRIMARY KEY (decision, seq)
  );
  DROP TABLE IF EXISTS decision_rules;
  DROP TABLE IF EXISTS decision_settings;
`;

export interface Hop {
  from: PrincipalRef;
  to: PrincipalRef;
  note: string | null;
  at: number;
}

export interface DecisionRecord {
  id: number;
  kind: DecisionKind;
  subject: number;
  ref: string | null;
  title: string;
  question: string | null;
  state: DecisionFacts["state"];
  asked_by: PrincipalRef;
  asked_of: PrincipalRef;
  holder: PrincipalRef;
  chain: Hop[];
  author: {
    login: string;
    id: number | null;
    owner: string | null;
    kind: Kind;
  } | null;
  decided_by: PrincipalRef | null;
  /** The decider's owner when it is a Bot (the author rule when auto-merge rechecks it). */
  decided_by_owner: string | null;
  decided_by_owner_id: number | null;
  decided_at: number | null;
  note: string | null;
  /** Whether an approval counted toward the requirement (null until approved). */
  counts: boolean | null;
  /** A merge decision: the head it approved. */
  head: string | null;
  created_at: number;
  updated_at: number;
}

/** The DO's side of a store write: SQL plus emit (with the issue/pull request timeline). */
export interface DecisionDb {
  sql: SqlStorage;
  emit(
    a: { repo: string; name: string; kind: Kind; id?: number | null },
    type: string,
    data: Record<string, unknown>,
    at?: number,
  ): void;
  /** Append to an issue or pull request's timeline (issues/store.ts timeline). */
  timeline(
    a: { repo: string; name: string; kind: Kind; id?: number | null },
    n: number,
    event: string,
    data: Record<string, unknown>,
    now: number,
  ): void;
}

/** A decisions row as SQL gives it (migrateDecisions has added every column): absence is null. */
type DecisionRow = {
  id: number;
  kind: DecisionKind;
  subject: number;
  ref: string | null;
  title: string;
  question: string | null;
  state: DecisionRecord["state"];
  asked_by_id: number | null;
  asked_by_login: string;
  asked_by_type: string;
  asked_of_id: number | null;
  asked_of_login: string;
  asked_of_type: string;
  holder_id: number | null;
  holder_login: string;
  holder_type: string;
  author_login: string | null;
  author_id: number | null;
  author_owner: string | null;
  author_kind: Kind | null;
  decided_by_id: number | null;
  decided_by_login: string | null;
  decided_by_type: string | null;
  decided_by_owner: string | null;
  decided_by_owner_id: number | null;
  decided_at: number | null;
  note: string | null;
  counts: number | null;
  head: string | null;
  created_at: number;
  updated_at: number;
};
type HopRow = {
  from_id: number | null;
  from_login: string;
  from_type: string;
  to_id: number | null;
  to_login: string;
  to_type: string;
  note: string | null;
  at: number;
};
const p = (
  id: number | null,
  login: string,
  type: string | null,
): PrincipalRef => ({
  id,
  login,
  type: type === "Bot" ? "Bot" : "User",
});
const kindToType = (k: string | undefined) => (k === "agent" ? "Bot" : "User");

// Frozen: version 1 of the Repo DO's "decisions" migrations (repo/schema.ts), with DECISIONS_SCHEMA.
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export function migrateDecisions(sql: SqlStorage): void {
  sql.exec(DECISIONS_SCHEMA);
  // A review submitted through a decision: who delegated it (JSON logins).
  // The reviewer's id and Bot owner, so the gate can apply the author rule (isAuthorish).
  // The pull request's author id and Bot owner, kept at open (pulls/store.ts openPull).
  for (const [t, col] of [
    ["verdicts", "delegated_by TEXT"],
    ["verdicts", "by_id INTEGER"],
    ["verdicts", "by_owner TEXT"],
    ["verdicts", "by_owner_id INTEGER"],
    ["reviews", "author_id INTEGER"],
    ["reviews", "author_owner TEXT"],
    ["decisions", "head TEXT"],
    ["decisions", "decided_by_type TEXT"],
    ["decisions", "decided_by_owner TEXT"],
    ["decisions", "decided_by_owner_id INTEGER"],
  ]) {
    try {
      sql.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
    } catch {
      // there already, or no such table in this DO
    }
  }
}

/** A pull request's author as the author rule needs it (id and Bot owner kept at open; null on older rows); undefined: no such pull request. */
export function pullAuthor(
  sql: SqlStorage,
  n: number,
):
  | {
      login: string;
      id: number | null;
      owner: string | null;
      kind: Kind;
      target: string;
    }
  | undefined {
  const r = sql
    .exec<{
      author: string;
      author_kind: Kind;
      author_id: number | null;
      author_owner: string | null;
      target: string;
    }>(
      "SELECT author, author_kind, author_id, author_owner, target FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  return r === undefined
    ? undefined
    : {
        login: r.author,
        id: r.author_id,
        owner: r.author_owner,
        kind: r.author_kind,
        target: r.target,
      };
}

/**
 * A verdict from before reviewers' ids were kept (by_id NULL): its author rule can't be checked by
 * id, so it goes by login: it doesn't count when it is the author's, or a Bot's whose kept owner is
 * the author (by_owner; rows that kept none can't be recognized).
 */
export function legacyVerdictCounts(
  by: { login: string; kind: string; owner: string | null },
  author: { login: string },
): boolean {
  const a = author.login.toLowerCase();
  if (by.login.toLowerCase() === a) return false;
  return !(
    by.kind === "agent" &&
    by.owner != null &&
    by.owner.toLowerCase() === a
  );
}

/** A Decider's id: null for an actor whose id isn't known (matched by login only where no id is either: samePrincipal). */
const deciderId = (id: number | null | undefined): number | null => id ?? null;

/** A Decider's owner (a Bot's), and the owner's id only alongside it. */
function deciderOwner(
  owner: string | null | undefined,
  ownerId: number | null | undefined,
): Pick<Decider, "owner" | "ownerId"> {
  const o = owner ?? null;
  return { owner: o, ownerId: o === null ? null : (ownerId ?? null) };
}

/** The actor of a store write as canDecide's Decider. `role` is what the route already checked. */
export function actorDecider(
  a: Actor,
  role: Decider["role"] = "write",
): Decider {
  const chain = a.chain ?? [];
  return {
    id: deciderId(a.id),
    login: a.name,
    type: a.kind === "agent" ? "Bot" : "User",
    ...deciderOwner(a.owner, a.ownerId),
    ...(chain.length > 0 ? { chainIds: chain.map((l) => l.id) } : {}),
    role,
  };
}

/**
 * May `who`'s review of pull request `n` approve (or request changes on) it, and does an approval
 * count? The one check every review path uses (the review route, deciding through /decisions,
 * the gate counting verdicts): canDecide on the pull's current base and author.
 */
export function reviewCheck(
  sql: SqlStorage,
  n: number,
  who: Decider,
): DecideResult {
  const au = pullAuthor(sql, n);
  if (au === undefined)
    return { ok: false, status: 422, reason: "pull request not found" };
  const me: PrincipalRef = { id: who.id, login: who.login };
  const facts: DecisionFacts = {
    kind: "review",
    ref: au.target,
    state: "open",
    asked_of: me,
    holder: me,
    chain: [],
    author: { login: au.login, id: au.id },
  };
  return canDecide(facts, who, "approve");
}

/** A collab store's Db as decisions need it (the issue or pull request timeline included). */
export function decisionDbOf(db: Db): DecisionDb {
  return {
    sql: db.sql,
    emit: (a, t, d, at) => db.emit(a, t, d, at),
    timeline: (a, n, e, d, now) => issueTimeline(db, a, n, e, d, now),
  };
}

/** A login's pinned id from the access table (null: not known yet, pinned when they act). */
function idOf(sql: SqlStorage, login: string): number | null {
  try {
    return (
      sql
        .exec<{ id: number | null }>(
          "SELECT account_id AS id FROM collaborators WHERE login_lc = ?",
          login.toLowerCase(),
        )
        .toArray()[0]?.id ?? null
    );
  } catch {
    return null;
  }
}

/** A reviewer was requested on pull request `n` (pulls/store.ts requestReviewers): ask them a review decision. */
export function askReview(
  db: Db,
  a: Actor,
  n: number,
  pull: { title: string; target: string; author: string; authorKind: Kind },
  reviewer: { login: string; kind: Kind },
  now: number,
): void {
  askDecision(
    decisionDbOf(db),
    a,
    {
      kind: "review",
      subject: n,
      ref: pull.target,
      title: pull.title,
      asked_by: {
        id: a.id ?? idOf(db.sql, a.name),
        login: a.name,
        type: kindToType(a.kind),
      },
      asked_of: {
        id: idOf(db.sql, reviewer.login),
        login: reviewer.login,
        type: kindToType(reviewer.kind),
      },
      author: (() => {
        const au = pullAuthor(db.sql, n);
        return {
          login: pull.author,
          id: au?.id ?? null,
          owner: au?.owner ?? null,
          kind: pull.authorKind,
        };
      })(),
    },
    now,
  );
}

/**
 * Withdraw open decisions on `n`: the review request held by `login` was removed, or (login null)
 * the issue or pull request closed or merged, which withdraws them all. Each gets a
 * `decision` `taken_back` event (the holder is told) and leaves `for=@me`. Bounded per call.
 */
export function withdrawReview(
  db: Db,
  a: Actor,
  n: number,
  login: string | null,
  now: number,
): void {
  let rows: { id: number }[];
  try {
    rows =
      login === null
        ? db.sql
            .exec<{ id: number }>(
              "SELECT * FROM decisions WHERE subject = ? AND kind != 'run_approval' AND state = 'open' ORDER BY id LIMIT ?",
              n,
              MAX_OPEN_PER_SUBJECT,
            )
            .toArray()
        : db.sql
            .exec<{ id: number }>(
              // Every one: a subject has at most MAX_OPEN_PER_SUBJECT open (ask refuses past it).
              "SELECT * FROM decisions WHERE kind = 'review' AND subject = ? AND state = 'open' AND lower(holder_login) = ? LIMIT ?",
              n,
              login.toLowerCase(),
              MAX_OPEN_PER_SUBJECT,
            )
            .toArray();
  } catch {
    return; // no decision tables in this DO yet
  }
  for (const r of rows) {
    db.sql.exec(
      "UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE id = ?",
      now,
      r.id,
    );
    const d = getDecision(db.sql, r.id)!;
    emitDecision(
      decisionDbOf(db),
      a,
      "taken_back",
      d,
      now,
      { reason: login === null ? "closed" : "review request removed" },
      [[d.holder.login, "state_change"]],
    );
  }
}

/**
 * Does the merge decision behind an auto-merge still hold for pull request `n` now? It was
 * approved, for this head, by someone canDecide still allows on the current base. Auto-merge
 * (pulls/automerge.ts) queues a merge only while it does.
 */
export function mergeDecisionHolds(
  sql: SqlStorage,
  decision: number,
  head: string,
): boolean {
  const d = getDecision(sql, decision);
  if (
    d === undefined ||
    d.state !== "approved" ||
    d.decided_by === null ||
    d.head !== head
  )
    return false;
  const au = pullAuthor(sql, d.subject);
  if (au === undefined) return false;
  const who: Decider = {
    id: d.decided_by.id,
    login: d.decided_by.login,
    type: d.decided_by.type ?? "User",
    owner: d.decided_by_owner,
    ownerId: d.decided_by_owner_id,
    role: "write",
  };
  const f = {
    ...facts(d),
    state: "open" as const,
    ref: au.target,
    holder: d.decided_by,
    author: { login: au.login, id: au.id },
  };
  return canDecide(f, who, "approve").ok;
}

/** A new head after a merge decision was approved: the decision opens again for its holder (it approved another head). */
export function reopenMerge(
  db: Db,
  a: Actor,
  decision: number,
  now: number,
  reason = "the head changed after the merge was approved",
): void {
  db.sql.exec(
    "UPDATE decisions SET state = 'open', decided_by_id = NULL, decided_by_login = NULL, decided_by_type = NULL, decided_by_owner = NULL, decided_by_owner_id = NULL, decided_at = NULL, counts = NULL, head = NULL, updated_at = ? WHERE id = ? AND state = 'approved'",
    now,
    decision,
  );
  const d = getDecision(db.sql, decision);
  if (d !== undefined)
    emitDecision(decisionDbOf(db), a, "reopened", d, now, { reason }, [
      [d.holder.login, "state_change"],
    ]);
}

// ---- records ----

export type Actor = {
  repo: string;
  name: string;
  kind: Kind;
  // id, owner and ownerId as the stores' actors (and authorize.ts's) say them.
  id?: number | null;
  owner?: string | null;
  ownerId?: number | null;
  chain?: { id: number; login: string; type: "User" | "Bot" }[] | undefined;
};

function hops(sql: SqlStorage, id: number): Hop[] {
  return sql
    .exec<HopRow>(
      "SELECT * FROM decision_hops WHERE decision = ? ORDER BY seq LIMIT ?",
      id,
      MAX_CHAIN,
    )
    .toArray()
    .map((h) => ({
      from: p(h.from_id, h.from_login, h.from_type),
      to: p(h.to_id, h.to_login, h.to_type),
      note: h.note,
      at: h.at,
    }));
}

function fromRow(sql: SqlStorage, r: DecisionRow): DecisionRecord {
  return {
    id: r.id,
    kind: r.kind,
    subject: r.subject,
    ref: r.ref,
    title: r.title,
    question: r.question,
    state: r.state,
    asked_by: p(r.asked_by_id, r.asked_by_login, r.asked_by_type),
    asked_of: p(r.asked_of_id, r.asked_of_login, r.asked_of_type),
    holder: p(r.holder_id, r.holder_login, r.holder_type),
    chain: hops(sql, r.id),
    author:
      r.author_login === null
        ? null
        : {
            login: r.author_login,
            id: r.author_id,
            owner: r.author_owner,
            kind: r.author_kind ?? "user",
          },
    // decided_by_login is set wherever decided_by_id is (actOn, settleBy, approveRun).
    decided_by:
      r.decided_by_id === null
        ? null
        : p(r.decided_by_id, String(r.decided_by_login), r.decided_by_type),
    decided_by_owner: r.decided_by_owner,
    decided_by_owner_id: r.decided_by_owner_id,
    decided_at: r.decided_at,
    note: r.note,
    counts: r.counts === null ? null : r.counts === 1,
    head: r.head,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** Decision `id`; undefined if there's none. */
export function getDecision(
  sql: SqlStorage,
  id: number,
): DecisionRecord | undefined {
  const r = sql
    .exec<DecisionRow>("SELECT * FROM decisions WHERE id = ?", id)
    .toArray()[0];
  return r === undefined ? undefined : fromRow(sql, r);
}

export function facts(d: DecisionRecord): DecisionFacts {
  return {
    kind: d.kind,
    ref: d.ref,
    state: d.state,
    asked_of: d.asked_of,
    holder: d.holder,
    chain: d.chain.map((h) => ({ from: h.from, to: h.to })),
    author:
      d.author === null ? null : { login: d.author.login, id: d.author.id },
  };
}

/** The decision with the delegators named (`delegated_by`), as events and the API show it. */
export function withDelegators(d: DecisionRecord) {
  return { ...d, delegated_by: d.chain.map((h) => h.from) };
}

/** A list's filters; null: not filtered by it. */
export interface ListFilter {
  state: "open" | "closed" | "all";
  /** The holder: by id, and by login where the row has no id yet. Each filter: undefined filters nothing. */
  holder: PrincipalRef | undefined;
  kind: DecisionKind | undefined;
  subject: number | undefined;
  page: number;
  perPage: number;
}

export function listDecisions(
  sql: SqlStorage,
  f: ListFilter,
): { items: DecisionRecord[]; total: number; version: string } {
  const where: string[] = [];
  const args: SqlStorageValue[] = [];
  if (f.state === "open") where.push("state = 'open'");
  else if (f.state === "closed") where.push("state != 'open'");
  if (f.holder !== undefined) {
    where.push(
      "(holder_id = ? OR (holder_id IS NULL AND lower(holder_login) = ?))",
    );
    args.push(f.holder.id, f.holder.login.toLowerCase());
  }
  if (f.kind !== undefined) {
    where.push("kind = ?");
    args.push(f.kind);
  }
  if (f.subject !== undefined) {
    where.push("subject = ?");
    args.push(f.subject);
  }
  const w = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const per = Math.min(Math.max(f.perPage, 1), PAGE_MAX);
  const head = sql
    .exec<{ n: number; at: number | null }>(
      `SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM decisions ${w}`,
      ...args,
    )
    .one();
  const rows = sql
    .exec<DecisionRow>(
      `SELECT * FROM decisions ${w} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...args,
      per,
      (Math.max(f.page, 1) - 1) * per,
    )
    .toArray();
  return {
    items: rows.map((r) => fromRow(sql, r)),
    total: head.n,
    version: `${head.n}:${head.at ?? 0}`,
  };
}

// ---- events ----

type NotifyReason =
  | "delegated"
  | "mention"
  | "review_requested"
  | "state_change";

function emitDecision(
  db: DecisionDb,
  a: Actor,
  action: string,
  d: DecisionRecord,
  now: number,
  extra: Record<string, unknown>,
  notify: [string, NotifyReason][],
): void {
  const subjectType =
    d.kind === "run_approval"
      ? "CheckSuite"
      : d.kind === "ask" && d.ref === null
        ? "Issue"
        : "PullRequest";
  const subject =
    subjectType === "CheckSuite"
      ? {
          type: "CheckSuite" as const,
          // A run's decision is asked with a title; "" is the column's default.
          title: d.title !== "" ? d.title : `run ${d.subject}`,
          url: `/api/v3/repos/${a.repo}/actions/runs/${d.subject}`,
        }
      : {
          type: subjectType,
          number: d.subject,
          title: d.title,
        };
  const seen = new Set<string>();
  // Each login once; "" (an actor without one) is nobody to tell.
  const participants = notify
    .filter(([l]) => {
      const k = l.toLowerCase();
      if (l === "" || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map(([login, reason]) => ({ login, reason }));
  db.emit(
    a,
    "decision",
    {
      action,
      decision: withDelegators(d),
      actor_id: a.id ?? null,
      on_behalf_of: d.chain[0]?.from ?? null,
      chain: d.chain,
      note: d.note,
      ...extra,
      ...(participants.length > 0 ? { notify: { subject, participants } } : {}),
    },
    now,
  );
  if (subjectType !== "CheckSuite")
    db.timeline(
      a,
      d.subject,
      `decision_${action}`,
      { decision: d.id, kind: d.kind, ...timelineOf(d), ...extra },
      now,
    );
}

function timelineOf(d: DecisionRecord) {
  const last = d.chain[d.chain.length - 1];
  const u = (x: PrincipalRef) => ({ login: x.login, type: x.type ?? "User" });
  return {
    holder: u(d.holder),
    chain: d.chain.map((h) => ({ from: u(h.from), to: u(h.to), note: h.note })),
    ...(last !== undefined
      ? { delegated_to: u(last.to), delegate_note: last.note }
      : {}),
    ...(d.decided_by !== null
      ? { decided_by: u(d.decided_by), outcome: d.state }
      : {}),
    note: d.note,
  };
}

// ---- asking ----

export interface Ask {
  kind: DecisionKind;
  subject: number;
  ref: string | null;
  title: string;
  question?: string | null;
  asked_by: PrincipalRef;
  asked_of: PrincipalRef;
  author?: {
    login: string;
    id: number | null;
    owner: string | null;
    kind: Kind;
  } | null;
}

/** Put a decision to `asked_of`. The same open question to the same person is asked once. */
export function askDecision(
  db: DecisionDb,
  a: Actor,
  q: Ask,
  now: number,
): { decision: DecisionRecord; created: boolean } {
  const dup = db.sql
    .exec<DecisionRow>(
      "SELECT * FROM decisions WHERE kind = ? AND subject = ? AND state = 'open' AND (asked_of_id = ? OR lower(asked_of_login) = ?) AND (question IS ? OR question = ?) LIMIT 1",
      q.kind,
      q.subject,
      q.asked_of.id,
      q.asked_of.login.toLowerCase(),
      q.question ?? null,
      q.question ?? null,
    )
    .toArray()[0];
  if (dup !== undefined)
    return { decision: fromRow(db.sql, dup), created: false };
  const open = db.sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM decisions WHERE subject = ? AND state = 'open'",
      q.subject,
    )
    .one().n;
  if (open >= MAX_OPEN_PER_SUBJECT)
    refuse(422, `at most ${MAX_OPEN_PER_SUBJECT} open decisions per subject`);
  const au = q.author ?? null;
  db.sql.exec(
    `INSERT INTO decisions (kind, subject, ref, title, question, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, asked_of_type,
       holder_id, holder_login, holder_type, author_login, author_id, author_owner, author_kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    q.kind,
    q.subject,
    q.ref,
    q.title,
    q.question ?? null,
    q.asked_by.id,
    q.asked_by.login,
    q.asked_by.type ?? "User",
    q.asked_of.id,
    q.asked_of.login,
    q.asked_of.type ?? "User",
    q.asked_of.id,
    q.asked_of.login,
    q.asked_of.type ?? "User",
    au?.login ?? null,
    au?.id ?? null,
    au?.owner ?? null,
    au?.kind ?? null,
    now,
    now,
  );
  const id = db.sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  const d = getDecision(db.sql, id)!;
  emitDecision(db, a, "asked", d, now, {}, [
    [d.holder.login, d.kind === "review" ? "review_requested" : "mention"],
  ]);
  return { decision: d, created: true };
}

function addHop(
  db: DecisionDb,
  d: DecisionRecord,
  from: PrincipalRef,
  to: PrincipalRef,
  note: string | null,
  now: number,
): Hop {
  const seq = d.chain.length + 1;
  db.sql.exec(
    "INSERT INTO decision_hops (decision, seq, from_id, from_login, from_type, to_id, to_login, to_type, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    d.id,
    seq,
    from.id,
    from.login,
    from.type ?? "User",
    to.id,
    to.login,
    to.type ?? "User",
    note,
    now,
  );
  db.sql.exec(
    "UPDATE decisions SET holder_id = ?, holder_login = ?, holder_type = ?, note = ?, updated_at = ? WHERE id = ?",
    to.id,
    to.login,
    to.type ?? "User",
    note,
    now,
    d.id,
  );
  return { from, to, note, at: now };
}

// ---- acting ----

export interface ActInput {
  id: number;
  action: DecisionAct;
  /** For delegate: the delegate, resolved (id pinned) by the caller. */
  to?: PrincipalRef | null;
  note?: string | null;
}

export interface ActOutcome {
  decision: DecisionRecord;
  result: Extract<DecideResult, { ok: true }>;
  /** The previous holder, when the holder changed (delegate, take back). */
  from: PrincipalRef | null;
}

/**
 * Take `act` on decision `id` as `who` (canDecide first; a refusal rolls nothing back because
 * nothing was written). The kind's own effect (submit the review, enable auto-merge, approve the
 * run, swap requested reviewers) is the caller's, in the same transaction, from the outcome.
 */
export function actOn(
  db: DecisionDb,
  a: Actor,
  who: Decider,
  input: ActInput,
  now: number,
): ActOutcome {
  // Refused past NOTE_CHARS, not cut: the note is the caller's own write.
  if (
    input.note !== undefined &&
    input.note !== null &&
    input.note.length > NOTE_CHARS
  )
    refuse(422, `note is at most ${NOTE_CHARS} characters`);
  let d = getDecision(db.sql, input.id) ?? refuse(404, "decision not found");
  // An id not known yet (null) is pinned the first time its login acts.
  if (
    d.holder.id === null &&
    who.id !== null &&
    d.holder.login.toLowerCase() === who.login.toLowerCase()
  ) {
    db.sql.exec(
      "UPDATE decisions SET holder_id = ? WHERE id = ?",
      who.id,
      d.id,
    );
    if (d.asked_of.id === null)
      db.sql.exec(
        "UPDATE decisions SET asked_of_id = ? WHERE id = ?",
        who.id,
        d.id,
      );
    d = getDecision(db.sql, d.id)!;
  }
  const to = input.to ?? undefined;
  const res = canDecide(
    facts(d),
    who,
    input.action,
    to !== undefined ? { to } : {},
  );
  if (!res.ok) refuse(res.status, res.reason);
  const ok = res as Extract<DecideResult, { ok: true }>;
  const note = input.note ?? null;
  const me: PrincipalRef = {
    id: who.id,
    login: who.login,
    type: who.type === "Bot" ? "Bot" : "User",
  };
  switch (input.action) {
    case "delegate": {
      const from = d.holder;
      addHop(db, d, me, input.to!, note, now);
      d = getDecision(db.sql, d.id)!;
      emitDecision(db, a, "delegated", d, now, {}, [
        [input.to!.login, "delegated"],
        [d.asked_by.login, "state_change"],
      ]);
      return { decision: d, result: ok, from };
    }
    case "take_back": {
      // Back to the one taking it back; the hops after theirs are undone (kept in the events).
      const from = d.holder;
      const mine = d.chain.findIndex((h) => samePrincipal(h.from, who));
      db.sql.exec(
        "DELETE FROM decision_hops WHERE decision = ? AND seq > ?",
        d.id,
        mine,
      );
      db.sql.exec(
        "UPDATE decisions SET holder_id = ?, holder_login = ?, holder_type = ?, note = ?, updated_at = ? WHERE id = ?",
        me.id,
        me.login,
        me.type ?? "User",
        note,
        now,
        d.id,
      );
      d = getDecision(db.sql, d.id)!;
      emitDecision(db, a, "taken_back", d, now, { from: from }, [
        [from.login, "delegated"],
      ]);
      return { decision: d, result: ok, from };
    }
    default: {
      const state = input.action === "approve" ? "approved" : "feedback";
      db.sql.exec(
        "UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_by_type = ?, decided_by_owner = ?, decided_by_owner_id = ?, decided_at = ?, note = ?, counts = ?, updated_at = ? WHERE id = ?",
        state,
        me.id,
        me.login,
        me.type ?? "User",
        who.owner ?? null,
        who.ownerId ?? null,
        now,
        note,
        input.action === "approve" ? (ok.counts ? 1 : 0) : null,
        now,
        d.id,
      );
      d = getDecision(db.sql, d.id)!;
      const tell: [string, NotifyReason][] = [
        [d.asked_by.login, "state_change"],
        ...d.chain.map(
          (h) => [h.from.login, "delegated"] as [string, NotifyReason],
        ),
      ];
      emitDecision(
        db,
        a,
        "decided",
        d,
        now,
        { outcome: state, counts: d.counts },
        tell,
      );
      return { decision: d, result: ok, from: null };
    }
  }
}

/** Close the open decisions of `kind` on `subject` held by `login` (they answered some other way: a review submitted directly). */
export function settleBy(
  db: DecisionDb,
  a: Actor,
  kind: DecisionKind,
  subject: number,
  holderLogin: string,
  state: "approved" | "feedback",
  now: number,
): void {
  const ids = db.sql
    .exec<{ id: number }>(
      // Every one: a subject has at most MAX_OPEN_PER_SUBJECT open (ask refuses past it).
      "SELECT id FROM decisions WHERE kind = ? AND subject = ? AND state = 'open' AND lower(holder_login) = ? LIMIT ?",
      kind,
      subject,
      holderLogin.toLowerCase(),
      MAX_OPEN_PER_SUBJECT,
    )
    .toArray();
  for (const { id } of ids) {
    // The same check as deciding through /decisions: the author's side never settles it.
    const cur = getDecision(db.sql, id)!;
    const who = actorDecider(a);
    const pinned =
      cur.holder.id === null
        ? { ...cur, holder: { ...cur.holder, id: who.id } }
        : cur;
    if (
      !canDecide(
        facts(pinned),
        who,
        state === "approved" ? "approve" : "feedback",
      ).ok
    )
      continue;
    db.sql.exec(
      "UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_at = ?, updated_at = ? WHERE id = ?",
      state,
      a.id ?? null,
      a.name,
      now,
      now,
      id,
    );
    const d = getDecision(db.sql, id)!;
    emitDecision(db, a, "decided", d, now, { outcome: state }, [
      [d.asked_by.login, "state_change"],
    ]);
  }
}

// ---- what the viewer may do ----

/** What the caller may do on a decision (the API's `viewer`). */
export interface Viewer {
  approve:
    | { allowed: true; counts: boolean; reason?: string }
    | { allowed: false; reason: string };
  feedback: { allowed: true } | { allowed: false; reason: string };
  delegate:
    | { allowed: true; suggested: PrincipalRef[]; asker: PrincipalRef | null }
    | { allowed: false; reason: string };
  take_back: { allowed: true } | { allowed: false };
}

/** A decision as the Repo DO returns it over RPC: delegators named, and the caller's `viewer` when there is a caller. */
export type DecisionJson = ReturnType<typeof withDelegators> & {
  viewer?: Viewer;
};

/** Per decision, for the caller: may they approve (and would it count), send feedback, delegate, and to whom. */
export function viewerOf(
  sql: SqlStorage,
  d: DecisionRecord,
  who: Decider,
  suggestions: PrincipalRef[],
): Viewer {
  const f = facts(d);
  const approve = canDecide(f, who, "approve");
  const feedback = canDecide(f, who, "feedback");
  const delegate = canDecide(f, who, "delegate", { to: { id: -1, login: "" } });
  const takeBack = canDecide(f, who, "take_back");
  const inChain = new Set([
    d.asked_of.id,
    ...d.chain.flatMap((h) => [h.from.id, h.to.id]),
  ]);
  const suggested = delegate.ok
    ? [d.asked_by, ...suggestions]
        .filter(
          (x, i, all) =>
            !samePrincipal(x, who) &&
            !inChain.has(x.id) &&
            all.findIndex((y) => y.id === x.id) === i,
        )
        .slice(0, 5)
    : [];
  return {
    approve: approve.ok
      ? {
          allowed: true,
          counts: approve.counts,
          ...(approve.reason !== undefined ? { reason: approve.reason } : {}),
        }
      : { allowed: false, reason: approve.reason },
    feedback: feedback.ok
      ? { allowed: true }
      : { allowed: false, reason: feedback.reason },
    delegate: delegate.ok
      ? {
          allowed: true,
          suggested,
          asker:
            inChain.has(d.asked_by.id) || samePrincipal(d.asked_by, who)
              ? null
              : d.asked_by,
        }
      : { allowed: false, reason: delegate.reason },
    take_back: takeBack.ok ? { allowed: true } : { allowed: false },
  };
}

/** Writers among the direct collaborators, with their pinned ids (for delegate suggestions). */
export function writerSuggestions(sql: SqlStorage, limit = 5): PrincipalRef[] {
  try {
    return sql
      .exec<{ login: string; type: string; account_id: number | null }>(
        "SELECT login, type, account_id FROM collaborators WHERE role IN ('write', 'maintain', 'admin') AND account_id IS NOT NULL ORDER BY login_lc LIMIT ?",
        limit,
      )
      .toArray()
      .map((c) => ({
        id: c.account_id!,
        login: c.login,
        type: c.type === "Bot" ? "Bot" : "User",
      }));
  } catch {
    return [];
  }
}

export const kindType = kindToType;

// ---- run approval (ci/store.ts: a fork's run waiting for approval) ----

/** Decisions from a store with only SQL (CI's): events straight to the outbox; runs have no timeline. */
export function rawDecisionDb(sql: SqlStorage): DecisionDb {
  return {
    sql,
    emit: (a, type, data, at) => {
      const { action, notify, ...payload } = data as Record<string, unknown> & {
        action?: string | undefined;
        notify?: NotifySpec | undefined;
      };
      emitRepoEvent(sql, {
        type,
        action: action ?? null,
        actor: eventActor(a.name, a.kind, a.id ?? null),
        payload,
        at: at ?? Date.now(),
        ...(notify !== undefined ? { notify } : {}),
      });
    },
    timeline: () => {},
  };
}

/**
 * Whom a fork run's approval is asked of: a personal repository's owner, else its first admin,
 * else its first writer (direct grants with a kept id; one bounded SELECT). Undefined: nobody
 * known here, and the run waits for any writer, as before.
 */
function approverHere(sql: SqlStorage): PrincipalRef | undefined {
  const m = readMeta(sql);
  if (m === undefined) return undefined;
  // ownerId: null on a row from before it was kept.
  if (m.ownerType !== "Organization" && m.ownerId !== null)
    return {
      id: m.ownerId,
      login: m.owner,
      type: m.ownerType === "Bot" ? "Bot" : "User",
    };
  const c = sql
    .exec<{ login: string; type: string; id: number }>(
      "SELECT login, type, account_id AS id FROM collaborators WHERE role IN ('admin', 'maintain', 'write') AND account_id IS NOT NULL ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'maintain' THEN 1 ELSE 2 END, login_lc LIMIT 1",
    )
    .toArray()[0];
  return c === undefined
    ? undefined
    : { id: c.id, login: c.login, type: c.type === "Bot" ? "Bot" : "User" };
}

/** A fork's run is held for approval: ask it as a run_approval decision. */
export function askRunApproval(
  sql: SqlStorage,
  run: { id: number; workflow: string },
  pr: { number: number; author: string | null },
  now: number,
): void {
  const of = approverHere(sql);
  if (of === undefined || pr.author === null) return;
  const au = pullAuthor(sql, pr.number);
  const full =
    sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]
      ?.v ?? "";
  const a: Actor = {
    repo: full,
    name: pr.author,
    kind: au?.kind ?? "user",
    id: au?.id ?? null,
  };
  askDecision(
    rawDecisionDb(sql),
    a,
    {
      kind: "run_approval",
      subject: run.id,
      ref: null,
      title: `${run.workflow} for pull request #${pr.number}`,
      asked_by: {
        id: au?.id ?? null,
        login: pr.author,
        type: au?.kind === "agent" ? "Bot" : "User",
      },
      asked_of: of,
      author: {
        login: pr.author,
        id: au?.id ?? null,
        owner: au?.owner ?? null,
        kind: au?.kind ?? "user",
      },
    },
    now,
  );
}

/**
 * Someone approves a fork's run (POST actions/runs/{id}/approve; the route checked write). The
 * author rule by canDecide: the pull request's author and its Bots never let its code run,
 * delegated or not. Then the run's open approval decision is settled by them
 * (decided_by, with its chain). Returns the refusal, or null.
 */
export function approveRun(
  sql: SqlStorage,
  runId: number,
  prNumber: number | null,
  approver: {
    id?: number | undefined;
    login: string;
    type: string;
    owner?: string | null;
    ownerId?: number | null;
  },
  now: number,
): string | null {
  const who: Decider = {
    id: deciderId(approver.id),
    login: approver.login,
    type: approver.type === "Bot" ? "Bot" : "User",
    ...deciderOwner(approver.owner, approver.ownerId),
    role: "write",
  };
  // The author rule by canDecide itself (one entry point, as reviewCheck): the approver as a
  // synthetic holder of a run_approval on the PR's base.
  const au = prNumber === null ? undefined : pullAuthor(sql, prNumber);
  if (au !== undefined) {
    const me: PrincipalRef = { id: who.id, login: who.login };
    const f: DecisionFacts = {
      kind: "run_approval",
      ref: au.target,
      state: "open",
      asked_of: me,
      holder: me,
      chain: [],
      author: { login: au.login, id: au.id },
    };
    const c = canDecide(f, who, "approve");
    // With write given (the route checked it), the author rule is the only refusal left.
    if (!c.ok)
      return "the pull request's author (or its own agent) can't approve its own run";
  }
  let rows: { id: number }[];
  try {
    rows = sql
      .exec<{ id: number }>(
        "SELECT * FROM decisions WHERE kind = 'run_approval' AND subject = ? AND state = 'open' LIMIT 1",
        runId,
      )
      .toArray();
  } catch {
    return null;
  }
  const db = rawDecisionDb(sql);
  const a: Actor = {
    repo: "",
    name: approver.login,
    kind: who.type === "Bot" ? "agent" : "user",
    ...(approver.id !== undefined ? { id: approver.id } : {}),
    owner: approver.owner ?? null,
    ownerId: who.ownerId ?? null,
  };
  for (const r of rows) {
    const d = getDecision(sql, r.id)!;
    // The holder decides as itself (its chain recorded); anyone else with write answers it directly.
    const asHolder =
      sameId(d.holder.id, who.id) ||
      (d.holder.id === null &&
        d.holder.login.toLowerCase() === who.login.toLowerCase());
    const f = asHolder
      ? facts({ ...d, holder: { ...d.holder, id: who.id } })
      : { ...facts(d), holder: { id: who.id, login: who.login }, chain: [] };
    if (!canDecide(f, who, "approve").ok) continue;
    sql.exec(
      "UPDATE decisions SET state = 'approved', decided_by_id = ?, decided_by_login = ?, decided_by_type = ?, decided_by_owner = ?, decided_by_owner_id = ?, decided_at = ?, counts = 1, updated_at = ? WHERE id = ?",
      who.id,
      who.login,
      who.type,
      who.owner,
      who.ownerId ?? null,
      now,
      now,
      d.id,
    );
    const done = getDecision(sql, d.id)!;
    emitDecision(db, a, "decided", done, now, { outcome: "approved" }, [
      [done.asked_by.login, "state_change"],
      ...done.chain.map(
        (h) => [h.from.login, "delegated"] as [string, NotifyReason],
      ),
    ]);
  }
  return null;
}
