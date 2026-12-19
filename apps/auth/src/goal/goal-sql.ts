// The goal aspect's DO SQL (migrations/goal/0001-initial.sql), at an agent's own object. Each write
// is the goal's row and its act's, together: call them in a transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/goal/0001-initial.sql";
import migration0002 from "../../migrations/goal/0002-rest.sql";
import type * as Session from "../session/session.ts";
import type * as Goal from "./goal.ts";

/** The goal aspect's migrations, spread into the Domain's list. Append only. */
const goalMigrations: readonly Migration[] = [
  { aspect: "goal", version: 1, name: "initial", sql: migration0001 },
  { aspect: "goal", version: 2, name: "rest", sql: migration0002 },
];

type GoalRow = {
  sentence: string;
  body: string;
  issue: string | null;
  state: Goal.State;
  stateAt: number;
  setBy: number;
  setAt: number;
  version: number;
  acts: number;
  claim: string | null;
  lastCall: string | null;
};

const COLUMNS =
  "sentence, body, issue, state, stateAt, setBy, setAt, version, acts, claim, lastCall";

/** A JSON column this file wrote from a typed value. */
function stored<T>(text: string | null): T | null {
  if (text === null) return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written here, from a T
  return JSON.parse(text) as T;
}

const valOf = (row: GoalRow): Goal.Val => ({
  ...row,
  issue: stored<Goal.Issue>(row.issue),
  claim: stored<Goal.Claim>(row.claim),
  lastCall: stored<Goal.LastCall>(row.lastCall),
});

