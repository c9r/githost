// A clone's covers (migrations/packs/0010 and 0013; packs/cover-ops.ts): their rows and heads. The packs
// aspect's own tables; cover-ops is their only writer.
import type { SqlStorage } from "@cloudflare/workers-types";

type CoverState = "running" | "reported" | "ready" | "failed" | "dropped";

/** A base, what one ref reached, or a rest beyond a base (or of everything, with none): 0013. */
type CoverKind = "base" | "rest";

/** A cover, as its row has it. */
interface CoverVal {
  readonly id: number;
  readonly jobId: string;
  readonly kind: CoverKind;
  readonly state: CoverState;
  /** A base's ref and the commit it was at. */
  readonly ref: string | null;
  readonly tip: string | null;
  /** A rest's base. */
  readonly baseId: number | null;
  /** A base's: the bytes of the first rest that went ready beside it (0014), the share's floor. */
  readonly restFloor: number | null;
  /** A ready rest's: the last ref_log row its reach checks found nothing unreachable in (0015). */
  readonly clearedSeq: number | null;
  /** A ready rest's: suspended while a reach check covers the ref_log rows up to this one (0015). */
  readonly checkingSeq: number | null;
  /** Where the engine stores it: `<repo>/cover-<name>.pack`, or built as a flight, its parts' prefix. */
  readonly key: string;
  /** Built as a flight (0016): its parts after the first are this many bytes; null stored whole. */
  readonly flightSize: number | null;
  /** Built as a flight and ready: how many parts it has. */
  readonly parts: number | null;
  /** Re-headed from its `packs`, the visible ones (0017): it holds all they do. */
  readonly reheaded: boolean;
  /** The live keys it was built from. */
  readonly packs: readonly string[];
  /** ref_log's last seq as its roots were read. */
  readonly logSeq: number;
  /** Its header's count and its stored length, once ready. */
  readonly objects: number | null;
  readonly bytes: number | null;
  readonly startedAt: number;
  readonly deadline: number;
  /** The engine's report (a PackJobReport's result), between report and swap. */
  readonly result: string | null;
  readonly error: string | null;
}

type CoverRow = {
  readonly id: number;
  readonly job_id: string;
  readonly kind: CoverKind;
  readonly state: CoverState;
  readonly ref: string | null;
  readonly tip: string | null;
  readonly base_id: number | null;
  readonly rest_floor: number | null;
  readonly cleared_seq: number | null;
  readonly checking_seq: number | null;
  readonly key: string;
  readonly flight_size: number | null;
  readonly parts: number | null;
  readonly reheaded: number;
  readonly packs: string;
  readonly log_seq: number;
  readonly objects: number | null;
  readonly bytes: number | null;
  readonly started_at: number;
  readonly deadline: number;
  readonly result: string | null;
  readonly error: string | null;
};

const COLUMNS =
  "id, job_id, kind, state, ref, tip, base_id, rest_floor, cleared_seq, checking_seq, key, flight_size, parts, reheaded, packs, log_seq, objects, bytes, started_at, deadline, result, error";

const coverOf = (r: CoverRow): CoverVal => ({
  id: r.id,
  jobId: r.job_id,
  kind: r.kind,
  state: r.state,
  ref: r.ref,
  tip: r.tip,
  baseId: r.base_id,
  restFloor: r.rest_floor,
  clearedSeq: r.cleared_seq,
  checkingSeq: r.checking_seq,
  key: r.key,
  flightSize: r.flight_size,
  parts: r.parts,
  reheaded: r.reheaded === 1,
  packs: JSON.parse(r.packs) as string[],
  logSeq: r.log_seq,
  objects: r.objects,
  bytes: r.bytes,
  startedAt: r.started_at,
  deadline: r.deadline,
  result: r.result,
  error: r.error,
});

function one(
  sql: SqlStorage,
  where: string,
  ...args: unknown[]
): CoverVal | undefined {
  const [row] = sql
    .exec<CoverRow>(
      `SELECT ${COLUMNS} FROM pack_covers WHERE ${where} LIMIT 1`,
      ...args,
    )
    .toArray();
  return row === undefined ? undefined : coverOf(row);
}

/** The cover whose job is `jobId`. */
const selectCoverByJob = (
  sql: SqlStorage,
  jobId: string,
): CoverVal | undefined => one(sql, "job_id = ?", jobId);

/** The `kind` being built, if one is (pack_covers_building: at most one of each). */
const selectCoverBuilding = (
  sql: SqlStorage,
  kind: CoverKind,
): CoverVal | undefined =>
  one(sql, "kind = ? AND state IN ('running', 'reported')", kind);

/** The `kind` ready to stream, if one is (pack_covers_ready: at most one of each). */
const selectCoverReady = (
  sql: SqlStorage,
  kind: CoverKind,
): CoverVal | undefined => one(sql, "kind = ? AND state = 'ready'", kind);

