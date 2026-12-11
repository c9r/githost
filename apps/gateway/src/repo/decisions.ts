// Decisions and delegation (program repository, projects/platform/notebooks/delegation.md).
//
// A Decision is a question put to a person or agent (a review, a merge, a fork run's approval,
// a free-form ask), kept in the Repo DO beside the thing it decides. Each offers approve,
// feedback and delegate; delegating hands the decision on (≤ MAX_CHAIN hops, no cycles), and the
// result is attributed to whoever decides, under the chain of delegations. Standing rules
// (decision_rules, part of the access policy) delegate a matching decision as it is asked.
//
// Everything here is synchronous, inside the Repo DO's transaction, so asking, delegating and
// deciding cost no subrequest of their own. canDecide (auth/can.ts) decides who may do what.
// Principals are (id, login): acts match by id; an id of 0 is "not yet known" (a review request
// for a collaborator granted before ids were kept), pinned the first time that login acts.

import { matchesAny } from "../patterns";
import { canDecide, type DecideResult, type Decider, type DecisionAct, type DecisionFacts, type DecisionKind, MAX_CHAIN, type PrincipalRef } from "../auth/can";
import type { Kind } from "../registry";
import { refuse, timeline as issueTimeline, type Db } from "../issues/store";

/** The most standing rules one delegator keeps in one repository. */
export const MAX_RULES_PER_DELEGATOR = 20;
/** Open decisions one subject may have (a review request per reviewer, a merge, asks). */
const MAX_OPEN_PER_SUBJECT = 50;
export const PAGE_MAX = 100;
/** Expiry warnings: 7 days and 1 day before a standing rule lapses. */
export const WARN_AT = [7 * 86_400_000, 86_400_000] as const;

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
    note TEXT, rule_id INTEGER, self_approval INTEGER NOT NULL DEFAULT 0, counts INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decisions_holder ON decisions(state, holder_id, updated_at);
  CREATE INDEX IF NOT EXISTS decisions_subject ON decisions(kind, subject, state);
  CREATE TABLE IF NOT EXISTS decision_hops (
    decision INTEGER NOT NULL, seq INTEGER NOT NULL,
    from_id INTEGER NOT NULL, from_login TEXT NOT NULL, from_type TEXT NOT NULL DEFAULT 'User',
    to_id INTEGER NOT NULL, to_login TEXT NOT NULL, to_type TEXT NOT NULL DEFAULT 'User',
    note TEXT, rule_id INTEGER, at INTEGER NOT NULL,
    PRIMARY KEY (decision, seq)
  );
  CREATE TABLE IF NOT EXISTS decision_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delegator_id INTEGER NOT NULL, delegator_login TEXT NOT NULL,
    delegate_id INTEGER NOT NULL, delegate_login TEXT NOT NULL, delegate_type TEXT NOT NULL DEFAULT 'User',
    kinds TEXT NOT NULL, refs TEXT NOT NULL, expires_at INTEGER, note TEXT,
    warned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decision_rules_delegator ON decision_rules(delegator_id);
  CREATE TABLE IF NOT EXISTS decision_settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export interface Hop {
  from: PrincipalRef;
  to: PrincipalRef;
  note: string | null;
  standing_rule: number | null;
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
  author: { login: string; id: number | null; owner: string | null; kind: Kind } | null;
  decided_by: PrincipalRef | null;
  decided_at: number | null;
  note: string | null;
  standing_rule: number | null;
  self_approval: boolean;
  /** Whether an approval counted toward the requirement (null until approved). */
  counts: boolean | null;
  created_at: number;
  updated_at: number;
}

export interface Rule {
  id: number;
  delegator: PrincipalRef;
  delegate: PrincipalRef;
  kinds: DecisionKind[];
  refs: string[];
  expires_at: number | null;
  note: string | null;
  created_at: number;
}

export interface Settings {
  allow_delegated_self_approval: string[];
  standing: boolean;
}