/** The agent's goal as last set, held or not; undefined when none ever was. */
function select(sql: SqlStorage, accountId: number): Goal.Val | undefined {
  const row = sql
    .exec<GoalRow>(
      "SELECT " + COLUMNS + " FROM Goal WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : valOf(row);
}

interface ActBy {
  readonly by: number;
  readonly now: number;
}

function insertAct(
  sql: SqlStorage,
  accountId: number,
  goal: Goal.Val,
  { by, now }: ActBy,
  act: Goal.ActSaid,
): void {
  const { kind, ...said } = act;
  sql
    .exec(
      "INSERT INTO GoalAct (accountId, seq, kind, at, by, version, said) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      accountId,
      goal.acts,
      kind,
      now,
      by,
      goal.version,
      JSON.stringify(said),
    )
    .one();
}

/** Set the goal anew (a new version, any claim gone with the old one), and say so in its history. */
function set(
  sql: SqlStorage,
  accountId: number,
  words: Goal.Words,
  act: ActBy,
): Goal.Val {
  const goal = valOf(
    sql
      .exec<GoalRow>(
        "INSERT INTO Goal (accountId, sentence, body, issue, state, stateAt, setBy, setAt, version, acts) " +
          "VALUES (?1, ?2, ?3, ?4, 'working', ?5, ?6, ?5, 1, 1) ON CONFLICT (accountId) DO UPDATE SET " +
          "sentence = excluded.sentence, body = excluded.body, issue = excluded.issue, state = 'working', " +
          "stateAt = excluded.stateAt, setBy = excluded.setBy, setAt = excluded.setAt, " +
          "version = version + 1, acts = acts + 1, claim = NULL RETURNING " +
          COLUMNS,
        accountId,
        words.sentence,
        words.body,
        words.issue === null ? null : JSON.stringify(words.issue),
        act.now,
        act.by,
      )
      .one(),
  );
  insertAct(sql, accountId, goal, act, {
    kind: "set",
    goal: { sentence: words.sentence, body: words.body, issue: words.issue },
  });
  return goal;
}

/** The goal held moved to `state`, its claim as given; its act is the caller's to write. */
function move(
  sql: SqlStorage,
  accountId: number,
  state: Goal.State,
  claim: Goal.Claim | null,
  now: number,
): Goal.Val {
  return valOf(
    sql
      .exec<GoalRow>(
        "UPDATE Goal SET state = ?, stateAt = ?, claim = ?, acts = acts + 1 WHERE accountId = ? RETURNING " +
          COLUMNS,
        state,
        now,
        claim === null ? null : JSON.stringify(claim),
        accountId,
      )
      .one(),
  );
}

/** The goal held is worked on, or idle: no act of anyone's, so none is written. */
function setState(
  sql: SqlStorage,
  accountId: number,
  state: "working" | "idle",
  now: number,
): void {
  sql
    .exec(
      "UPDATE Goal SET state = ?, stateAt = ? WHERE accountId = ? RETURNING accountId",
      state,
      now,
      accountId,
    )
    .one();
}

/** Count a nudge the session's last turn followed, and whether work came of it. */
function countNudge(sql: SqlStorage, ref: Session.Ref, worked: boolean): void {
  sql
    .exec(
      "INSERT INTO GoalRest (accountId, session, nudges, nudgesWorked) VALUES (?1, ?2, 1, ?3) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET nudges = nudges + 1, " +
        "nudgesWorked = nudgesWorked + ?3 RETURNING session",
      ref.accountId,
      ref.id,
      worked ? 1 : 0,
    )
    .one();
}

/** The session's last rest; null before one. */
function selectRest(sql: SqlStorage, ref: Session.Ref): Session.Rest | null {
  const text = sql
    .exec<{ rest: string | null }>(
      "SELECT rest FROM GoalRest WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0]?.rest;
  if (text === null || text === undefined) return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setRest wrote it from a Rest
  return JSON.parse(text) as Session.Rest;
}

/** The rows of sessions no longer kept (SessionSql.prune), in one statement. */
function forgetRests(
  sql: SqlStorage,
  accountId: number,
  sessions: readonly string[],
): void {
  if (sessions.length === 0) return;
  sql
    .exec(
      "DELETE FROM GoalRest WHERE accountId = ? AND session IN (SELECT value FROM json_each(?)) " +
        "RETURNING session",
      accountId,
      JSON.stringify(sessions),
    )
    .toArray();
}

function setRest(sql: SqlStorage, ref: Session.Ref, rest: Session.Rest): void {
  sql
    .exec(
      "INSERT INTO GoalRest (accountId, session, rest) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (accountId, session) DO UPDATE SET rest = ?3 RETURNING session",
      ref.accountId,
      ref.id,
      JSON.stringify(rest),
    )
    .one();
}

/** Clear the goal it has, and say so in its history. */
function clear(sql: SqlStorage, accountId: number, act: ActBy): Goal.Val {
  const goal = move(sql, accountId, "cleared", null, act.now);
  insertAct(sql, accountId, goal, act, { kind: "set", goal: null });
  return goal;
}

/** The agent says it's done. */
function claim(
  sql: SqlStorage,
  accountId: number,
  evidence: readonly Goal.Evidence[],
  now: number,
): Goal.Val {
  const goal = move(sql, accountId, "says_done", { at: now, evidence }, now);
  insertAct(
    sql,
    accountId,
    goal,
    { by: accountId, now },
    {
      kind: "claim",
      evidence,
    },
  );
  return goal;
}

/** Its supervisor called it: `before` is the goal as it stood in this same transaction. */
function call(
  sql: SqlStorage,
  accountId: number,
  before: Goal.Val,
  called: Goal.Called,
  { by, now }: ActBy,
): Goal.Val {
  const lastCall: Goal.LastCall = {
    ...called,
    seq: before.acts + 1,
    by,
    at: now,
    version: before.version,
  };
  const goal = valOf(
    sql
      .exec<GoalRow>(
        "UPDATE Goal SET state = ?, stateAt = ?, claim = NULL, acts = acts + 1, lastCall = ? " +
          "WHERE accountId = ? RETURNING " +
          COLUMNS,
        called.verdict === "done" ? "done" : "working",
        now,
        JSON.stringify(lastCall),
        accountId,
      )
      .one(),
  );
  insertAct(sql, accountId, goal, { by, now }, { kind: "call", ...called });
  return goal;
}

type ActRow = {
  seq: number;
  kind: Goal.Act["kind"];
  at: number;
  by: number;
  version: number;
  said: string;
};

/** Its acts before `before` (all when null), newest first, at most `limit`. */
function selectActs(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  limit: number,
): Goal.Act[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, kind, at, by, version, said FROM GoalAct WHERE accountId = ? AND seq < ? " +
        "ORDER BY seq DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(
      ({ said, ...row }) =>
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- insertAct wrote it from an ActSaid of this kind
        ({ ...row, ...(JSON.parse(said) as object) }) as Goal.Act,
    );
}

export {
  goalMigrations as migrations,
  call,
  claim,
  clear,
  select,
  selectActs,
  set,
  setState,
  countNudge,
  forgetRests,
  selectRest,
  setRest,
};
