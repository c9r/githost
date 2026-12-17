// The tree aspect's DO SQL: TreeChild (the agents this account made) and TreeState (what a
// revocation still owes its listing and its children), one row made by the migration.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/tree/0001-initial.sql";
import migration0002 from "../../migrations/tree/0002-retire.sql";
import migration0003 from "../../migrations/tree/0003-revoked-by-admin.sql";
import migration0004 from "../../migrations/tree/0004-rechain.sql";
import migration0005 from "../../migrations/tree/0005-narrow.sql";
import migration0006 from "../../migrations/tree/0006-heard.sql";
import migration0007 from "../../migrations/tree/0007-work.sql";
import migration0008 from "../../migrations/tree/0008-retired-by.sql";
import migration0009 from "../../migrations/tree/0009-retire-gen.sql";
import migration0010 from "../../migrations/tree/0010-move.sql";
import * as Audit from "@githost/lib/audit";
import * as Agents from "../agents/agents.ts";

/** The tree aspect's migrations, spread into the Domain's list. Append only. */
const treeMigrations: readonly Migration[] = [
  { aspect: "tree", version: 1, name: "initial", sql: migration0001 },
  { aspect: "tree", version: 2, name: "retire", sql: migration0002 },
  { aspect: "tree", version: 3, name: "revoked-by-admin", sql: migration0003 },
  { aspect: "tree", version: 4, name: "rechain", sql: migration0004 },
  { aspect: "tree", version: 5, name: "narrow", sql: migration0005 },
  { aspect: "tree", version: 6, name: "heard", sql: migration0006 },
  { aspect: "tree", version: 7, name: "work", sql: migration0007 },
  { aspect: "tree", version: 8, name: "retired-by", sql: migration0008 },
  { aspect: "tree", version: 9, name: "retire-gen", sql: migration0009 },
  { aspect: "tree", version: 10, name: "move", sql: migration0010 },
];

const STATE_COLUMNS =
  "listedDirty, markAt, cascadeAt, after, gen, reached, queued, attempt, " +
  "retirePhase, retireAfter, retireGen, reposCursor, moved, handed, revokedByAdmin, rechainAfter, rechainGen, " +
  "narrowAfter, narrowGen, workPending, workAfter, workHanded, passAfter, passBy, passCause";

/** Where a retirement's hand-back stands. */
type RetirePhase = "children" | "repos";

/** TreeState as stored. */
type StateRow = {
  listedDirty: number;
  markAt: number;
  cascadeAt: number | null;
  after: number;
  gen: number;
  reached: number;
  queued: number;
  attempt: number;
  retirePhase: RetirePhase | null;
  retireAfter: number;
  retireGen: number;
  reposCursor: string | null;
  moved: number;
  handed: number;
  revokedByAdmin: number;
  rechainAfter: number | null;
  rechainGen: number;
  narrowAfter: number | null;
  narrowGen: number;
  workPending: number;
  workAfter: string | null;
  workHanded: number;
  passAfter: number | null;
  passBy: number | null;
  passCause: string | null;
};

/** What a revocation still owes, here. */
interface TreeState {
  /** The listing is still to be told the mark as of `markAt`. */
  readonly listedDirty: boolean;
  readonly markAt: number;
  /** A cascade through the children, since when; null when none runs. */
  readonly cascadeAt: number | null;
  readonly after: number;
  readonly gen: number;
  readonly reached: number;
  readonly queued: boolean;
  readonly attempt: number;
  /** A retirement's hand-back while it runs: its phase, null when none runs. */
  readonly retirePhase: RetirePhase | null;
  /** Children with ids past this are still to move up. */
  readonly retireAfter: number;
  /** Up by one with each child that joins during a retirement: a page that finds it moved keeps the rewound cursor. */
  readonly retireGen: number;
  /** The owner's Tenant's listing cursor for the next page of repositories; null: the first. */
  readonly reposCursor: string | null;
  readonly moved: number;
  readonly handed: number;
  /** A site administrator revoked this account (or a cascade from one): only one restores it. */
  readonly revokedByAdmin: boolean;
  /** Children past this are still to hear this agent's new chain; null when none are. */
  readonly rechainAfter: number | null;
  readonly rechainGen: number;
  /** Children past this are still to hear this agent's narrower grant; null when none are. */
  readonly narrowAfter: number | null;
  readonly narrowGen: number;
  /** A retirement's work is still to hand back, after its repositories. */
  readonly workPending: boolean;
  /** Its Inbox's open-work cursor for the next page; null: the first. */
  readonly workAfter: string | null;
  /** Assignments, review requests and pull requests handed back so far. */
  readonly workHanded: number;
  /** Children past this are still to pass up to this stopped agent's creator; null when none are. */
  readonly passAfter: number | null;
  /** Who stopped it, for the moves' record. */
  readonly passBy: number | null;
  /** The stop's act, which the moves are part of; null: not known. */
  readonly passCause: Audit.Cause | null;
}