/** The DO's side of a store write: SQL plus emit (with the issue/pull request timeline). */
export interface DecisionDb {
  sql: SqlStorage;
  emit(a: { repo: string; name: string; kind: Kind; id?: number }, type: string, data: Record<string, unknown>, at?: number): void;
  /** Append to an issue or pull request's timeline (issues/store.ts timeline). */
  timeline(a: { repo: string; name: string; kind: Kind; id?: number }, n: number, event: string, data: Record<string, unknown>, now: number): void;
}

type Row = Record<string, SqlStorageValue>;
const p = (id: unknown, login: unknown, type: unknown): PrincipalRef => ({ id: Number(id), login: String(login), type: type === "Bot" ? "Bot" : "User" });
const kindToType = (k: Kind | string | undefined) => (k === "agent" ? "Bot" : "User");

export function migrateDecisions(sql: SqlStorage): void {
  sql.exec(DECISIONS_SCHEMA);
  // A review submitted through a decision: who delegated it (JSON logins) and whether it was a
  // self-approval under allow_delegated_self_approval (pulls/gate.ts counts those).
  for (const col of ["delegated_by TEXT", "self_approval INTEGER NOT NULL DEFAULT 0"]) {
    try {
      sql.exec(`ALTER TABLE verdicts ADD COLUMN ${col}`);
    } catch {
      // there already, or no verdicts table in this DO
    }
  }
}

/** A collab store's Db as decisions need it (the issue or pull request timeline included). */
export function decisionDbOf(db: Db): DecisionDb {
  return { sql: db.sql, emit: (a, t, d, at) => db.emit(a as never, t, d, at), timeline: (a, n, e, d, now) => issueTimeline(db, a as never, n, e, d, now) };
}

/** A login's pinned id from the access table (0: not known yet, pinned when they act). */
function idOf(sql: SqlStorage, login: string): number {
  try {
    return sql.exec<{ id: number | null }>("SELECT account_id AS id FROM collaborators WHERE login_lc = ?", login.toLowerCase()).toArray()[0]?.id ?? 0;
  } catch {
    return 0;
  }
}

/**
 * A reviewer was requested on pull request `n` (pulls/store.ts requestReviewers): ask them a
 * review decision. Returns the standing rule's hop when one delegated it at once (the caller
 * then requests the delegate instead).
 */
export function askReview(db: Db, a: Actor, n: number, pull: { title: string; target: string; author: string; authorKind: Kind }, reviewer: { login: string; kind: Kind }, now: number): Hop | null {
  const r = askDecision(decisionDbOf(db), a, {
    kind: "review",
    subject: n,
    ref: pull.target,
    title: pull.title,
    asked_by: { id: a.id ?? idOf(db.sql, a.name), login: a.name, type: kindToType(a.kind) },
    asked_of: { id: idOf(db.sql, reviewer.login), login: reviewer.login, type: kindToType(reviewer.kind) },
    author: { login: pull.author, id: null, owner: null, kind: pull.authorKind },
  }, now);
  return r.ruleHop;
}

/** The request was removed, or the pull request closed: its open review decisions held by `login` (all, if null) are withdrawn. */
export function withdrawReview(db: Db, n: number, login: string | null, now: number): void {
  if (login === null) db.sql.exec("UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE subject = ? AND state = 'open' AND kind IN ('review', 'merge')", now, n);
  else db.sql.exec("UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE kind = 'review' AND subject = ? AND state = 'open' AND lower(holder_login) = ?", now, n, login.toLowerCase());
}

// ---- settings ----

export function settings(sql: SqlStorage): Settings {
  const out: Settings = { allow_delegated_self_approval: [], standing: true };
  for (const r of sql.exec<{ k: string; v: string }>("SELECT k, v FROM decision_settings")) {
    if (r.k === "allow_delegated_self_approval") out.allow_delegated_self_approval = JSON.parse(r.v);
    if (r.k === "standing") out.standing = r.v === "1";
  }
  return out;
}