/** A cover to build, running as job `jobId`, of `heads`. → its id. */
function insertCover(
  sql: SqlStorage,
  def: {
    readonly jobId: string;
    readonly kind: CoverKind;
    readonly ref: string | null;
    readonly tip: string | null;
    readonly baseId: number | null;
    readonly key: string;
    readonly flightSize: number | null;
    readonly reheaded: boolean;
    readonly packs: readonly string[];
    readonly logSeq: number;
    readonly startedAt: number;
    readonly deadline: number;
  },
  heads: readonly string[],
): number {
  const { id } = sql
    .exec<{ id: number }>(
      "INSERT INTO pack_covers (job_id, kind, ref, tip, base_id, state, key, flight_size, reheaded, packs, log_seq, started_at, deadline) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      def.jobId,
      def.kind,
      def.ref,
      def.tip,
      def.baseId,
      def.key,
      def.flightSize,
      def.reheaded ? 1 : 0,
      JSON.stringify(def.packs),
      def.logSeq,
      def.startedAt,
      def.deadline,
    )
    .one();
  sql.exec(
    "INSERT OR IGNORE INTO pack_cover_heads (cover_id, oid) SELECT ?, value FROM json_each(?)",
    id,
    JSON.stringify(heads),
  );
  return id;
}

/** Cover `id`'s heads, in order. */
function selectCoverHeads(sql: SqlStorage, id: number): string[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT oid FROM pack_cover_heads WHERE cover_id = ? ORDER BY oid",
      id,
    )
    .toArray()
    .map((r) => r.oid);
}

/** Job `jobId`'s report kept, once: false when the cover isn't running. */
function reportCover(sql: SqlStorage, jobId: string, result: string): boolean {
  return (
    sql.exec(
      "UPDATE pack_covers SET state = 'reported', result = ? WHERE job_id = ? AND state = 'running'",
      result,
      jobId,
    ).rowsWritten > 0
  );
}

/** Cover `id` is ready: `objects` in its header, `bytes` stored. */
function setCoverReady(
  sql: SqlStorage,
  id: number,
  objects: number,
  bytes: number,
  parts: number | null = null,
): void {
  sql.exec(
    "UPDATE pack_covers SET state = 'ready', objects = ?, bytes = ?, parts = ?, result = NULL WHERE id = ?",
    objects,
    bytes,
    parts,
    id,
  );
}

/** Cover `id` is built from `packs` now: a repack merged some of what it was built from into one. */
function setCoverPacks(
  sql: SqlStorage,
  id: number,
  packs: readonly string[],
): void {
  sql.exec(
    "UPDATE pack_covers SET packs = ? WHERE id = ?",
    JSON.stringify(packs),
    id,
  );
}

/** Base `id`'s rest floor, `bytes`, unless it has one: set once, by the first rest ready beside it. */
function setRestFloor(sql: SqlStorage, id: number, bytes: number): void {
  sql.exec(
    "UPDATE pack_covers SET rest_floor = ? WHERE id = ? AND rest_floor IS NULL",
    bytes,
    id,
  );
}

/** Rest `id` is suspended while a reach check covers the ref_log rows up to `seq`; undefined: it isn't. */
function setChecking(
  sql: SqlStorage,
  id: number,
  seq: number | undefined,
): void {
  sql.exec(
    "UPDATE pack_covers SET checking_seq = ? WHERE id = ?",
    seq ?? null,
    id,
  );
}

/** Rest `id`'s reach check found nothing unreachable through ref_log row `seq`. */
function setCleared(sql: SqlStorage, id: number, seq: number): void {
  sql.exec("UPDATE pack_covers SET cleared_seq = ? WHERE id = ?", seq, id);
}

/** Cover `id` ends `failed` or `dropped`, with why; its heads go. */
function endCover(
  sql: SqlStorage,
  id: number,
  state: "failed" | "dropped",
  error: string,
): void {
  sql.exec(
    "UPDATE pack_covers SET state = ?, error = ?, result = NULL WHERE id = ?",
    state,
    error,
    id,
  );
  sql.exec("DELETE FROM pack_cover_heads WHERE cover_id = ?", id);
}

/** Covers that ended, past the latest `keep`: their rows go, so the table stays small. */
function pruneCovers(sql: SqlStorage, keep: number): void {
  sql.exec(
    "DELETE FROM pack_covers WHERE state IN ('failed', 'dropped') AND id NOT IN (SELECT id FROM pack_covers WHERE state IN ('failed', 'dropped') ORDER BY id DESC LIMIT ?)",
    keep,
  );
}

/** The `kind` cover asked for before cover `id`, if one is still kept: its state and error. */
function selectPrevious(
  sql: SqlStorage,
  kind: CoverKind,
  id: number,
): CoverVal | undefined {
  return one(sql, "kind = ? AND id < ? ORDER BY id DESC", kind, id);
}

export type { CoverVal as Cover, CoverKind, CoverState };
export {
  endCover,
  insertCover,
  pruneCovers,
  reportCover,
  selectCoverBuilding,
  selectCoverByJob,
  selectCoverHeads,
  selectCoverReady,
  selectPrevious,
  setCoverPacks,
  setCoverReady,
  setCleared,
  setChecking,
  setRestFloor,
};
