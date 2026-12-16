// The answers aspect's DO SQL. Every statement is synchronous, so a caller composes them in one
// transaction. Nothing prunes these rows: each answer has at most TOLD_MAX told and REPLIES_MAX
// replies, and they're the record of how a change of mind traveled.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/answers/0001-answers.sql";
import migration0002 from "../../migrations/answers/0002-told-reads-here.sql";
import type * as Repo from "../repo/repo.ts";
import type * as Answers from "./answers.ts";

const answersMigrations: readonly Migration[] = [
  { aspect: "answers", version: 1, name: "answers", sql: migration0001 },
  {
    aspect: "answers",
    version: 2,
    name: "told-reads-here",
    sql: migration0002,
  },
];

type AnswerRow = {
  readonly path: string;
  readonly version: number;
  readonly choice: string | null;
  readonly words: string | null;
  readonly byId: number | null;
  readonly at: number;
  readonly belief: string | null;
};

const ANSWER_COLUMNS =
  "path, version, choice, words, by_id AS byId, at, belief";

function selectAnswer(
  sql: SqlStorage,
  ref: Answers.Ref,
): Answers.Val | undefined {
  return sql
    .exec<AnswerRow>(
      "SELECT " + ANSWER_COLUMNS + " FROM answers WHERE path = ?",
      ref.path,
    )
    .toArray()[0];
}

/** Every answer kept, as it stands: as many as there are decision files that were answered. */
function selectAll(sql: SqlStorage): Answers.Val[] {
  return sql
    .exec<AnswerRow>("SELECT " + ANSWER_COLUMNS + " FROM answers")
    .toArray();
}

/** Put an answer in: the first version, or one past the version it replaces. */
function putAnswer(
  sql: SqlStorage,
  answer: Omit<Answers.Val, "version">,
): Answers.Val {
  return sql
    .exec<AnswerRow>(
      "INSERT INTO answers (path, version, choice, words, by_id, at, belief) VALUES (?, 1, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (path) DO UPDATE SET version = version + 1, choice = excluded.choice, " +
        "words = excluded.words, by_id = excluded.by_id, at = excluded.at, belief = excluded.belief " +
        "RETURNING " +
        ANSWER_COLUMNS,
      answer.path,
      answer.choice,
      answer.words,
      answer.byId,
      answer.at,
      answer.belief,
    )
    .one();
}

/** The newest answer to a belief; undefined when none is given (a decision file was taken back or deleted). */
function selectAnswering(
  sql: SqlStorage,
  belief: string,
): Answers.Val | undefined {
  return sql
    .exec<AnswerRow>(
      "SELECT " +
        ANSWER_COLUMNS +
        " FROM answers WHERE belief = ? AND choice IS NOT NULL ORDER BY at DESC, path LIMIT 1",
      belief,
    )
    .toArray()[0];
}

/** What was said to each of `beliefs` (at most BELIEFS_MAX), with how many heard it and replied. */
function selectAbout(
  sql: SqlStorage,
  beliefs: readonly string[],
): Answers.About[] {
  return sql
    .exec<{ [K in keyof Answers.About]: Answers.About[K] }>(
      "SELECT a.belief, a.path, a.choice AS said, a.by_id AS byId, a.at, " +
        "(SELECT count(DISTINCT t.account_id) FROM answer_told t WHERE t.path = a.path " +
        "AND t.version = a.version AND t.reached = 1) AS told, " +
        "(SELECT count(DISTINCT t.account_id) FROM answer_told t JOIN answer_replies r " +
        "ON r.path = t.path AND r.version = t.version AND r.account_id = t.account_id " +
        "WHERE t.path = a.path AND t.version = a.version AND t.reached = 1) AS replied " +
        "FROM answers a WHERE a.belief IN (SELECT value FROM json_each(?)) AND a.choice IS NOT NULL " +
        "ORDER BY a.at, a.path",
      JSON.stringify(beliefs),
    )
    .toArray();
}

type ToldRow = {
  readonly toldId: number;
  readonly accountId: number;
  readonly number: number | null;
  readonly repo: string | null;
  readonly why: string | null;
  readonly byId: number | null;
  readonly reached: number;
  readonly readsHere: number;
  readonly at: number;
};

type ToldWorkRow = ToldRow & {
  readonly title: string | null;
  readonly isPull: number | null;
  readonly state: string | null;
  readonly mergedAt: number | null;
};

const toldOf = (r: ToldRow): Answers.ToldVal => ({
  toldId: r.toldId,
  accountId: r.accountId,
  number: r.number,
  repo: r.repo,
  why: r.why,
  byId: r.byId,
  reached: r.reached !== 0,
  readsHere: r.readsHere !== 0,
  at: r.at,
});

