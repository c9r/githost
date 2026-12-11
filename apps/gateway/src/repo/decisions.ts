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
import { canDecide, isAuthorish, type DecideResult, type Decider, type DecisionAct, type DecisionFacts, type DecisionKind, MAX_CHAIN, type PrincipalRef } from "../auth/can";
import type { Kind } from "../registry";
import { readMeta } from "./access";
import { actorOf as eventActor, emit as emitRepoEvent, type NotifySpec } from "../events/emit";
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
  /** The decider's owner when it is a Bot (the author rule when auto-merge rechecks it). */
  decided_by_owner: string | null;
  decided_at: number | null;
  note: string | null;
  standing_rule: number | null;
  self_approval: boolean;
  /** Whether an approval counted toward the requirement (null until approved). */
  counts: boolean | null;
  /** A merge decision: the head it approved. */
  head: string | null;
  created_at: number;
  updated_at: number;
}

export interface Rule {
  id: number;
  delegator: PrincipalRef;
  delegate: PrincipalRef;
  /** The delegate's owner when it is a Bot (the author rule at ask time). */
  delegateOwner: string | null;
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
  // The reviewer's id and Bot owner, so the gate can apply the author rule (isAuthorish).
  // The pull request's author id and Bot owner, kept at open (pulls/store.ts openPull).
  for (const [t, col] of [
    ["verdicts", "delegated_by TEXT"],
    ["verdicts", "self_approval INTEGER NOT NULL DEFAULT 0"],
    ["verdicts", "by_id INTEGER"],
    ["verdicts", "by_owner TEXT"],
    ["reviews", "author_id INTEGER"],
    ["reviews", "author_owner TEXT"],
    ["decisions", "head TEXT"],
    ["decisions", "decided_by_type TEXT"],
    ["decisions", "decided_by_owner TEXT"],
    ["decision_rules", "delegate_owner TEXT"],
  ]) {
    try {
      sql.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
    } catch {
      // there already, or no such table in this DO
    }
  }
}

/** A pull request's author as the author rule needs it (id and Bot owner kept at open; null on older rows). */
export function pullAuthor(sql: SqlStorage, n: number): { login: string; id: number | null; owner: string | null; kind: Kind; target: string } | null {
  const r = sql
    .exec<{ author: string; author_kind: Kind; author_id: number | null; author_owner: string | null; target: string }>(
      "SELECT author, author_kind, author_id, author_owner, target FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  return r ? { login: r.author, id: r.author_id ?? null, owner: r.author_owner ?? null, kind: r.author_kind, target: r.target } : null;
}

/**
 * A verdict from before reviewers' ids were kept (by_id NULL): its author rule can't be checked by
 * id, so it is conservative where it can be: it doesn't count when the login is the author's or
 * a Bot author's owner. (A Bot's old approval of its owner's change can't be recognized without
 * the Bot's owner; such rows predate delegation and counted before it too.)
 */
export function legacyVerdictCounts(by: string, author: { login: string; owner: string | null }): boolean {
  const me = by.toLowerCase();
  return me !== author.login.toLowerCase() && (!author.owner || me !== author.owner.toLowerCase());
}

/** The actor of a store write as canDecide's Decider. `role` is what the route already checked. */
export function actorDecider(a: Actor, role: Decider["role"] = "write"): Decider {
  return { id: a.id || -1, login: a.name, type: a.kind === "agent" ? "Bot" : "User", owner: a.owner ?? null, role };
}

/**
 * May `who`'s review of pull request `n` approve (or request changes on) it, and does an approval
 * count? The one check every review path uses (the review route, deciding through /decisions,
 * the gate counting verdicts): canDecide on the pull's current base, author and the repository's
 * allow_delegated_self_approval now. `self`: the review was given as a self-approval under a
 * person's explicit delegation (recorded on the verdict); only then may the author's side count.
 */
export function reviewCheck(sql: SqlStorage, n: number, who: Decider, self = false): DecideResult {
  const au = pullAuthor(sql, n);
  if (!au) return { ok: false, status: 422, reason: "pull request not found" };
  const me: PrincipalRef = { id: who.id, login: who.login };
  const facts: DecisionFacts = {
    kind: "review",
    ref: au.target,
    state: "open",
    asked_of: me,
    holder: me,
    chain: self ? [{ from: { id: -2, login: "", type: "User" }, to: me }] : [],
    author: { login: au.login, id: au.id, owner: au.owner },
  };
  return canDecide(facts, who, "approve", { allowSelf: settings(sql).allow_delegated_self_approval });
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
    author: (() => {
      const au = pullAuthor(db.sql, n);
      return { login: pull.author, id: au?.id ?? null, owner: au?.owner ?? null, kind: pull.authorKind };
    })(),
  }, now);
  return r.ruleHop;
}

