// The decisions aspect's tables (migrations/decisions-repo). Only this module writes them. Every read is
// bounded: a subject holds at most MAX_OPEN_PER_SUBJECT open decisions, a decision MAX_CHAIN hops,
// and a page at most PAGE_MAX.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/decisions-repo/0001-decisions.sql";
import migration0002 from "../../migrations/decisions-repo/0002-feed.sql";
import type * as Repo from "../repo/repo.ts";
import * as Decisions from "./decisions.ts";

const migrations: readonly Migration[] = [
  { aspect: "decisions", version: 1, name: "decisions", sql: migration0001 },
  { aspect: "decisions", version: 2, name: "feed", sql: migration0002 },
];

const VERSIONS_TABLE = "decisions_versions";

type DecisionRow = {
  readonly id: number;
  readonly kind: string;
  readonly subject: number;
  readonly ref: string | null;
  readonly title: string;
  readonly question: string | null;
  readonly state: string;
  readonly askedById: number;
  readonly askedByOwnerId: number | null;
  readonly askedOfId: number;
  readonly holderId: number;
  readonly authorId: number | null;
  readonly authorOwnerId: number | null;
  readonly decidedById: number | null;
  readonly decidedByOwnerId: number | null;
  readonly decidedAt: number | null;
  readonly note: string | null;
  readonly counts: number | null;
  readonly head: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type HopRow = {
  readonly decision: number;
  readonly fromId: number;
  readonly toId: number;
  readonly note: string | null;
  readonly at: number;
};

const COLUMNS =
  "id, kind, subject, ref, title, question, state, asked_by_id AS askedById, " +
  "asked_by_owner_id AS askedByOwnerId, asked_of_id AS askedOfId, holder_id AS holderId, author_id AS authorId, " +
  "author_owner_id AS authorOwnerId, decided_by_id AS decidedById, decided_by_owner_id AS decidedByOwnerId, " +
  "decided_at AS decidedAt, note, counts, head, created_at AS createdAt, updated_at AS updatedAt";

const HOP_COLUMNS = "decision, from_id AS fromId, to_id AS toId, note, at";

const KINDS: readonly Decisions.Kind[] = [
  "review",
  "merge",
  "run_approval",
  "ask",
];
const STATES: readonly Decisions.State[] = [
  "open",
  "approved",
  "feedback",
  "taken_back",
];

function kindOf(v: string): Decisions.Kind {
  const k = KINDS.find((x) => x === v);
  if (k === undefined) throw new Error("decisions: unknown kind " + v);
  return k;
}

function stateOf(v: string): Decisions.State {
  const s = STATES.find((x) => x === v);
  if (s === undefined) throw new Error("decisions: unknown state " + v);
  return s;
}

const actor = (accountId: number, ownerId: number | null): Repo.Actor => ({
  accountId,
  ownerId,
});

function hopOf(h: HopRow): Decisions.Hop {
  return {
    from: h.fromId,
    to: h.toId,
    note: h.note,
    at: h.at,
  };
}

function valOf(r: DecisionRow, chain: readonly Decisions.Hop[]): Decisions.Val {
  return {
    id: r.id,
    kind: kindOf(r.kind),
    subject: r.subject,
    ref: r.ref,
    title: r.title,
    question: r.question,
    state: stateOf(r.state),
    askedBy: actor(r.askedById, r.askedByOwnerId),
    askedOf: r.askedOfId,
    holder: r.holderId,
    chain,
    author: r.authorId === null ? null : actor(r.authorId, r.authorOwnerId),
    decidedBy:
      r.decidedById === null ? null : actor(r.decidedById, r.decidedByOwnerId),
    decidedAt: r.decidedAt,
    note: r.note,
    counts: r.counts === null ? null : r.counts !== 0,
    head: r.head,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function selectHops(sql: SqlStorage, id: number): Decisions.Hop[] {
  return sql
    .exec<HopRow>(
      "SELECT " +
        HOP_COLUMNS +
        " FROM decision_hops WHERE decision = ? ORDER BY seq LIMIT ?",
      id,
      Decisions.MAX_CHAIN,
    )
    .toArray()
    .map(hopOf);
}

/** Decision `id` with its hops; undefined when there's none. */
function select(sql: SqlStorage, id: number): Decisions.Val | undefined {
  const r = sql
    .exec<DecisionRow>("SELECT " + COLUMNS + " FROM decisions WHERE id = ?", id)
    .toArray()[0];
  return r === undefined ? undefined : valOf(r, selectHops(sql, id));
}

/** The hops of each decision in `ids`, in order, in one statement; a decision with none is absent. */
function hopsOf(
  sql: SqlStorage,
  ids: readonly number[],
): Map<number, Decisions.Hop[]> {
  const by = new Map<number, Decisions.Hop[]>();
  if (ids.length === 0) return by;
  const rows = sql
    .exec<HopRow>(
      "SELECT " +
        HOP_COLUMNS +
        " FROM decision_hops WHERE decision IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY decision, seq",
      ...ids,
    )
    .toArray();
  for (const h of rows) {
    const list = by.get(h.decision) ?? [];
    list.push(hopOf(h));
    by.set(h.decision, list);
  }
  return by;
}

/** Rows with their hops, the hops of every row in one statement. */
function withHops(
  sql: SqlStorage,
  rows: readonly DecisionRow[],
): Decisions.Val[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const hops = sql
    .exec<HopRow>(
      "SELECT " +
        HOP_COLUMNS +
        " FROM decision_hops WHERE decision IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY decision, seq",
      ...ids,
    )
    .toArray();
  return rows.map((r) =>
    valOf(r, hops.filter((h) => h.decision === r.id).map(hopOf)),
  );
}

/** The open decisions on `subject` (of `kind`, held by `holder`, when given): at most a subject's cap. */
function selectOpen(
  sql: SqlStorage,
  subject: number,
  filter: {
    readonly kinds?: readonly Decisions.Kind[] | undefined;
    readonly holder?: Repo.AccountId | undefined;
  } = {},
): Decisions.Val[] {
  const where = ["subject = ?", "state = 'open'"];
  const args: SqlStorageValue[] = [subject];
  if (filter.kinds !== undefined) {
    where.push("kind IN (" + filter.kinds.map(() => "?").join(", ") + ")");
    args.push(...filter.kinds);
  }
  if (filter.holder !== undefined) {
    where.push("holder_id = ?");
    args.push(filter.holder);
  }
  return withHops(
    sql,
    sql
      .exec<DecisionRow>(
        "SELECT " +
          COLUMNS +
          " FROM decisions WHERE " +
          where.join(" AND ") +
          " ORDER BY id LIMIT ?",
        ...args,
        Decisions.MAX_OPEN_PER_SUBJECT,
      )
      .toArray(),
  );
}

/** The same open question to the same account on a subject, if it's been asked. */
function selectDuplicate(
  sql: SqlStorage,
  kind: Decisions.Kind,
  subject: number,
  askedOf: Repo.AccountId,
  question: string | null,
): Decisions.Val | undefined {
  const r = sql
    .exec<DecisionRow>(
      "SELECT " +
        COLUMNS +
        " FROM decisions WHERE kind = ? AND subject = ? AND state = 'open' AND asked_of_id = ? " +
        "AND question IS ? LIMIT 1",
      kind,
      subject,
      askedOf,
      question,
    )
    .toArray()[0];
  return r === undefined ? undefined : valOf(r, selectHops(sql, r.id));
}

function countOpen(sql: SqlStorage, subject: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM decisions WHERE subject = ? AND state = 'open' AND kind != 'run_approval'",
      subject,
    )
    .one().n;
}

interface DecisionInsert {
  readonly kind: Decisions.Kind;
  readonly subject: number;
  readonly ref: string | null;
  readonly title: string;
  readonly question: string | null;
  readonly askedBy: Repo.Actor;
  readonly askedOf: Repo.AccountId;
  readonly author: Repo.Actor | null;
  readonly at: Repo.Millis;
}

/** A new open decision held by whom it's asked of; its id. */
function insert(sql: SqlStorage, d: DecisionInsert): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO decisions (kind, subject, ref, title, question, asked_by_id, asked_by_owner_id, " +
        "asked_of_id, holder_id, author_id, author_owner_id, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      d.kind,
      d.subject,
      d.ref,
      d.title,
      d.question,
      d.askedBy.accountId,
      d.askedBy.ownerId,
      d.askedOf,
      d.askedOf,
      d.author?.accountId ?? null,
      d.author?.ownerId ?? null,
      d.at,
      d.at,
    )
    .one().id;
}

/** A hand-off: the hop appended, and the decision held by `to` with the hop's note. */
function insertHop(
  sql: SqlStorage,
  id: number,
  seq: number,
  hop: Decisions.Hop,
): void {
  sql.exec(
    "INSERT INTO decision_hops (decision, seq, from_id, to_id, note, at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    seq,
    hop.from,
    hop.to,
    hop.note,
    hop.at,
  );
  setHolder(sql, id, hop.to, hop.note, hop.at);
}

function setHolder(
  sql: SqlStorage,
  id: number,
  holder: Repo.AccountId,
  note: string | null,
  at: Repo.Millis,
): void {
  sql.exec(
    "UPDATE decisions SET holder_id = ?, note = ?, updated_at = ? WHERE id = ?",
    holder,
    note,
    at,
    id,
  );
}

/**
 * `review`'s body changed to `body`: a decision it answered that took the same words as its note
 * follows it, so a note edited away in one place isn't left in the other. The pull's decided review
 * decisions, by index.
 */
function renote(
  sql: SqlStorage,
  pull: number,
  review: { readonly authorId: number; readonly body: string },
  body: string,
): void {
  if (review.body === "") return;
  sql.exec(
    "UPDATE decisions SET note = ? WHERE kind = 'review' AND subject = ? " +
      "AND state IN ('approved', 'feedback') AND decided_by_id = ? AND note = ?",
    body === "" ? null : body.slice(0, Decisions.NOTE_CHARS),
    pull,
    review.authorId,
    review.body.slice(0, Decisions.NOTE_CHARS),
  );
}

/** The hops after `seq` go (a take back); at most MAX_CHAIN. */
function deleteHopsAfter(sql: SqlStorage, id: number, seq: number): void {
  sql.exec("DELETE FROM decision_hops WHERE decision = ? AND seq > ?", id, seq);
}

/** Decided: approved or feedback, by `by`, with whether it counts (approve only). Guarded by open. */
function decide(
  sql: SqlStorage,
  id: number,
  outcome: "approved" | "feedback",
  by: Repo.Actor,
  note: string | null,
  counts: boolean | null,
  at: Repo.Millis,
): boolean {
  return (
    sql
      .exec(
        "UPDATE decisions SET state = ?, decided_by_id = ?, decided_by_owner_id = ?, decided_at = ?, " +
          "note = ?, counts = ?, updated_at = ? WHERE id = ? AND state = 'open' RETURNING id",
        outcome,
        by.accountId,
        by.ownerId,
        at,
        note,
        counts === null ? null : counts ? 1 : 0,
        at,
        id,
      )
      .toArray().length > 0
  );
}

/** A merge decision's approved head. */
function setHead(sql: SqlStorage, id: number, head: Repo.Oid | null): void {
  sql.exec("UPDATE decisions SET head = ? WHERE id = ?", head, id);
}

/** Withdrawn (taken back by its flow): a review request removed, the subject closed. */
function withdraw(sql: SqlStorage, id: number, at: Repo.Millis): boolean {
  return (
    sql
      .exec(
        "UPDATE decisions SET state = 'taken_back', updated_at = ? WHERE id = ? AND state = 'open' RETURNING id",
        at,
        id,
      )
      .toArray().length > 0
  );
}

/** An approved decision opens again for its holder: what it decided is cleared. */
function reopen(sql: SqlStorage, id: number, at: Repo.Millis): boolean {
  return (
    sql
      .exec(
        "UPDATE decisions SET state = 'open', decided_by_id = NULL, decided_by_owner_id = NULL, " +
          "decided_at = NULL, counts = NULL, head = NULL, updated_at = ? WHERE id = ? AND state = 'approved' RETURNING id",
        at,
        id,
      )
      .toArray().length > 0
  );
}

/** The approved merge decisions on `subject`: what a new head opens again. */
function selectApprovedMerges(
  sql: SqlStorage,
  subject: number,
): Decisions.Val[] {
  return withHops(
    sql,
    sql
      .exec<DecisionRow>(
        "SELECT " +
          COLUMNS +
          " FROM decisions WHERE kind = 'merge' AND subject = ? AND state = 'approved' ORDER BY id LIMIT ?",
        subject,
        Decisions.MAX_OPEN_PER_SUBJECT,
      )
      .toArray(),
  );
}

/** Put a decision back as a version kept it: what an act changes, and its hops. */
function restore(
  sql: SqlStorage,
  id: number,
  d: Pick<
    Decisions.Val,
    | "state"
    | "holder"
    | "chain"
    | "decidedBy"
    | "decidedAt"
    | "note"
    | "counts"
    | "head"
  >,
  at: Repo.Millis,
): void {
  sql.exec(
    "UPDATE decisions SET state = ?, holder_id = ?, decided_by_id = ?, decided_by_owner_id = ?, " +
      "decided_at = ?, note = ?, counts = ?, head = ?, updated_at = ? WHERE id = ?",
    d.state,
    d.holder,
    d.decidedBy?.accountId ?? null,
    d.decidedBy?.ownerId ?? null,
    d.decidedAt,
    d.note,
    d.counts === null ? null : d.counts ? 1 : 0,
    d.head,
    at,
    id,
  );
  deleteHopsAfter(sql, id, 0);
  d.chain.forEach((h, i) => {
    sql.exec(
      "INSERT INTO decision_hops (decision, seq, from_id, to_id, note, at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      i + 1,
      h.from,
      h.to,
      h.note,
      h.at,
    );
  });
}

/** A page of decisions, most recently changed first, with the total and the list's version. */
function list(
  sql: SqlStorage,
  f: Decisions.List,
): {
  readonly items: Decisions.Val[];
  readonly total: number;
  readonly version: string;
} {
  const where: string[] = [];
  const args: SqlStorageValue[] = [];
  if (f.state === "open") where.push("state = 'open'");
  else if (f.state === "closed") where.push("state != 'open'");
  if (f.holder !== undefined) {
    where.push("holder_id = ?");
    args.push(f.holder);
  }
  if (f.kind !== undefined) {
    where.push("kind = ?");
    args.push(f.kind);
  }
  if (f.subject !== undefined) {
    where.push("subject = ?");
    args.push(f.subject);
  }
  const w = where.length > 0 ? " WHERE " + where.join(" AND ") : "";
  const per = Math.min(Math.max(f.perPage, 1), Decisions.PAGE_MAX);
  const head = sql
    .exec<{ n: number; at: number | null }>(
      "SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM decisions" + w,
      ...args,
    )
    .one();
  const rows = sql
    .exec<DecisionRow>(
      "SELECT " +
        COLUMNS +
        " FROM decisions" +
        w +
        " ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?",
      ...args,
      per,
      (Math.max(f.page, 1) - 1) * per,
    )
    .toArray();
  return {
    items: withHops(sql, rows),
    total: head.n,
    version: String(head.n) + ":" + String(head.at ?? 0),
  };
}

// ---- the sweep's mark (as pulls_sweep) ----

function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE decisions_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec("UPDATE decisions_sweep SET due = ? WHERE one = 1 RETURNING due", due)
    .toArray();
}