/** A cause as written here (JSON); null when there's none, or it can't be read. */
function causeOf(text: string | null): Audit.Cause | null {
  if (text === null) return null;
  try {
    return Audit.parseCause(JSON.parse(text));
  } catch {
    return null;
  }
}

function fromRow(row: StateRow): TreeState {
  return {
    listedDirty: row.listedDirty === 1,
    markAt: row.markAt,
    cascadeAt: row.cascadeAt,
    after: row.after,
    gen: row.gen,
    reached: row.reached,
    queued: row.queued === 1,
    attempt: row.attempt,
    retirePhase: row.retirePhase,
    retireAfter: row.retireAfter,
    retireGen: row.retireGen,
    reposCursor: row.reposCursor,
    moved: row.moved,
    handed: row.handed,
    revokedByAdmin: row.revokedByAdmin === 1,
    rechainAfter: row.rechainAfter,
    rechainGen: row.rechainGen,
    narrowAfter: row.narrowAfter,
    workPending: row.workPending === 1,
    workAfter: row.workAfter,
    workHanded: row.workHanded,
    narrowGen: row.narrowGen,
    passAfter: row.passAfter,
    passBy: row.passBy,
    passCause: causeOf(row.passCause),
  };
}

function selectState(sql: SqlStorage): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "SELECT " + STATE_COLUMNS + " FROM TreeState WHERE id = 1",
      )
      .one(),
  );
}

/** The listing is to be told the account's mark as of `at`. */
function markListed(sql: SqlStorage, at: number): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET listedDirty = 1, markAt = ? WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        at,
      )
      .one(),
  );
}

/** The listing was told the mark as of `at`: clean, unless a newer mark came meanwhile. */
function clearListed(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE TreeState SET listedDirty = 0 WHERE id = 1 AND markAt = ? RETURNING id",
      at,
    )
    .toArray();
}

/** Revoked by a site administrator's rank, or not (a restore clears it). */
function setRevokedByAdmin(sql: SqlStorage, admin: boolean): void {
  sql
    .exec(
      "UPDATE TreeState SET revokedByAdmin = ? WHERE id = 1 RETURNING id",
      admin ? 1 : 0,
    )
    .toArray();
}

/** Who retired this agent, by login as it was then; once, the first retirement's. */
function setRetiredBy(sql: SqlStorage, login: string): void {
  sql
    .exec(
      "UPDATE TreeState SET retiredBy = ? WHERE id = 1 AND retiredBy IS NULL RETURNING id",
      login,
    )
    .toArray();
}

/** Who retired this agent; null when it isn't retired, or nobody named did it. */
function selectRetiredBy(sql: SqlStorage): string | null {
  return sql
    .exec<{ retiredBy: string | null }>(
      "SELECT retiredBy FROM TreeState WHERE id = 1",
    )
    .one().retiredBy;
}

/** This agent's chain changed: its children hear it from the first, whatever was told before. */
function startRechain(sql: SqlStorage): void {
  sql
    .exec(
      "UPDATE TreeState SET rechainAfter = 0, rechainGen = rechainGen + 1 WHERE id = 1 RETURNING id",
    )
    .toArray();
}

/**
 * A page of children told the chain of generation `gen`: the cursor at `after`, done when no child
 * is past it. A newer chain meanwhile (gen moved) keeps its own cursor.
 */
function advanceRechain(sql: SqlStorage, gen: number, after: number): void {
  const more =
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  sql
    .exec(
      "UPDATE TreeState SET rechainAfter = ? WHERE id = 1 AND rechainGen = ? RETURNING id",
      more ? after : null,
      gen,
    )
    .toArray();
}

/**
 * This agent's grant narrowed, or the child just after `after` was checked against an older one: the
 * children past `after` hear it, and any a page was still to tell.
 */
function startNarrow(sql: SqlStorage, after: number): void {
  sql
    .exec(
      "UPDATE TreeState SET narrowAfter = min(coalesce(narrowAfter, ?1), ?1), narrowGen = narrowGen + 1 " +
        "WHERE id = 1 RETURNING id",
      after,
    )
    .toArray();
}