export function putSettings(db: DecisionDb, a: Actor, s: Partial<Settings>, now: number): Settings {
  const before = settings(db.sql);
  if (s.allow_delegated_self_approval !== undefined)
    db.sql.exec("INSERT OR REPLACE INTO decision_settings (k, v) VALUES ('allow_delegated_self_approval', ?)", JSON.stringify(s.allow_delegated_self_approval.slice(0, 20)));
  if (s.standing !== undefined) db.sql.exec("INSERT OR REPLACE INTO decision_settings (k, v) VALUES ('standing', ?)", s.standing ? "1" : "0");
  const after = settings(db.sql);
  db.emit(a, "decision_settings", { action: "edited", changes: { from: before, to: after } }, now);
  return after;
}

// ---- records ----

export type Actor = { repo: string; name: string; kind: Kind; id?: number };

function hops(sql: SqlStorage, id: number): Hop[] {
  return sql
    .exec<Row>("SELECT * FROM decision_hops WHERE decision = ? ORDER BY seq LIMIT ?", id, MAX_CHAIN)
    .toArray()
    .map((h) => ({ from: p(h.from_id, h.from_login, h.from_type), to: p(h.to_id, h.to_login, h.to_type), note: (h.note as string) ?? null, standing_rule: (h.rule_id as number) ?? null, at: h.at as number }));
}

function fromRow(sql: SqlStorage, r: Row): DecisionRecord {
  return {
    id: r.id as number,
    kind: r.kind as DecisionKind,
    subject: r.subject as number,
    ref: (r.ref as string) ?? null,
    title: r.title as string,
    question: (r.question as string) ?? null,
    state: r.state as DecisionRecord["state"],
    asked_by: p(r.asked_by_id, r.asked_by_login, r.asked_by_type),
    asked_of: p(r.asked_of_id, r.asked_of_login, r.asked_of_type),
    holder: p(r.holder_id, r.holder_login, r.holder_type),
    chain: hops(sql, r.id as number),
    author: r.author_login ? { login: r.author_login as string, id: (r.author_id as number) ?? null, owner: (r.author_owner as string) ?? null, kind: (r.author_kind as Kind) ?? "human" } : null,
    decided_by: r.decided_by_id != null ? p(r.decided_by_id, r.decided_by_login, "User") : null,
    decided_at: (r.decided_at as number) ?? null,
    note: (r.note as string) ?? null,
    standing_rule: (r.rule_id as number) ?? null,
    self_approval: r.self_approval === 1,
    counts: r.counts == null ? null : r.counts === 1,
    created_at: r.created_at as number,
    updated_at: r.updated_at as number,
  };
}

export function getDecision(sql: SqlStorage, id: number): DecisionRecord | null {
  const r = sql.exec<Row>("SELECT * FROM decisions WHERE id = ?", id).toArray()[0];
  return r ? fromRow(sql, r) : null;
}

export function facts(d: DecisionRecord): DecisionFacts {
  return {
    kind: d.kind,
    ref: d.ref,
    state: d.state,
    asked_of: d.asked_of,
    holder: d.holder,
    chain: d.chain.map((h) => ({ from: h.from, to: h.to })),
    author: d.author ? { login: d.author.login, id: d.author.id, owner: d.author.owner } : null,
  };
}

/** The decision with the delegators named (`delegated_by`), as events and the API show it. */
export function withDelegators(d: DecisionRecord) {
  return { ...d, delegated_by: d.chain.map((h) => h.from) };
}

export interface ListFilter {
  state: "open" | "closed" | "all";
  /** The holder: by id (0: match by login only). */
  holder?: PrincipalRef | null;
  kind?: DecisionKind | null;
  subject?: number | null;
  page: number;
  perPage: number;
}