function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM decisions_versions",
    )
    .one().due;
}

export type { DecisionInsert as Insert };
// ---- the feed (decisions-feed.ts) ----

type FeedTold = {
  readonly holder: number | null;
  readonly card: string | null;
  readonly v: number;
};

/** What decision `id`'s holder was last told, if anything was. */
function selectFeedTold(sql: SqlStorage, id: number): FeedTold | undefined {
  return sql
    .exec<FeedTold>(
      "SELECT holder, card, v FROM decisions_feed_told WHERE id = ?",
      id,
    )
    .toArray()[0];
}

function putFeedTold(sql: SqlStorage, id: number, told: FeedTold): void {
  sql.exec(
    "INSERT INTO decisions_feed_told (id, holder, card, v) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, card = excluded.card, v = excluded.v",
    id,
    told.holder,
    told.card,
    told.v,
  );
}

export type { FeedTold };
/**
 * What open decisions keep reachable (reclaim's roots, packs/reclaim-ops.ts): the head each one
 * asks about, until it's decided. A SELECT of `oid` that reclaim runs inside its own SQL.
 */
const ROOTS: readonly string[] = [
  "SELECT rowid AS k, head AS oid FROM decisions WHERE state = 'open' AND head IS NOT NULL",
];

export {
  renote,
  ROOTS,
  selectFeedTold,
  putFeedTold,
  migrations,
  VERSIONS_TABLE,
  select,
  hopsOf,
  selectOpen,
  selectDuplicate,
  countOpen,
  insert,
  insertHop,
  setHolder,
  deleteHopsAfter,
  decide,
  setHead,
  withdraw,
  reopen,
  selectApprovedMerges,
  restore,
  list,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
};
