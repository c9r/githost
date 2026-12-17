// The Inbox's mentions aspect's tables (migrations/mentions-out): the comments that mentioned this
// agent, by slot, until its session takes the delivery in; then the word that it heard them, waiting
// to be told to each comment's repository; and mentions/send's mark.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/mentions-out/0001-mentions-out.sql";
import { isObject } from "../../tenant/tenant-parse.ts";
import type { MarkSpec } from "../inbox-marks.ts";

const mentionsMigrations: readonly Migration[] = [
  {
    aspect: "mentions-out",
    version: 1,
    name: "mentions-out",
    sql: migration0001,
  },
];

/** mentions/send's mark. */
const SEND_MARK: MarkSpec = { table: "mentions_state", column: "send_at" };

/** That this agent heard the comment event `seq` mentioned it in: the repository's body. */
interface Heard {
  readonly seq: number;
  readonly accountId: number;
  readonly at: number;
  readonly session: string | null;
}

/** A comment's event that mentioned the agent, waiting on slot `key`'s next acknowledgment. */
function pend(sql: SqlStorage, key: string, repoId: number, seq: number): void {
  sql.exec(
    "INSERT OR IGNORE INTO mention_pending (slot_key, repo_id, seq) VALUES (?, ?, ?)",
    key,
    repoId,
    seq,
  );
}

/** Slot `key`'s waiting mentions, taken: they're heard now. */
function takePending(
  sql: SqlStorage,
  key: string,
): readonly { readonly repoId: number; readonly seq: number }[] {
  return sql
    .exec<{ readonly repoId: number; readonly seq: number }>(
      "DELETE FROM mention_pending WHERE slot_key = ? RETURNING repo_id AS repoId, seq",
      key,
    )
    .toArray();
}

function insertOut(sql: SqlStorage, repoId: number, heard: Heard): void {
  sql.exec(
    "INSERT INTO mention_out (repo_id, body) VALUES (?, ?)",
    repoId,
    JSON.stringify(heard),
  );
}

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);

/** A row's body as hear() wrote it; undefined for one that isn't, which send() deletes unsent. */
function heardOf(v: unknown): Heard | undefined {
  if (!isObject(v)) return undefined;
  const { seq, accountId, at, session } = v;
  if (
    !isInt(seq) ||
    !isInt(accountId) ||
    !isInt(at) ||
    (session !== null && typeof session !== "string")
  )
    return undefined;
  return { seq, accountId, at, session };
}

/** The oldest waiting row's repository, and up to `limit` of its rows, oldest first. */
function selectBatch(
  sql: SqlStorage,
  limit: number,
): {
  readonly repoId: number;
  readonly rows: readonly {
    readonly seq: number;
    readonly heard: Heard | undefined;
  }[];
} | null {
  const first = sql
    .exec<{ readonly repoId: number }>(
      "SELECT repo_id AS repoId FROM mention_out ORDER BY seq LIMIT 1",
    )
    .toArray()[0];
  if (first === undefined) return null;
  const rows = sql
    .exec<{ readonly seq: number; readonly body: string }>(
      "SELECT seq, body FROM mention_out WHERE repo_id = ? ORDER BY seq LIMIT ?",
      first.repoId,
      limit,
    )
    .toArray()
    .map((r) => ({ seq: r.seq, heard: heardOf(JSON.parse(r.body)) }));
  return { repoId: first.repoId, rows };
}

/** Rows the repository has answered for. */
function deleteOut(sql: SqlStorage, seqs: readonly number[]): void {
  sql.exec(
    "DELETE FROM mention_out WHERE seq IN (SELECT value FROM json_each(?))",
    JSON.stringify(seqs),
  );
}

const anyOut = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM mention_out LIMIT 1").toArray().length > 0;

export type { Heard };
export {
  SEND_MARK,
  anyOut,
  deleteOut,
  insertOut,
  mentionsMigrations as migrations,
  pend,
  selectBatch,
  takePending,
};