function workOf(r: ToldWorkRow): Answers.Work | null {
  if (r.number === null || r.title === null) return null;
  return {
    number: r.number,
    title: r.title,
    isPull: r.isPull === 1,
    state:
      r.mergedAt !== null ? "merged" : r.state === "closed" ? "closed" : "open",
  };
}

/** Who was told of this version, in order, each with the work it was about as it stands now. */
function selectTold(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
  limit: number,
): Answers.After["told"] {
  return sql
    .exec<ToldWorkRow>(
      "SELECT t.told_id AS toldId, t.account_id AS accountId, t.number, t.repo, t.why, t.by_id AS byId, " +
        "t.reached, t.reads_here AS readsHere, t.at, i.title, i.is_pull AS isPull, i.state, i.merged_at AS mergedAt " +
        "FROM answer_told t LEFT JOIN issues i ON i.number = t.number AND t.repo IS NULL " +
        "WHERE t.path = ? AND t.version = ? ORDER BY t.told_id LIMIT ?",
      answer.path,
      answer.version,
      limit,
    )
    .toArray()
    .map((r) => ({ ...toldOf(r), work: workOf(r) }));
}

/** The pull requests an account has open here, newest first. */
function selectOpenPulls(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): { readonly number: number; readonly title: string }[] {
  return sql
    .exec<{ number: number; title: string }>(
      "SELECT number, title FROM issues WHERE author_id = ? AND is_pull = 1 AND state = 'open' " +
        "ORDER BY number DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray();
}

function countTold(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM answer_told WHERE path = ? AND version = ?",
      answer.path,
      answer.version,
    )
    .one().n;
}

/**
 * Record one account told; undefined when it already was, about the same work. Where githost told it
 * itself, of an answer that replaced another, the first to say why this one reaches it still can.
 */
function insertTold(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
  told: Omit<Answers.ToldVal, "toldId">,
): Answers.ToldVal | undefined {
  const row = sql
    .exec<ToldRow>(
      "INSERT INTO answer_told (path, version, account_id, number, repo, why, by_id, reached, reads_here, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (path, version, account_id, ifnull(number, 0), ifnull(repo, '')) DO UPDATE " +
        "SET why = excluded.why, by_id = excluded.by_id, at = excluded.at " +
        "WHERE answer_told.by_id IS NULL AND excluded.by_id IS NOT NULL " +
        "RETURNING told_id AS toldId, account_id AS accountId, " +
        "number, repo, why, by_id AS byId, reached, reads_here AS readsHere, at",
      answer.path,
      answer.version,
      told.accountId,
      told.number,
      told.repo,
      told.why,
      told.byId,
      told.reached ? 1 : 0,
      told.readsHere ? 1 : 0,
      told.at,
    )
    .toArray()[0];
  return row === undefined ? undefined : toldOf(row);
}

type ReplyRow = {
  readonly replyId: number;
  readonly accountId: number;
  readonly text: string;
  readonly question: string | null;
  readonly at: number;
};

const REPLY_COLUMNS =
  "reply_id AS replyId, account_id AS accountId, text, question, at";

/** What was said back to this version, in order. */
function selectReplies(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
  limit: number,
): Answers.ReplyVal[] {
  return sql
    .exec<ReplyRow>(
      "SELECT " +
        REPLY_COLUMNS +
        " FROM answer_replies WHERE path = ? AND version = ? ORDER BY reply_id LIMIT ?",
      answer.path,
      answer.version,
      limit,
    )
    .toArray();
}

function countReplies(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM answer_replies WHERE path = ? AND version = ?",
      answer.path,
      answer.version,
    )
    .one().n;
}

function insertReply(
  sql: SqlStorage,
  answer: Pick<Answers.Val, "path" | "version">,
  reply: {
    readonly accountId: Repo.AccountId;
    readonly text: string;
    readonly question: string | null;
    readonly at: Repo.Millis;
  },
): Answers.ReplyVal {
  return sql
    .exec<ReplyRow>(
      "INSERT INTO answer_replies (path, version, account_id, text, question, at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING " +
        REPLY_COLUMNS,
      answer.path,
      answer.version,
      reply.accountId,
      reply.text,
      reply.question,
      reply.at,
    )
    .one();
}

export {
  selectAbout,
  selectAll,
  selectAnswering,
  selectOpenPulls,
  answersMigrations as migrations,
  countReplies,
  countTold,
  insertReply,
  insertTold,
  putAnswer as put,
  selectAnswer as select,
  selectReplies,
  selectTold,
};