/** A page of children told the grant of generation `gen`, as advanceRechain. */
function advanceNarrow(sql: SqlStorage, gen: number, after: number): void {
  const more =
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  sql
    .exec(
      "UPDATE TreeState SET narrowAfter = ? WHERE id = 1 AND narrowGen = ? RETURNING id",
      more ? after : null,
      gen,
    )
    .toArray();
}

/** The newest version of `creatorId`'s grant this agent has heard; undefined: none of that creator's. */
function selectHeard(sql: SqlStorage, creatorId: number): number | undefined {
  return sql
    .exec<{ heardVersion: number }>(
      "SELECT heardVersion FROM TreeState WHERE id = 1 AND heardFrom = ?",
      creatorId,
    )
    .toArray()[0]?.heardVersion;
}

function setHeard(sql: SqlStorage, creatorId: number, version: number): void {
  sql
    .exec(
      "UPDATE TreeState SET heardFrom = ?, heardVersion = ? WHERE id = 1 RETURNING id",
      creatorId,
      version,
    )
    .toArray();
}

/** A cascade starts at `at`, from the first child, unless one runs already. */
function startCascade(sql: SqlStorage, at: number): TreeState {
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET cascadeAt = coalesce(cascadeAt, ?), " +
          "after = CASE WHEN cascadeAt IS NULL THEN 0 ELSE after END, " +
          "reached = CASE WHEN cascadeAt IS NULL THEN 0 ELSE reached END " +
          "WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        at,
      )
      .one(),
  );
}

/** A child joined at `childId` while a cascade runs: the cursor goes back before it. */
function rewindCascade(sql: SqlStorage, childId: number): void {
  sql
    .exec(
      "UPDATE TreeState SET after = min(after, ?), gen = gen + 1 WHERE id = 1 AND cascadeAt IS NOT NULL RETURNING id",
      childId - 1,
    )
    .toArray();
}

/**
 * A page of the cascade done: the cursor at `after` unless a child joined meanwhile (`gen` moved,
 * and the rewound cursor wins), `reached` more revoked; the cascade ends when no child is past it.
 */
function advanceCascade(
  sql: SqlStorage,
  page: {
    readonly after: number;
    readonly gen: number;
    readonly reached: number;
  },
): TreeState {
  const state = selectState(sql);
  const after =
    state.gen === page.gen ? page.after : Math.min(page.after, state.after);
  const more =
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  return fromRow(
    sql
      .exec<StateRow>(
        "UPDATE TreeState SET after = ?, reached = reached + ?, " +
          "cascadeAt = CASE WHEN ? THEN cascadeAt ELSE NULL END WHERE id = 1 RETURNING " +
          STATE_COLUMNS,
        after,
        page.reached,
        more ? 1 : 0,
      )
      .one(),
  );
}

/** A retirement's hand-back starts with the children, unless it runs or ran already. */
function startRetire(sql: SqlStorage): void {
  sql
    .exec(
      "UPDATE TreeState SET retirePhase = 'children', retireAfter = 0, reposCursor = NULL, " +
        "moved = 0, handed = 0, workPending = 0, workAfter = NULL, workHanded = 0 " +
        "WHERE id = 1 AND retirePhase IS NULL AND moved = 0 AND handed = 0 AND workPending = 0 " +
        "AND workHanded = 0 RETURNING id",
    )
    .toArray();
}

/** A child joined a retired account at `childId`: it's moved up too, the cursor going back before it. */
function rewindRetire(sql: SqlStorage, childId: number): void {
  sql
    .exec(
      "UPDATE TreeState SET retirePhase = 'children', retireAfter = min(retireAfter, ?), " +
        "retireGen = retireGen + 1 " +
        "WHERE id = 1 RETURNING id",
      childId - 1,
    )
    .toArray();
}

/**
 * A page of children moved up: the cursor at `after` unless a child joined meanwhile (`retireGen`
 * moved, and the rewound cursor wins, wherever in the page's range the child's id fell), `moved`
 * more; the repositories come next when no child is past it.
 */
function advanceRetireChildren(
  sql: SqlStorage,
  page: {
    readonly after: number;
    readonly gen: number;
    readonly moved: number;
  },
): void {
  const state = selectState(sql);
  const after =
    state.retireGen === page.gen
      ? page.after
      : Math.min(page.after, state.retireAfter);
  const more =
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  sql
    .exec(
      "UPDATE TreeState SET retireAfter = ?, moved = moved + ?, " +
        "retirePhase = CASE WHEN ? THEN 'children' ELSE 'repos' END WHERE id = 1 RETURNING id",
      after,
      page.moved,
      more ? 1 : 0,
    )
    .toArray();
}