/**
 * Withdraw open decisions on `n`: the review request held by `login` was removed, or (login null)
 * the issue or pull request closed or merged, which withdraws them all. Each gets a
 * `decision` `taken_back` event (the holder is told) and leaves `for=@me`. Bounded per call.
 */
export function withdrawReview(db: Db, a: Actor, n: number, login: string | null, now: number): void {
  let rows: Row[];
  try {
    rows =
      login === null
        ? db.sql.exec<Row>("SELECT * FROM decisions WHERE subject = ? AND kind != 'run_approval' AND state = 'open' ORDER BY id LIMIT 50", n).toArray()
        : db.sql.exec<Row>("SELECT * FROM decisions WHERE kind = 'review' AND subject = ? AND state = 'open' AND lower(holder_login) = ? LIMIT 10", n, login.toLowerCase()).toArray();
  } catch {
    return; // no decision tables in this DO yet
  }
  for (const r of rows) {
    db.sql.exec("UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE id = ?", now, r.id as number);
    const d = getDecision(db.sql, r.id as number)!;
    emitDecision(decisionDbOf(db), a, "taken_back", d, now, { reason: login === null ? "closed" : "review request removed" }, [[d.holder.login, "state_change"]]);
  }
}

/**
 * Does the merge decision behind an auto-merge still hold for pull request `n` now? It was
 * approved, for this head, by someone canDecide still allows on the current base. Auto-merge
 * (pulls/automerge.ts) queues a merge only while it does.
 */
export function mergeDecisionHolds(sql: SqlStorage, decision: number, head: string): boolean {
  const d = getDecision(sql, decision);
  if (!d || d.state !== "approved" || !d.decided_by || d.head !== head) return false;
  const au = pullAuthor(sql, d.subject);
  if (!au) return false;
  const who: Decider = { id: d.decided_by.id, login: d.decided_by.login, type: d.decided_by.type ?? "User", owner: d.decided_by_owner, role: "write" };
  const f = { ...facts(d), state: "open" as const, ref: au.target, holder: d.decided_by, author: { login: au.login, id: au.id, owner: au.owner } };
  return canDecide(f, who, "approve", { allowSelf: settings(sql).allow_delegated_self_approval }).ok;
}

/** A new head after a merge decision was approved: the decision opens again for its holder (it approved another head). */
export function reopenMerge(db: Db, a: Actor, decision: number, now: number, reason = "the head changed after the merge was approved"): void {
  db.sql.exec("UPDATE decisions SET state = 'open', decided_by_id = NULL, decided_by_login = NULL, decided_by_type = NULL, decided_by_owner = NULL, decided_at = NULL, counts = NULL, head = NULL, updated_at = ? WHERE id = ? AND state = 'approved'", now, decision);
  const d = getDecision(db.sql, decision);
  if (d) emitDecision(decisionDbOf(db), a, "reopened", d, now, { reason }, [[d.holder.login, "state_change"]]);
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

export type Actor = { repo: string; name: string; kind: Kind; id?: number; owner?: string | null };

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
    decided_by: r.decided_by_id != null ? p(r.decided_by_id, r.decided_by_login, r.decided_by_type ?? "User") : null,
    decided_by_owner: (r.decided_by_owner as string) ?? null,
    decided_at: (r.decided_at as number) ?? null,
    note: (r.note as string) ?? null,
    standing_rule: (r.rule_id as number) ?? null,
    self_approval: r.self_approval === 1,
    counts: r.counts == null ? null : r.counts === 1,
    head: (r.head as string) ?? null,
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
    chain: d.chain.map((h) => ({ from: h.from, to: h.to, rule: h.standing_rule !== null })),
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
  const u = (x: PrincipalRef) => ({ login: x.login, type: x.type ?? "User" });
  return {
    holder: u(d.holder),
    chain: d.chain.map((h) => ({ from: u(h.from), to: u(h.to), note: h.note, standing_rule: h.standing_rule })),
    ...(last ? { delegated_to: u(last.to), delegate_note: last.note, standing_rule: last.standing_rule } : {}),
    ...(d.decided_by ? { decided_by: u(d.decided_by), outcome: d.state } : {}),
    note: d.note,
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
        r.delegate.id !== d.asked_of.id &&
        // Never to the author's side, and never to someone who can't read here: the delegator
        // stays asked (program notebooks/delegation.md, amendment after collab's review).
        !isAuthorish({ id: r.delegate.id, login: r.delegate.login, type: r.delegate.type ?? "User", owner: r.delegateOwner }, d.author) &&
        mayRead(sql, r.delegate.login),
    ) ?? null
  );
}