export function listDecisions(sql: SqlStorage, f: ListFilter): { items: DecisionRecord[]; total: number; version: string } {
  const where: string[] = [];
  const args: SqlStorageValue[] = [];
  if (f.state === "open") where.push("state = 'open'");
  else if (f.state === "closed") where.push("state != 'open'");
  if (f.holder) {
    where.push("(holder_id = ? OR (holder_id = 0 AND lower(holder_login) = ?))");
    args.push(f.holder.id, f.holder.login.toLowerCase());
  }
  if (f.kind) (where.push("kind = ?"), args.push(f.kind));
  if (f.subject != null) (where.push("subject = ?"), args.push(f.subject));
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const per = Math.min(Math.max(f.perPage, 1), PAGE_MAX);
  const head = sql.exec<{ n: number; at: number | null }>(`SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM decisions ${w}`, ...args).one();
  const rows = sql.exec<Row>(`SELECT * FROM decisions ${w} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, per, (Math.max(f.page, 1) - 1) * per).toArray();
  return { items: rows.map((r) => fromRow(sql, r)), total: head.n, version: `${head.n}:${head.at ?? 0}` };
}

// ---- events ----

type NotifyReason = "delegated" | "mention" | "review_requested" | "state_change";

function emitDecision(db: DecisionDb, a: Actor, action: string, d: DecisionRecord, now: number, extra: Record<string, unknown>, notify: [string, NotifyReason][]): void {
  const subjectType = d.kind === "run_approval" ? "CheckSuite" : d.kind === "ask" && d.ref === null ? "Issue" : "PullRequest";
  const subject =
    subjectType === "CheckSuite"
      ? { type: "CheckSuite" as const, title: d.title || `run ${d.subject}`, url: `/api/v3/repos/${a.repo}/actions/runs/${d.subject}` }
      : { type: subjectType as "Issue" | "PullRequest", number: d.subject, title: d.title };
  const seen = new Set<string>();
  const participants = notify.filter(([l]) => l && !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase())).map(([login, reason]) => ({ login, reason }));
  db.emit(a, "decision", {
    action,
    decision: withDelegators(d),
    actor_id: a.id ?? 0,
    on_behalf_of: d.chain.length ? d.chain[0].from : null,
    chain: d.chain,
    note: d.note,
    standing_rule: d.standing_rule,
    ...extra,
    ...(participants.length ? { notify: { subject, participants } } : {}),
  }, now);
  if (subjectType !== "CheckSuite") db.timeline(a, d.subject, `decision_${action}`, { decision: d.id, kind: d.kind, ...timelineOf(d), ...extra }, now);
}

function timelineOf(d: DecisionRecord) {
  const last = d.chain[d.chain.length - 1];
  return {
    holder: d.holder.login,
    delegated_by: d.chain.map((h) => h.from.login),
    ...(last ? { delegated_to: last.to.login, delegate_note: last.note, standing_rule: last.standing_rule } : {}),
    ...(d.decided_by ? { decided_by: d.decided_by.login, outcome: d.state } : {}),
    ...(d.self_approval ? { self_approval: true } : {}),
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
  author?: { login: string; id: number | null; owner: string | null; kind: Kind } | null;
}

/**
 * Put a decision to `asked_of`; a matching standing rule delegates it at once (attributed to the
 * rule, and the delegator is told). The same open question to the same person is asked once.
 * Returns the decision and, when a rule applied, the hop it made (a review's caller swaps
 * requested reviewers on it).
 */
export function askDecision(db: DecisionDb, a: Actor, q: Ask, now: number): { decision: DecisionRecord; ruleHop: Hop | null; created: boolean } {
  const dup = db.sql
    .exec<Row>(
      "SELECT * FROM decisions WHERE kind = ? AND subject = ? AND state = 'open' AND (asked_of_id = ? AND asked_of_id != 0 OR lower(asked_of_login) = ?) AND (question IS ? OR question = ?) LIMIT 1",
      q.kind, q.subject, q.asked_of.id, q.asked_of.login.toLowerCase(), q.question ?? null, q.question ?? null,
    )
    .toArray()[0];
  if (dup) return { decision: fromRow(db.sql, dup), ruleHop: null, created: false };
  const open = db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decisions WHERE subject = ? AND state = 'open'", q.subject).one().n;
  if (open >= MAX_OPEN_PER_SUBJECT) refuse(422, `at most ${MAX_OPEN_PER_SUBJECT} open decisions per subject`);
  const au = q.author ?? null;
  db.sql.exec(
    `INSERT INTO decisions (kind, subject, ref, title, question, asked_by_id, asked_by_login, asked_by_type, asked_of_id, asked_of_login, asked_of_type,
       holder_id, holder_login, holder_type, author_login, author_id, author_owner, author_kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    q.kind, q.subject, q.ref, q.title, q.question ?? null,
    q.asked_by.id, q.asked_by.login, q.asked_by.type ?? "User",
    q.asked_of.id, q.asked_of.login, q.asked_of.type ?? "User",
    q.asked_of.id, q.asked_of.login, q.asked_of.type ?? "User",
    au?.login ?? null, au?.id ?? null, au?.owner ?? null, au?.kind ?? null, now, now,
  );
  const id = db.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
  let d = getDecision(db.sql, id)!;
  emitDecision(db, a, "asked", d, now, {}, [[d.holder.login, d.kind === "review" ? "review_requested" : "mention"]]);
  const rule = settings(db.sql).standing ? matchRule(db.sql, d, now) : null;
  if (!rule) return { decision: d, ruleHop: null, created: true };
  // A standing rule: delegated as asked, attributed to the rule, never to an author-ish delegate
  // the author rule would refuse anyway (canDecide still checks the delegate when it decides).
  const hop = addHop(db, d, d.asked_of, rule.delegate, rule.note, rule.id, now);
  d = getDecision(db.sql, id)!;
  const ruleActor: Actor = { repo: a.repo, name: rule.delegator.login, kind: "human", id: rule.delegator.id };
  emitDecision(db, ruleActor, "delegated", d, now, { standing_rule: rule.id }, [
    [rule.delegate.login, "delegated"],
    [rule.delegator.login, "delegated"],
  ]);
  return { decision: d, ruleHop: hop, created: true };
}

function matchRule(sql: SqlStorage, d: DecisionRecord, now: number): Rule | null {
  const rows = sql
    .exec<Row>(
      "SELECT * FROM decision_rules WHERE (delegator_id = ? AND delegator_id != 0 OR lower(delegator_login) = ?) AND (expires_at IS NULL OR expires_at > ?) ORDER BY id LIMIT ?",
      d.asked_of.id, d.asked_of.login.toLowerCase(), now, MAX_RULES_PER_DELEGATOR,
    )
    .toArray()
    .map(ruleOf);
  return (
    rows.find(
      (r) =>
        r.kinds.includes(d.kind) &&
        (r.refs.length === 0 || (d.ref !== null && matchesAny(d.ref, r.refs))) &&
        r.delegate.id !== d.asked_of.id,
    ) ?? null
  );
}

function addHop(db: DecisionDb, d: DecisionRecord, from: PrincipalRef, to: PrincipalRef, note: string | null, ruleId: number | null, now: number): Hop {
  const seq = d.chain.length + 1;
  db.sql.exec(
    "INSERT INTO decision_hops (decision, seq, from_id, from_login, from_type, to_id, to_login, to_type, note, rule_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    d.id, seq, from.id, from.login, from.type ?? "User", to.id, to.login, to.type ?? "User", note, ruleId, now,
  );
  db.sql.exec(
    "UPDATE decisions SET holder_id = ?, holder_login = ?, holder_type = ?, rule_id = COALESCE(?, rule_id), note = ?, updated_at = ? WHERE id = ?",
    to.id, to.login, to.type ?? "User", ruleId, note, now, d.id,
  );
  return { from, to, note, standing_rule: ruleId, at: now };
}

// ---- acting ----

export interface ActInput {
  id: number;
  action: DecisionAct;
  /** For delegate: the delegate, resolved (id pinned) by the caller. */
  to?: PrincipalRef | null;
  note?: string | null;
  /** The author's id and owner, when the caller resolved them for this act. */
  author?: { id: number | null; owner: string | null } | null;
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
export function actOn(db: DecisionDb, a: Actor, who: Decider, input: ActInput, now: number): ActOutcome {
  let d = getDecision(db.sql, input.id) ?? refuse(404, "decision not found");
  // An id not known yet (0) is pinned the first time its login acts.
  if (d.holder.id === 0 && d.holder.login.toLowerCase() === who.login.toLowerCase()) {
    db.sql.exec("UPDATE decisions SET holder_id = ? WHERE id = ?", who.id, d.id);
    if (d.asked_of.id === 0) db.sql.exec("UPDATE decisions SET asked_of_id = ? WHERE id = ?", who.id, d.id);
    d = getDecision(db.sql, d.id)!;
  }
  if (input.author && d.author) {
    db.sql.exec("UPDATE decisions SET author_id = COALESCE(author_id, ?), author_owner = COALESCE(author_owner, ?) WHERE id = ?", input.author.id, input.author.owner, d.id);
    d = getDecision(db.sql, d.id)!;
  }
  const s = settings(db.sql);
  const res = canDecide(facts(d), who, input.action, { allowSelf: s.allow_delegated_self_approval, to: input.to ?? undefined });
  if (!res.ok) refuse(res.status, res.reason);
  const ok = res as Extract<DecideResult, { ok: true }>;
  const note = input.note?.slice(0, 2000) ?? null;
  const me: PrincipalRef = { id: who.id, login: who.login, type: who.type === "Bot" ? "Bot" : "User" };
  switch (input.action) {
    case "delegate": {
      const from = d.holder;
      addHop(db, d, me, input.to!, note, null, now);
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
      const mine = d.chain.findIndex((h) => h.from.id === who.id);
      db.sql.exec("DELETE FROM decision_hops WHERE decision = ? AND seq > ?", d.id, mine);
      db.sql.exec("UPDATE decisions SET holder_id = ?, holder_login = ?, holder_type = ?, note = ?, rule_id = NULL, updated_at = ? WHERE id = ?", me.id, me.login, me.type ?? "User", note, now, d.id);
      d = getDecision(db.sql, d.id)!;
      emitDecision(db, a, "taken_back", d, now, { from: from }, [[from.login, "delegated"]]);
      return { decision: d, result: ok, from };
    }
    default: {
      const state = input.action === "approve" ? "approved" : "feedback";
      db.sql.exec(
        "UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_at = ?, note = ?, self_approval = ?, counts = ?, updated_at = ? WHERE id = ?",
        state, me.id, me.login, now, note, ok.selfApproval ? 1 : 0, input.action === "approve" ? (ok.counts ? 1 : 0) : null, now, d.id,
      );
      d = getDecision(db.sql, d.id)!;
      const tell: [string, NotifyReason][] = [[d.asked_by.login, "state_change"], ...d.chain.map((h) => [h.from.login, "delegated"] as [string, NotifyReason])];
      emitDecision(db, a, "decided", d, now, { outcome: state, counts: d.counts, ...(ok.selfApproval ? { self_approval: true, audit: "self-approval under delegation (allow_delegated_self_approval)" } : {}) }, tell);
      return { decision: d, result: ok, from: null };
    }
  }
}

/** Close the open decisions of `kind` on `subject` held by `login` (they answered some other way: a review submitted directly). */
export function settleBy(db: DecisionDb, a: Actor, kind: DecisionKind, subject: number, holderLogin: string, state: "approved" | "feedback", now: number): void {
  const ids = db.sql
    .exec<{ id: number }>("SELECT id FROM decisions WHERE kind = ? AND subject = ? AND state = 'open' AND lower(holder_login) = ? LIMIT 10", kind, subject, holderLogin.toLowerCase())
    .toArray();
  for (const { id } of ids) {
    db.sql.exec("UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_at = ?, updated_at = ? WHERE id = ?", state, a.id ?? 0, a.name, now, now, id);
    const d = getDecision(db.sql, id)!;
    emitDecision(db, a, "decided", d, now, { outcome: state }, [[d.asked_by.login, "state_change"]]);
  }
}

/** Open decisions of `kind` on `subject` are withdrawn (the pull request closed, the run finished). */
export function withdraw(db: DecisionDb, a: Actor, kind: DecisionKind, subject: number, now: number): void {
  db.sql.exec("UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE kind = ? AND subject = ? AND state = 'open'", now, kind, subject);
}

// ---- what the viewer may do ----

/** Per decision, for the caller: may they approve (and would it count), send feedback, delegate, and to whom. */
export function viewerOf(sql: SqlStorage, d: DecisionRecord, who: Decider, s: Settings, suggestions: PrincipalRef[]) {
  const f = facts(d);
  const approve = canDecide(f, who, "approve", { allowSelf: s.allow_delegated_self_approval });
  const feedback = canDecide(f, who, "feedback");
  const delegate = canDecide(f, who, "delegate", { to: { id: -1, login: "" } });
  const takeBack = canDecide(f, who, "take_back");
  const inChain = new Set([d.asked_of.id, ...d.chain.flatMap((h) => [h.from.id, h.to.id])]);
  const suggested = delegate.ok
    ? [d.asked_by, ...suggestions].filter((x, i, all) => x.id !== who.id && !inChain.has(x.id) && all.findIndex((y) => y.id === x.id) === i).slice(0, 5)
    : [];
  return {
    approve: approve.ok ? { allowed: true, counts: approve.counts, ...(approve.reason ? { reason: approve.reason } : {}), ...(approve.selfApproval ? { self_approval: true } : {}) } : { allowed: false, reason: approve.reason },
    feedback: feedback.ok ? { allowed: true } : { allowed: false, reason: feedback.reason },
    delegate: delegate.ok ? { allowed: true, suggested, asker: inChain.has(d.asked_by.id) || d.asked_by.id === who.id ? null : d.asked_by } : { allowed: false, reason: delegate.reason },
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
      .map((c) => ({ id: c.account_id!, login: c.login, type: c.type === "Bot" ? "Bot" : "User" }));
  } catch {
    return [];
  }
}

// ---- standing rules ----

function ruleOf(r: Row): Rule {
  return {
    id: r.id as number,
    delegator: p(r.delegator_id, r.delegator_login, "User"),
    delegate: p(r.delegate_id, r.delegate_login, r.delegate_type),
    kinds: JSON.parse(r.kinds as string),
    refs: JSON.parse(r.refs as string),
    expires_at: (r.expires_at as number) ?? null,
    note: (r.note as string) ?? null,
    created_at: r.created_at as number,
  };
}

/** A rule as the API shows it, with when it lapses and whether it warns now. */
export function ruleJson(r: Rule, now: number) {
  const left = r.expires_at === null ? null : r.expires_at - now;
  return {
    ...r,
    expires_in_days: left === null ? null : Math.max(0, Math.ceil(left / 86_400_000)),
    expiring: left !== null && left <= WARN_AT[0],
  };
}

export function listRules(sql: SqlStorage, delegator: PrincipalRef | null): Rule[] {
  const rows = delegator
    ? sql.exec<Row>("SELECT * FROM decision_rules WHERE delegator_id = ? ORDER BY id LIMIT ?", delegator.id, MAX_RULES_PER_DELEGATOR)
    : sql.exec<Row>("SELECT * FROM decision_rules ORDER BY id LIMIT 500");
  return rows.toArray().map(ruleOf);
}

export function createRule(db: DecisionDb, a: Actor, r: Omit<Rule, "id" | "created_at">, now: number): Rule {
  if (!settings(db.sql).standing) refuse(403, "standing delegation is turned off in this repository");
  const n = db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM decision_rules WHERE delegator_id = ?", r.delegator.id).one().n;
  if (n >= MAX_RULES_PER_DELEGATOR) refuse(422, `at most ${MAX_RULES_PER_DELEGATOR} standing delegations per person per repository`);
  if (r.delegate.id === r.delegator.id) refuse(422, "delegate: you already decide these");
  if (r.expires_at !== null && r.expires_at <= now) refuse(422, "expires_at is in the past");
  db.sql.exec(
    "INSERT INTO decision_rules (delegator_id, delegator_login, delegate_id, delegate_login, delegate_type, kinds, refs, expires_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.delegator.id, r.delegator.login, r.delegate.id, r.delegate.login, r.delegate.type ?? "User", JSON.stringify(r.kinds), JSON.stringify(r.refs), r.expires_at, r.note, now,
  );
  const id = db.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
  const rule = ruleOf(db.sql.exec<Row>("SELECT * FROM decision_rules WHERE id = ?", id).one());
  db.emit(a, "decision_rule", { action: "created", rule: ruleJson(rule, now), notify: { subject: { type: "Discussion", title: `standing delegation: ${rule.kinds.join(", ")}`, url: "" }, participants: [{ login: rule.delegate.login, reason: "delegated" }] } }, now);
  return rule;
}

export function deleteRule(db: DecisionDb, a: Actor, id: number, by: PrincipalRef, admin: boolean, now: number): boolean {
  const r = db.sql.exec<Row>("SELECT * FROM decision_rules WHERE id = ?", id).toArray()[0];
  if (!r) return false;
  const rule = ruleOf(r);
  if (rule.delegator.id !== by.id && !admin) refuse(403, "only the delegator (or a repository admin) removes a standing delegation");
  db.sql.exec("DELETE FROM decision_rules WHERE id = ?", id);
  db.emit(a, "decision_rule", { action: "deleted", rule: ruleJson(rule, now) }, now);
  return true;
}

/**
 * The alarm's part: warn 7 days and 1 day before a rule lapses (`decision_rule` `expiring`, the
 * delegator and delegate notified), and remove lapsed rules (`expired`). Bounded per call; returns
 * when it next needs to run, or null.
 */
export function ruleAlarm(db: DecisionDb, a: Actor, now: number): number | null {
  const rows = db.sql
    .exec<Row>("SELECT * FROM decision_rules WHERE expires_at IS NOT NULL AND (expires_at <= ? OR (warned < 1 AND expires_at - ? <= ?) OR (warned < 2 AND expires_at - ? <= ?)) ORDER BY expires_at LIMIT 50", now, now, WARN_AT[0], now, WARN_AT[1])
    .toArray();
  for (const r of rows) {
    const rule = ruleOf(r);
    const tell = { subject: { type: "Discussion" as const, title: `standing delegation to ${rule.delegate.login}`, url: "" }, participants: [{ login: rule.delegator.login, reason: "delegated" as const, self: true }, { login: rule.delegate.login, reason: "delegated" as const }] };
    if (rule.expires_at! <= now) {
      db.sql.exec("DELETE FROM decision_rules WHERE id = ?", rule.id);
      db.emit(a, "decision_rule", { action: "expired", rule: ruleJson(rule, now), notify: tell }, now);
    } else {
      const warned = rule.expires_at! - now <= WARN_AT[1] ? 2 : 1;
      db.sql.exec("UPDATE decision_rules SET warned = ? WHERE id = ?", warned, rule.id);
      db.emit(a, "decision_rule", { action: "expiring", rule: ruleJson(rule, now), notify: tell }, now);
    }
  }
  return nextRuleDue(db.sql, now);
}

export function nextRuleDue(sql: SqlStorage, now: number): number | null {
  const r = sql
    .exec<{ at: number | null }>(
      `SELECT MIN(CASE WHEN warned < 1 THEN max(expires_at - ?, ?) WHEN warned < 2 THEN max(expires_at - ?, ?) ELSE expires_at END) AS at
       FROM decision_rules WHERE expires_at IS NOT NULL`,
      WARN_AT[0], now, WARN_AT[1], now,
    )
    .one().at;
  return r === null ? null : Math.max(r, now + 1000);
}

export const kindType = kindToType;