/**
 * A page of repositories handed back: the next cursor, `handed` more; at the last page its work is
 * handed back next.
 */
function advanceRetireRepos(
  sql: SqlStorage,
  page: { readonly next: string | null; readonly handed: number },
): void {
  sql
    .exec(
      "UPDATE TreeState SET reposCursor = ?, handed = handed + ?, " +
        "retirePhase = CASE WHEN retirePhase = 'children' THEN 'children' " +
        "WHEN ? IS NULL THEN NULL ELSE 'repos' END, " +
        "workPending = CASE WHEN retirePhase = 'repos' AND ? IS NULL THEN 1 ELSE workPending END " +
        "WHERE id = 1 RETURNING id",
      page.next,
      page.handed,
      page.next,
      page.next,
    )
    .toArray();
}

/**
 * A page of work handed back: `handed` more, and, when every repository on it is done, the cursor
 * past it; the hand-back ends after the last page.
 */
function advanceRetireWork(
  sql: SqlStorage,
  page: {
    readonly done: boolean;
    readonly next: string | null;
    readonly handed: number;
  },
): void {
  sql
    .exec(
      "UPDATE TreeState SET workHanded = workHanded + ?, " +
        "workAfter = CASE WHEN ? THEN ? ELSE workAfter END, " +
        "workPending = CASE WHEN ? AND ? IS NULL THEN 0 ELSE workPending END " +
        "WHERE id = 1 RETURNING id",
      page.handed,
      page.done ? 1 : 0,
      page.next,
      page.done ? 1 : 0,
      page.next,
    )
    .toArray();
}

/** This agent was stopped by `by`, in the act `cause`: its children pass up, from the first. */
function startPass(
  sql: SqlStorage,
  by: number,
  cause: Audit.Cause | null,
): void {
  sql
    .exec(
      "UPDATE TreeState SET passAfter = 0, passBy = ?, passCause = ? WHERE id = 1 RETURNING id",
      by,
      cause === null ? null : JSON.stringify(cause),
    )
    .toArray();
}

/** A child joined this stopped agent at `childId`: it passes up too, the cursor going back before it. */
function rewindPass(sql: SqlStorage, childId: number): void {
  sql
    .exec(
      "UPDATE TreeState SET passAfter = min(coalesce(passAfter, ?1), ?1) WHERE id = 1 RETURNING id",
      childId - 1,
    )
    .toArray();
}

/**
 * A page of children passed up: the cursor at `after`, done when no child is past it, or at once when
 * `end` (it retired or was revoked, and its saga has them).
 */
function advancePass(sql: SqlStorage, after: number, end: boolean): void {
  const more =
    !end &&
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId > ? LIMIT 1", after)
      .toArray().length > 0;
  sql
    .exec(
      "UPDATE TreeState SET passAfter = ? WHERE id = 1 RETURNING id",
      more ? after : null,
    )
    .toArray();
}

/** A child's move to another creator, as written when it started (TreeMove). */
interface TreeMove {
  readonly childId: number;
  readonly toId: number;
  /** The chain it heads, toId first. */
  readonly chain: readonly number[];
  readonly kind: Agents.MoveKind;
  readonly byId: number | null;
  readonly at: number;
  /** A reassign's: the grant `toId` held when it was asked; null: none, which bounds nothing. */
  readonly grant: Agents.Grant | null;
  /** The child was narrowed to `grant` while this account was still its creator. */
  readonly narrowed: boolean;
  /** The act that moved it: the reassign's, or the stop's; null: not known. */
  readonly cause: Audit.Cause | null;
}

type MoveRow = {
  childId: number;
  toId: number;
  chain: string;
  kind: Agents.MoveKind;
  byId: number | null;
  at: number;
  grant: string | null;
  narrowed: number;
  cause: string | null;
};

const MOVE_COLUMNS =
  'childId, toId, chain, kind, byId, at, "grant", narrowed, cause';

function fromMoveRow(row: MoveRow): TreeMove {
  const value: unknown = JSON.parse(row.chain);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const chain = list.filter((v): v is number => typeof v === "number");
  if (chain.length === 0 || chain.length !== list.length)
    throw new Error("TreeMove: malformed chain");
  return {
    ...row,
    chain,
    grant: row.grant === null ? null : Agents.decodeGrant(row.grant),
    narrowed: row.narrowed === 1,
    cause: causeOf(row.cause),
  };
}