/**
 * Can `login` read this repository, as far as the DO knows: public, org-owned (membership is
 * checked when they act), its owner, or a collaborator. Delegation never hands a decision to
 * someone who can't see it.
 */
export function mayRead(sql: SqlStorage, login: string): boolean {
  const m = readMeta(sql);
  if (!m) return false;
  if (m.visibility === "public" || m.ownerType === "Organization" || m.owner.toLowerCase() === login.toLowerCase()) return true;
  return sql.exec("SELECT 1 FROM collaborators WHERE login_lc = ?", login.toLowerCase()).toArray().length > 0;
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
        "UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_by_type = ?, decided_by_owner = ?, decided_at = ?, note = ?, self_approval = ?, counts = ?, updated_at = ? WHERE id = ?",
        state, me.id, me.login, me.type ?? "User", who.owner ?? null, now, note, ok.selfApproval ? 1 : 0, input.action === "approve" ? (ok.counts ? 1 : 0) : null, now, d.id,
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
    // The same check as deciding through /decisions: the author's side never settles it.
    const cur = getDecision(db.sql, id)!;
    const who = actorDecider(a);
    const pinned = cur.holder.id === 0 ? { ...cur, holder: { ...cur.holder, id: who.id } } : cur;
    if (!canDecide(facts(pinned), who, state === "approved" ? "approve" : "feedback", { allowSelf: [] }).ok) continue;
    db.sql.exec("UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_login = ?, decided_at = ?, updated_at = ? WHERE id = ?", state, a.id ?? 0, a.name, now, now, id);
    const d = getDecision(db.sql, id)!;
    emitDecision(db, a, "decided", d, now, { outcome: state }, [[d.asked_by.login, "state_change"]]);
  }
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
    delegateOwner: (r.delegate_owner as string) ?? null,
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
  if (!mayRead(db.sql, r.delegate.login)) refuse(422, `${r.delegate.login} can't read this repository, so a standing delegation can't name them`);
  db.sql.exec(
    "INSERT INTO decision_rules (delegator_id, delegator_login, delegate_id, delegate_login, delegate_type, delegate_owner, kinds, refs, expires_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.delegator.id, r.delegator.login, r.delegate.id, r.delegate.login, r.delegate.type ?? "User", r.delegateOwner, JSON.stringify(r.kinds), JSON.stringify(r.refs), r.expires_at, r.note, now,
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

// ---- run approval (ci/store.ts: a fork's run waiting for approval) ----

/** Decisions from a store with only SQL (CI's): events straight to the outbox; runs have no timeline. */
export function rawDecisionDb(sql: SqlStorage): DecisionDb {
  return {
    sql,
    emit: (a, type, data, at) => {
      const { action, notify, ...payload } = data as Record<string, unknown> & { action?: string; notify?: NotifySpec };
      emitRepoEvent(sql, { type, action: action ?? null, actor: eventActor(a.name, a.kind, a.id ?? 0), payload, at: at ?? Date.now(), ...(notify ? { notify } : {}) });
    },
    timeline: () => {},
  };
}

/**
 * Whom a fork run's approval is asked of: a personal repository's owner, else its first admin,
 * else its first writer (direct grants with a kept id; one bounded SELECT). Null: nobody known
 * here, and the run waits for any writer, as before.
 */
function approverHere(sql: SqlStorage): PrincipalRef | null {
  const m = readMeta(sql);
  if (!m) return null;
  if (m.ownerType !== "Organization" && m.ownerId) return { id: m.ownerId, login: m.owner, type: m.ownerType === "Bot" ? "Bot" : "User" };
  const c = sql
    .exec<{ login: string; type: string; id: number }>(
      "SELECT login, type, account_id AS id FROM collaborators WHERE role IN ('admin', 'maintain', 'write') AND account_id IS NOT NULL ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'maintain' THEN 1 ELSE 2 END, login_lc LIMIT 1",
    )
    .toArray()[0];
  return c ? { id: c.id, login: c.login, type: c.type === "Bot" ? "Bot" : "User" } : null;
}

/** A fork's run is held for approval: ask it as a run_approval decision (a standing rule may delegate it at once). */
export function askRunApproval(sql: SqlStorage, run: { id: number; workflow: string }, pr: { number: number; author: string | null }, now: number): void {
  const of = approverHere(sql);
  if (!of || !pr.author) return;
  const au = pullAuthor(sql, pr.number);
  const full = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'name'").toArray()[0]?.v ?? "";
  const a: Actor = { repo: full, name: pr.author, kind: au?.kind ?? "human", id: au?.id ?? 0 };
  askDecision(rawDecisionDb(sql), a, {
    kind: "run_approval",
    subject: run.id,
    ref: null,
    title: `${run.workflow} for pull request #${pr.number}`,
    asked_by: { id: au?.id ?? 0, login: pr.author, type: au?.kind === "agent" ? "Bot" : "User" },
    asked_of: of,
    author: { login: pr.author, id: au?.id ?? null, owner: au?.owner ?? null, kind: au?.kind ?? "human" },
  }, now);
}

/**
 * Someone approves a fork's run (POST actions/runs/{id}/approve; the route checked write). The
 * author rule by canDecide: the pull request's author, its Bots and a Bot author's owner never
 * let its code run, delegated or not. Then the run's open approval decision is settled by them
 * (decided_by, with its chain). Returns the refusal, or null.
 */
export function approveRun(sql: SqlStorage, runId: number, prNumber: number | null, approver: { id?: number; login: string; type: string; owner?: string | null }, now: number): string | null {
  const who: Decider = { id: approver.id || -1, login: approver.login, type: approver.type === "Bot" ? "Bot" : "User", owner: approver.owner ?? null, role: "write" };
  // The author rule by canDecide itself (one entry point, as reviewCheck): the approver as a
  // synthetic holder of a run_approval on the PR's base. No allowSelf: a run's author never lets
  // its own code run, whatever an admin allowed for reviews.
  const au = prNumber ? pullAuthor(sql, prNumber) : null;
  if (au) {
    const me: PrincipalRef = { id: who.id, login: who.login };
    const f: DecisionFacts = { kind: "run_approval", ref: au.target, state: "open", asked_of: me, holder: me, chain: [], author: { login: au.login, id: au.id, owner: au.owner } };
    const c = canDecide(f, who, "approve");
    // With write given (the route checked it), the author rule is the only refusal left.
    if (!c.ok) return "the pull request's author (or its agent, or its owner) can't approve its own run";
  }
  let rows: Row[];
  try {
    rows = sql.exec<Row>("SELECT * FROM decisions WHERE kind = 'run_approval' AND subject = ? AND state = 'open' LIMIT 1", runId).toArray();
  } catch {
    return null;
  }
  const db = rawDecisionDb(sql);
  const a: Actor = { repo: "", name: approver.login, kind: who.type === "Bot" ? "agent" : "human", id: approver.id, owner: approver.owner ?? null };
  for (const r of rows) {
    const d = getDecision(sql, r.id as number)!;
    // The holder decides as itself (its chain recorded); anyone else with write answers it directly.
    const asHolder = d.holder.id === who.id || (d.holder.id === 0 && d.holder.login.toLowerCase() === who.login.toLowerCase());
    const f = asHolder ? facts({ ...d, holder: { ...d.holder, id: who.id } }) : { ...facts(d), holder: { id: who.id, login: who.login }, chain: [] };
    if (!canDecide(f, who, "approve").ok) continue;
    sql.exec(
      "UPDATE decisions SET state = 'approved', decided_by_id = ?, decided_by_login = ?, decided_by_type = ?, decided_by_owner = ?, decided_at = ?, counts = 1, updated_at = ? WHERE id = ?",
      who.id, who.login, who.type, who.owner, now, now, d.id,
    );
    const done = getDecision(sql, d.id)!;
    emitDecision(db, a, "decided", done, now, { outcome: "approved" }, [[done.asked_by.login, "state_change"], ...done.chain.map((h) => [h.from.login, "delegated"] as [string, NotifyReason])]);
  }
  return null;
}