/** Write a child's move, not narrowed yet; false when one is pending for it already (that one stands). */
function insertMove(
  sql: SqlStorage,
  move: Omit<TreeMove, "narrowed">,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TreeMove (" +
          MOVE_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT (childId) DO NOTHING RETURNING childId",
        move.childId,
        move.toId,
        JSON.stringify(move.chain),
        move.kind,
        move.byId,
        move.at,
        move.grant === null ? null : JSON.stringify(move.grant),
        move.cause === null ? null : JSON.stringify(move.cause),
      )
      .toArray().length > 0
  );
}

/** The child's pending move; undefined when none is. */
function selectMove(sql: SqlStorage, childId: number): TreeMove | undefined {
  const row = sql
    .exec<MoveRow>(
      "SELECT " + MOVE_COLUMNS + " FROM TreeMove WHERE childId = ?",
      childId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromMoveRow(row);
}

/** The pending moves, by child id, at most `limit`. */
function pageMoves(sql: SqlStorage, limit: number): TreeMove[] {
  return sql
    .exec<MoveRow>(
      "SELECT " + MOVE_COLUMNS + " FROM TreeMove ORDER BY childId LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromMoveRow);
}

/** The reassigned child was narrowed to its new creator's grant: not asked again. */
function markNarrowed(sql: SqlStorage, childId: number): void {
  sql
    .exec(
      "UPDATE TreeMove SET narrowed = 1 WHERE childId = ? RETURNING childId",
      childId,
    )
    .toArray();
}

/** Whether any move is pending. */
function hasMoves(sql: SqlStorage): boolean {
  return sql.exec("SELECT childId FROM TreeMove LIMIT 1").toArray().length > 0;
}

/** The move was undone before the child went: it goes, and the child stays here. */
function dropMove(sql: SqlStorage, childId: number): void {
  sql
    .exec("DELETE FROM TreeMove WHERE childId = ? RETURNING childId", childId)
    .toArray();
}

/** The child arrived at its new creator: its move and its record here go. */
function finishMove(sql: SqlStorage, childId: number): void {
  sql
    .exec("DELETE FROM TreeMove WHERE childId = ? RETURNING childId", childId)
    .toArray();
  deleteChild(sql, childId);
}

/** Whether `childId` is one of this account's children. */
function hasChild(sql: SqlStorage, childId: number): boolean {
  return (
    sql
      .exec("SELECT childId FROM TreeChild WHERE childId = ?", childId)
      .toArray().length > 0
  );
}

/** Whether a tree/step message is queued: set it, and the failures in a row before the next. */
function setQueued(sql: SqlStorage, queued: boolean, attempt: number): void {
  sql
    .exec(
      "UPDATE TreeState SET queued = ?, attempt = ? WHERE id = 1 RETURNING id",
      queued ? 1 : 0,
      attempt,
    )
    .toArray();
}

/** Record a child; whether it's new here. */
function insertChild(sql: SqlStorage, childId: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TreeChild (childId, addedAt) VALUES (?, ?) ON CONFLICT (childId) DO NOTHING RETURNING childId",
        childId,
        at,
      )
      .toArray().length > 0
  );
}

/** Drop a child; whether it was here. */
function deleteChild(sql: SqlStorage, childId: number): boolean {
  return (
    sql
      .exec(
        "DELETE FROM TreeChild WHERE childId = ? RETURNING childId",
        childId,
      )
      .toArray().length > 0
  );
}

/** The children past `after`, by id, at most `limit`. */
function pageChildren(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ childId: number }>(
      "SELECT childId FROM TreeChild WHERE childId > ? ORDER BY childId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.childId);
}

export type { RetirePhase, TreeMove as Move, TreeState as State };
export {
  treeMigrations as migrations,
  advanceCascade,
  advanceRechain,
  advanceRetireChildren,
  advanceRetireRepos,
  advanceRetireWork,
  clearListed,
  deleteChild,
  insertChild,
  markListed,
  pageChildren,
  rewindCascade,
  rewindRetire,
  selectHeard,
  selectRetiredBy,
  selectState,
  setHeard,
  setQueued,
  setRetiredBy,
  setRevokedByAdmin,
  advanceNarrow,
  advancePass,
  dropMove,
  finishMove,
  hasChild,
  hasMoves,
  insertMove,
  markNarrowed,
  pageMoves,
  rewindPass,
  selectMove,
  startPass,
  startNarrow,
  startRechain,
  startCascade,
  startRetire,
};
