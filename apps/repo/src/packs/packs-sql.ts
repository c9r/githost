// The pack aspect's tables (migrations/packs): packs, pack_garbage, receives, pack_work, pack_jobs,
// reclaim's pack_live and pack_job_roots. Every write here runs inside the caller's transactionSync (a
// commit, an expiry, a swap), never on its own.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Job, RootsRead } from "@githost/engine/contract";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ExportSql from "../export/export-sql.ts";
import type * as Repo from "../repo/repo.ts";
import migration0001 from "../../migrations/packs/0001-packs.sql";
import migration0002 from "../../migrations/packs/0002-pack-jobs.sql";
import migration0003 from "../../migrations/packs/0003-receive-seal.sql";
import migration0004 from "../../migrations/packs/0004-reclaim.sql";
import migration0005 from "../../migrations/packs/0005-receive-reserved.sql";
import migration0006 from "../../migrations/packs/0006-receive-listed.sql";
import migration0007 from "../../migrations/packs/0007-stray.sql";
import migration0008 from "../../migrations/packs/0008-hidden.sql";
import migration0009 from "../../migrations/packs/0009-commit-removals.sql";
import migration0010 from "../../migrations/packs/0010-covers.sql";
import migration0011 from "../../migrations/packs/0011-reach.sql";
import migration0012 from "../../migrations/packs/0012-receive-upload.sql";
import migration0013 from "../../migrations/packs/0013-cover-base.sql";
import migration0014 from "../../migrations/packs/0014-cover-floor.sql";
import migration0015 from "../../migrations/packs/0015-cover-reach.sql";
import migration0016 from "../../migrations/packs/0016-cover-flight.sql";
import migration0017 from "../../migrations/packs/0017-cover-rehead.sql";
import migration0018 from "../../migrations/packs/0018-jobs-started.sql";
import migration0019 from "../../migrations/packs/0019-job-roots-kept.sql";
import migration0020 from "../../migrations/packs/0020-receive-staged.sql";
import migration0021 from "../../migrations/packs/0021-roots-log.sql";
import migration0022 from "../../migrations/packs/0022-update-guard.sql";
import rootsLog0001 from "../../migrations/roots-log/0001-roots-log.sql";
import type { ReclaimPack } from "./packs.ts";
import type { PackLive } from "./plan.ts";

const packsMigrations: readonly Migration[] = [
  { aspect: "packs", version: 1, name: "packs", sql: migration0001 },
  { aspect: "packs", version: 2, name: "pack-jobs", sql: migration0002 },
  { aspect: "packs", version: 3, name: "receive-seal", sql: migration0003 },
  { aspect: "packs", version: 4, name: "reclaim", sql: migration0004 },
  { aspect: "packs", version: 5, name: "receive-reserved", sql: migration0005 },
  {
    aspect: "packs",
    version: 6,
    name: "receive-listed",
    sql: migration0006,
  },
  { aspect: "packs", version: 7, name: "stray", sql: migration0007 },
  { aspect: "packs", version: 8, name: "hidden", sql: migration0008 },
  { aspect: "packs", version: 9, name: "commit-removals", sql: migration0009 },
  { aspect: "packs", version: 10, name: "covers", sql: migration0010 },
  { aspect: "packs", version: 11, name: "reach", sql: migration0011 },
  {
    aspect: "packs",
    version: 12,
    name: "receive-upload",
    sql: migration0012,
  },
  { aspect: "packs", version: 13, name: "cover-base", sql: migration0013 },
  { aspect: "packs", version: 14, name: "cover-floor", sql: migration0014 },
  { aspect: "packs", version: 15, name: "cover-reach", sql: migration0015 },
  { aspect: "packs", version: 16, name: "cover-flight", sql: migration0016 },
  { aspect: "packs", version: 17, name: "cover-rehead", sql: migration0017 },
  { aspect: "packs", version: 18, name: "jobs-started", sql: migration0018 },
  { aspect: "packs", version: 19, name: "job-roots-kept", sql: migration0019 },
  { aspect: "packs", version: 20, name: "receive-staged", sql: migration0020 },
  { aspect: "packs", version: 21, name: "roots-log", sql: migration0021 },
  { aspect: "packs", version: 22, name: "update-guard", sql: migration0022 },
];

/**
 * The roots log's migrations (migrations/roots-log): an aspect of its own, applied before any
 * aspect whose tables log into it (repo-domain.ts MIGRATIONS), and never exported.
 */
const rootsLogMigrations: readonly Migration[] = [
  { aspect: "roots-log", version: 1, name: "roots-log", sql: rootsLog0001 },
];

/** A pack's cut: the commits it starts from and the tips it reaches (the stream plan's). */
interface PackCut {
  readonly bottom: readonly string[];
  readonly heads: readonly string[];
}

/** A live pack, as the plans read it. */
interface PackVal {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  readonly cut: PackCut | null;
  /** A repack's inputs; null for a pack a push stored. */
  readonly merged: readonly string[] | null;
  /** Tips it holds that no ref reached when it was listed (UNKNOWN_TIP: some); absent: none. Never streamed. */
  readonly stray?: readonly string[] | undefined;
  /**
   * What only kept tips, drafts, decisions and the queue reach (migration 0008): never streamed,
   * merged or given to a push's check. Marked stray while a ref move may have made a ref reach
   * into it.
   */
  readonly hidden: boolean;
}

/** A stray tip nobody can name: only a scan or a rewrite clears it. */
const UNKNOWN_TIP = "unknown";
/**
 * A deletion's or forced update's mark (ReclaimOps.noteHidden): the old tip is reached now only by
 * its kept tip, which no clone may be streamed, so the pack is stray to streaming as UNKNOWN_TIP is.
 * But what a kept tip reaches may be read by its id (a kept tip is a staying root, and the scan's set
 * holds what it reaches), so a pack marked only this is still one a read by id may be given
 * (selectReadable). Without it, every force-push or deletion on a busy repository made every commit
 * pushed since the last scan unreadable by id until the next: a CI checkout of a main that had moved on.
 */
const MOVED_TIP = "moved";
/**
 * The same mark naming its tip, `moved:<old tip>`, which a reach check once cleared. None is written
 * now, but packs marked so keep it until a scan or a rewrite clears it, read as MOVED_TIP is.
 */
const MOVED_PREFIX = "moved:";
/** Whether a stray mark is a move's (MOVED_TIP or `moved:<tip>`): what it covers may be read by id. */
const isMoveMark = (mark: string): boolean =>
  mark === MOVED_TIP || mark.startsWith(MOVED_PREFIX);
/** More stray tips than this aren't named: every fetch reads the row. */
const MAX_STRAY = 64;

/**
 * A pack's stray tips as kept, at most MAX_STRAY: past it, the named moves fold into MOVED_TIP (still
 * readable by id), and past it still, the whole list is UNKNOWN_TIP.
 */
function capStray(tips: readonly string[]): string[] {
  const all = [...new Set(tips)];
  if (all.length <= MAX_STRAY) return all;
  const folded = [
    ...new Set(all.map((t) => (t.startsWith(MOVED_PREFIX) ? MOVED_TIP : t))),
  ];
  return folded.length <= MAX_STRAY ? folded : [UNKNOWN_TIP];
}

/**
 * What's known of the objects a new pack shares with the listed ones. `counted`: `duplicates` of them
 * are in the packs `against`, so it says nothing of a pack not named there. `uncounted`: nobody
 * looked. A full clone streams packs recorded with no duplicates back to back, and git refuses a
 * stream holding an object twice, so 0 is only ever recorded on a count.
 */
type Overlap =
  | {
      readonly kind: "counted";
      readonly duplicates: number;
      readonly against: readonly string[];
    }
  | { readonly kind: "uncounted" };

const UNCOUNTED: Overlap = { kind: "uncounted" };

/** A pack to record. */
interface PackDef {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  /** Who stored it: the pusher's login, or repo's own work. */
  readonly agent: string;
  readonly cut: PackCut | null;
  readonly merged: readonly string[] | null;
  /**
   * Tips it holds that nothing listing it makes a ref's, such as a refused ref's (PackVal): whoever
   * lists a pack without moving a ref to all it was made for must say so, or clones hand it out.
   */
  readonly stray?: readonly string[] | undefined;
  /** A rewrite's pack of what only kept roots reach (PackVal). */
  readonly hidden?: boolean;
  /**
   * Only the reachable set in force vouches for what it holds, whatever its seq (selectReadable): a
   * merge of what that set judged unreachable with what was listed since.
   */
  readonly judged?: boolean;
}

/** A push between start and commit. */
interface ReceiveVal {
  readonly id: string;
  readonly packKey: string;
  readonly reservation: string;
  readonly exp: number;
  /** The SHA-256 (hex) of the claim token that started it, and when: its commit may present it late. */
  readonly sealHash: string | null;
  readonly startedAt: number;
  /** The bytes a push reserved before its size was known; absent or null: sized otherwise. */
  readonly reserved?: number | null;
  /** The packs listed when it opened (a push's, an import's): what its count was made against (Overlap). */
  readonly listed?: readonly string[] | undefined;
  /** The multipart upload of its pack that it owns (push-via-r2.md); absent or null: none. */
  readonly uploadId?: string | null | undefined;
  /** A file staged from a page (0020-receive-staged.sql): the account whose commit may name it. */
  readonly stagedBy?: number | null | undefined;
}

type PackRow = {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  readonly bottom: string | null;
  readonly heads: string | null;
  readonly merged: string | null;
  readonly stray: string | null;
  readonly hidden: number;
};

type ReceiveRow = {
  readonly id: string;
  readonly pack_key: string;
  readonly reservation: string;
  readonly exp: number;
  readonly seal_hash: string | null;
  readonly started_at: number | null;
  readonly reserved: number | null;
  readonly listed: string | null;
  readonly upload_id: string | null;
};

const split = (s: string): string[] => (s === "" ? [] : s.split(","));

function fromPackRow(r: PackRow): PackVal {
  return {
    key: r.key,
    objects: r.objects,
    bytes: r.bytes,
    duplicates: r.duplicates,
    cut:
      r.bottom === null || r.heads === null
        ? null
        : { bottom: split(r.bottom), heads: split(r.heads) },
    merged: r.merged === null ? null : split(r.merged),
    ...(r.stray === null ? {} : { stray: split(r.stray) }),
    hidden: r.hidden !== 0,
  };
}

/** The live packs, oldest first. */
function selectPacks(sql: SqlStorage): PackVal[] {
  return sql
    .exec<PackRow>(
      "SELECT key, objects, bytes, duplicates, bottom, heads, merged, stray, hidden FROM packs ORDER BY seq",
    )
    .toArray()
    .map(fromPackRow);
}

/**
 * Record a stored pack. A count is good only against the packs it was made with: for a push, those
 * listed when its receive opened (ReceiveVal's `listed`, the gateway's state.packs), not only
 * those its check used. A listed pack it doesn't name, other than a repack whose inputs it all names,
 * may share objects with this one, so this one is marked as having duplicates; an uncounted pack is,
 * beside any other at all. A cut is kept only for a pack with none. A caller follows with
 * JobsOps.noteInsert, which schedules what clears the mark.
 */
function insertPack(
  sql: SqlStorage,
  pack: PackDef,
  overlap: Overlap,
  now: number,
): void {
  const seen = new Set(overlap.kind === "counted" ? overlap.against : []);
  // A hidden pack is never streamed beside this one, so sharing objects with it is no overlap.
  const others = sql
    .exec<{ key: string; merged: string | null }>(
      "SELECT key, merged FROM packs WHERE hidden = 0",
    )
    .toArray();
  const unseen = others.some(
    (p) =>
      !seen.has(p.key) &&
      (p.merged === null || !split(p.merged).every((k) => seen.has(k))),
  );
  const counted = overlap.kind === "counted" ? overlap.duplicates : 0;
  const duplicates = unseen ? Math.max(counted, 1) : counted;
  const cut = duplicates === 0 ? pack.cut : null;
  const stray = capStray(pack.stray ?? []);
  sql.exec(
    "INSERT INTO packs (key, objects, bytes, duplicates, agent, at, bottom, heads, merged, stray, hidden, judged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    pack.key,
    pack.objects,
    pack.bytes,
    duplicates,
    pack.agent,
    now,
    cut === null ? null : cut.bottom.join(","),
    cut === null ? null : cut.heads.join(","),
    pack.merged === null ? null : pack.merged.join(","),
    stray.length === 0 ? null : stray.join(","),
    pack.hidden === true ? 1 : 0,
    pack.judged === true ? 1 : 0,
  );
}

/**
 * Mark packs as holding what a clone mustn't be given, until reclaim's scan says they don't
 * (replaceLive) or its rewrite splits it off: every pack (`all`, an administrator's expiry of kept
 * tips), those that aren't hidden (`visible`, after a deletion or a forced update, which only takes
 * reach away, so no ref comes to reach into a hidden pack), or the hidden ones (after a ref moved to
 * something they may hold). `mark`: MOVED_TIP where a read by id may still be given what they hold,
 * UNKNOWN_TIP (the default) where it mayn't.
 */
function markUnknown(
  sql: SqlStorage,
  which: "all" | "visible" | "hidden",
  mark: typeof UNKNOWN_TIP | typeof MOVED_TIP = UNKNOWN_TIP,
): void {
  const only = {
    all: "",
    visible: " AND hidden = 0",
    hidden: " AND hidden = 1",
  }[which];
  sql.exec(
    `UPDATE packs SET stray = CASE WHEN stray IS NULL THEN ?1 ELSE stray || ',' || ?1 END WHERE instr(',' || COALESCE(stray, '') || ',', ',' || ?1 || ',') = 0${only}`,
    mark,
  );
}

/** Whether the list has a hidden pack. */
function hasHidden(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM packs WHERE hidden = 1 LIMIT 1").toArray().length >
    0
  );
}

/** Refs moved to `oids`: those tips are stray no more, in any pack that held one. */
function reachStray(sql: SqlStorage, oids: readonly string[]): void {
  const reached = new Set(oids);
  for (const { key, stray } of sql
    .exec<{ key: string; stray: string }>(
      "SELECT key, stray FROM packs WHERE stray IS NOT NULL",
    )
    .toArray()) {
    const tips = split(stray);
    const left = tips.filter((t) => !reached.has(t));
    if (left.length < tips.length)
      sql.exec(
        "UPDATE packs SET stray = ? WHERE key = ?",
        left.length === 0 ? null : left.join(","),
        key,
      );
  }
}

/**
 * `by` names `oids` (a tree its blobs, a commit its tree): a ref that reaches it reaches them, so in
 * any pack where one of them was the stray tip, `by` is now. A pack that's still marked is served as
 * the engine builds it, so one that another object could have cleared only costs that.
 */
function nameStray(sql: SqlStorage, oids: readonly string[], by: string): void {
  const named = new Set(oids);
  for (const { key, stray } of sql
    .exec<{ key: string; stray: string }>(
      "SELECT key, stray FROM packs WHERE stray IS NOT NULL",
    )
    .toArray()) {
    const tips = split(stray);
    if (tips.some((t) => named.has(t)))
      sql.exec(
        "UPDATE packs SET stray = ? WHERE key = ?",
        [...new Set(tips.map((t) => (named.has(t) ? by : t)))].join(","),
        key,
      );
  }
}

/**
 * How long a garbage pack stays in R2: a fetch or clone planned from the list just before can still
 * be reading it (the gateway's PACK_GRACE_MS). Engines stop serving a rewritten pack at once
 * (`forget`), so the grace is for readers of R2 alone.
 */
const COLLECT_GRACE_MS = 15 * 60_000;

/** pack_work's mark while a person waits for reclaim (reclaim-ops.ts ASKED): a removal they asked for. */
const RECLAIM_ASKED = "reclaim-asked";

/**
 * A pack no ref needs: packs/collect deletes it from R2 after the grace. Every garbage row arms the
 * `collect` mark if it isn't armed, with its message, so no writer can leave garbage uncollected.
 */
function insertGarbage(
  sql: SqlStorage,
  key: string,
  reason: string,
  now: number,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO pack_garbage (key, at, reason) VALUES (?, ?, ?)",
    key,
    now,
    reason,
  );
  const at = now + COLLECT_GRACE_MS;
  if (markWork(sql, "collect", at))
    QueueSql.enqueue(
      sql,
      { type: "packs/collect" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
    );
}

/**
 * Up to `limit` garbage keys stored at or before `before`, oldest first, none of them listed again
 * (a key re-listed stays in R2) or pinned by an open export (export-sql.ts).
 */
function selectCollectable(
  sql: SqlStorage,
  before: number,
  limit: number,
): string[] {
  return sql
    .exec<{ key: string }>(
      "SELECT g.key FROM pack_garbage g WHERE g.at <= ? AND NOT EXISTS (SELECT 1 FROM packs p WHERE p.key = g.key) AND " +
        ExportSql.PINNED +
        " ORDER BY g.at LIMIT ?",
      before,
      limit,
    )
    .toArray()
    .map((r) => r.key);
}

/** Why a repack's swap makes its inputs garbage: a repack drops no object, so a push may still rely on one. */
const REPACKED = "repacked";

/**
 * Those of `keys` a repack merged (garbage as REPACKED), at any depth or into nothing: every object
 * each held is in a listed pack still. Rows outlive any push (COLLECT_GRACE_MS over a receive's
 * life), so a push in flight across the swap finds its keys here. One query.
 */
function selectRepacked(sql: SqlStorage, keys: readonly string[]): Set<string> {
  return new Set(
    sql
      .exec<{ key: string }>(
        "SELECT g.key FROM pack_garbage g WHERE g.reason = ? AND g.key IN (SELECT value FROM json_each(?))",
        REPACKED,
        JSON.stringify(keys),
      )
      .toArray()
      .map((r) => r.key),
  );
}

/**
 * When the oldest garbage left was recorded, or undefined when there's none. An open export's
 * pinned packs aren't counted: its end arms collect again (ExportOps).
 */
function selectGarbageOldest(sql: SqlStorage): number | undefined {
  const [row] = sql
    .exec<{ at: number | null }>(
      "SELECT MIN(g.at) AS at FROM pack_garbage g WHERE " + ExportSql.PINNED,
    )
    .toArray();
  return row?.at ?? undefined;
}

/** Garbage deleted from R2 (or handed to the network's ledger): its rows go. */
/** Whether `key` is a pack's, or garbage already: either way something names it. */
function isRecorded(sql: SqlStorage, key: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM packs WHERE key = ? UNION ALL SELECT 1 FROM pack_garbage WHERE key = ? LIMIT 1",
        key,
        key,
      )
      .toArray().length > 0
  );
}

/** When `key` became garbage (the time collect counts its grace from), or undefined when it isn't. */
function selectGarbageAt(sql: SqlStorage, key: string): number | undefined {
  const [row] = sql
    .exec<{ at: number }>("SELECT at FROM pack_garbage WHERE key = ?", key)
    .toArray();
  return row?.at;
}

function deleteGarbage(sql: SqlStorage, keys: readonly string[]): void {
  for (const key of keys)
    sql.exec("DELETE FROM pack_garbage WHERE key = ?", key);
}

/** A named counter in pack_work's cursor (a step's failures so far), 0 when unset. */
function selectCount(sql: SqlStorage, name: string): number {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = ?",
      name,
    )
    .toArray();
  const n = Number(row?.cursor ?? 0);
  return Number.isSafeInteger(n) ? n : 0;
}

function setCount(sql: SqlStorage, name: string, n: number): void {
  if (n === 0) sql.exec("DELETE FROM pack_work WHERE name = ?", name);
  else
    sql.exec(
      "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES (?, NULL, ?)",
      name,
      String(n),
    );
}

function insertReceive(sql: SqlStorage, r: ReceiveVal): void {
  sql.exec(
    "INSERT INTO receives (id, pack_key, reservation, exp, seal_hash, started_at, reserved, listed, upload_id, staged_by) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.id,
    r.packKey,
    r.reservation,
    r.exp,
    r.sealHash,
    r.startedAt,
    r.reserved ?? null,
    r.listed === undefined ? null : r.listed.join(","),
    r.uploadId ?? null,
    r.stagedBy ?? null,
  );
}

/** A staged file's receive, as its commit reads it (0020-receive-staged.sql). */
interface StagedVal {
  readonly id: string;
  readonly packKey: string;
  readonly stagedBy: number;
  readonly blob: string;
  /** The pack's bytes: what was reserved for it. */
  readonly bytes: number;
}

/**
 * Set staged receive `id`'s blob once its pack is stored: false when it's gone, past `now`, not
 * `by`'s, or already has one.
 */
function setStagedBlob(
  sql: SqlStorage,
  id: string,
  by: number,
  blob: string,
  now: number,
): boolean {
  return (
    sql.exec(
      "UPDATE receives SET blob = ? WHERE id = ? AND staged_by = ? AND blob IS NULL AND exp >= ?",
      blob,
      id,
      by,
      now,
    ).rowsWritten === 1
  );
}

/** Whether receive `id` is a staged one of `by`'s, named or not. */
function selectStagedOpen(sql: SqlStorage, id: string, by: number): boolean {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM receives WHERE id = ? AND staged_by = ?",
        id,
        by,
      )
      .one().n > 0
  );
}

/** The live staged receives among `ids` that are `by`'s and stored, by id. */
function selectStaged(
  sql: SqlStorage,
  ids: readonly string[],
  by: number,
  now: number,
): Map<string, StagedVal> {
  const out = new Map<string, StagedVal>();
  if (ids.length === 0) return out;
  const rows = sql
    .exec<{
      id: string;
      pack_key: string;
      staged_by: number;
      blob: string;
      reserved: number;
    }>(
      "SELECT id, pack_key, staged_by, blob, reserved FROM receives WHERE id IN (" +
        ids.map(() => "?").join(", ") +
        ") AND staged_by = ? AND blob IS NOT NULL AND exp >= ?",
      ...ids,
      by,
      now,
    )
    .toArray();
  for (const r of rows)
    out.set(r.id, {
      id: r.id,
      packKey: r.pack_key,
      stagedBy: r.staged_by,
      blob: r.blob,
      bytes: r.reserved,
    });
  return out;
}

/** The claim a live receive was started under, and when: undefined once it's gone or past its expiry. */
function receiveSeal(
  sql: SqlStorage,
  id: string,
  now: number,
): { sealHash: string; startedAt: number } | undefined {
  const [row] = sql
    .exec<{ seal_hash: string | null; started_at: number | null }>(
      "SELECT seal_hash, started_at FROM receives WHERE id = ? AND exp >= ?",
      id,
      now,
    )
    .toArray();
  return row === undefined || row.seal_hash === null || row.started_at === null
    ? undefined
    : { sealHash: row.seal_hash, startedAt: row.started_at };
}

/** Take the receive `id` out: what start recorded, or undefined when it's gone (committed or expired). */
function takeReceive(sql: SqlStorage, id: string): ReceiveVal | undefined {
  const [row] = sql
    .exec<ReceiveRow>(
      "DELETE FROM receives WHERE id = ? " +
        "RETURNING id, pack_key, reservation, exp, seal_hash, started_at, reserved, listed, upload_id",
      id,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        id: row.id,
        packKey: row.pack_key,
        reservation: row.reservation,
        exp: row.exp,
        sealHash: row.seal_hash,
        startedAt: row.started_at ?? 0,
        reserved: row.reserved,
        listed: row.listed === null ? undefined : split(row.listed),
        uploadId: row.upload_id,
      };
}

/**
 * Record `uploadId` as receive `id`'s upload (push-via-r2.md), so its expiry aborts it: false when
 * the receive is gone or past `now`, or already has one, and the caller aborts it instead.
 */
function setReceiveUpload(
  sql: SqlStorage,
  id: string,
  uploadId: string,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE receives SET upload_id = ? WHERE id = ? AND upload_id IS NULL AND exp >= ? RETURNING id",
        uploadId,
        id,
        now,
      )
      .toArray().length > 0
  );
}

/** The pack key a receive was started with (its engine call's `key`); null once it's gone. */
function receiveKey(sql: SqlStorage, id: string): string | null {
  const [row] = sql
    .exec<{ pack_key: string }>(
      "SELECT pack_key FROM receives WHERE id = ?",
      id,
    )
    .toArray();
  return row?.pack_key ?? null;
}

/** What a live receive reserved before its size was known: null when sized otherwise or gone. */
function receiveReserved(sql: SqlStorage, id: string): number | null {
  const [row] = sql
    .exec<{ reserved: number | null }>(
      "SELECT reserved FROM receives WHERE id = ?",
      id,
    )
    .toArray();
  return row?.reserved ?? null;
}

/** The packs rewrites replaced most recently, at most REWRITTEN_KEPT (pack_work 'rewritten'). */
const REWRITTEN_KEPT = 32;

/**
 * The packs rewrites replaced most recently (the gateway's reclaim_gone): a push the engine checked
 * against one of them may rely on an object the rewrite dropped as unreachable, so git-receive
 * refuses it as stale (rev-engine's E3).
 */
function selectRewritten(sql: SqlStorage): Set<string> {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'rewritten'",
    )
    .toArray();
  const keys: unknown =
    row?.cursor === null || row?.cursor === undefined
      ? []
      : JSON.parse(row.cursor);
  return new Set(
    Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [],
  );
}

/** A rewrite replaced `key`: kept among the last REWRITTEN_KEPT. In the swap's transaction. */
function addRewritten(sql: SqlStorage, key: string): void {
  const keys = [...selectRewritten(sql), key].slice(-REWRITTEN_KEPT);
  sql.exec(
    "INSERT INTO pack_work (name, due_at, cursor) VALUES ('rewritten', NULL, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor",
    JSON.stringify(keys),
  );
}

/** The keys every grant must name in `forget` until the engine echoes them. */
function selectForget(sql: SqlStorage): string[] {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'forget'",
    )
    .toArray();
  if (row?.cursor === null || row?.cursor === undefined) return [];
  const keys: unknown = JSON.parse(row.cursor);
  return Array.isArray(keys) && keys.every((k) => typeof k === "string")
    ? keys
    : [];
}

/** Drop the keys the engine said it has forgotten from the forget list. */
function dropForgotten(sql: SqlStorage, forgotten: readonly string[]): void {
  if (forgotten.length === 0) return;
  const gone = new Set(forgotten);
  const left = selectForget(sql).filter((k) => !gone.has(k));
  if (left.length === 0)
    sql.exec("DELETE FROM pack_work WHERE name = 'forget'");
  else
    sql.exec(
      "UPDATE pack_work SET cursor = ? WHERE name = 'forget'",
      JSON.stringify(left),
    );
}

/** Whether a purge has deleted every object stored under the repository's prefix. */
function selectPurged(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM pack_work WHERE name = 'purge' AND cursor = 'done'")
      .toArray().length > 0
  );
}

/** Where a networked purge's listing resumes (its kept keys stay listed), or null from the start. */
function selectPurgeCursor(sql: SqlStorage): string | null {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'purge-cursor'",
    )
    .toArray();
  return row?.cursor ?? null;
}

function setPurgeCursor(sql: SqlStorage, cursor: string): void {
  sql.exec(
    "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('purge-cursor', NULL, ?)",
    cursor,
  );
}

/** A networked purge has deleted what its own prefix holds; what it borrowed comes next. */
function markOwnPurged(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('purge-own', NULL, 'done')",
  );
}

function selectOwnPurged(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM pack_work WHERE name = 'purge-own'").toArray()
      .length > 0
  );
}

/**
 * The listed packs outside `prefix` (borrowed from others in the network), all under the first
 * such prefix by key, at most `limit`: one owner's at a time, so one delete covers them.
 */
function selectBorrowed(
  sql: SqlStorage,
  prefix: string,
  limit: number,
): string[] {
  const [first] = sql
    .exec<{ key: string }>(
      "SELECT key FROM packs WHERE substr(key, 1, ?) <> ? ORDER BY key LIMIT 1",
      prefix.length,
      prefix,
    )
    .toArray();
  if (first === undefined) return [];
  const owner = first.key.slice(0, first.key.indexOf("/") + 1);
  return sql
    .exec<{ key: string }>(
      "SELECT key FROM packs WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
      owner.length,
      owner,
      limit,
    )
    .toArray()
    .map((r) => r.key);
}

/** A purge's objects are all deleted. */
function markPurged(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('purge', NULL, 'done')",
  );
}

/**
 * The code cache's epoch (code-cache.ts): moved by every swap that drops a pack, after which what
 * the dropped packs alone held is gone from storage, so cached reads of it must go too. 0 before
 * the first.
 */
function selectCacheEpoch(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'cache_epoch'",
    )
    .toArray();
  const n = Number(row?.cursor ?? 0);
  return Number.isSafeInteger(n) ? n : 0;
}

/** A swap dropped packs: the code cache's values before it are read no more. */
function bumpCacheEpoch(sql: SqlStorage): void {
  sql.exec(
    "INSERT INTO pack_work (name, due_at, cursor) VALUES ('cache_epoch', NULL, '1') " +
      "ON CONFLICT (name) DO UPDATE SET cursor = CAST(CAST(cursor AS INTEGER) + 1 AS TEXT)",
  );
}

/** A Container job's state: running until its report, then swapped or refused. */
type PackJobState = "running" | "reported" | "swapped" | "refused";

/** A Container job to record, as it starts. */
interface PackJobDef {
  readonly jobId: string;
  readonly kind: Job["kind"];
  /** The packs it replaces. */
  readonly inputs: readonly string[];
  /** The pack it stores; null for a scan. */
  readonly outputKey: string | null;
  readonly startedAt: number;
  /** When a job still running is refused (packs/swap, scheduled at it). */
  readonly deadline: number;
  /** A scan's reachable set: its key, and the highest seq listed as its roots' copy began. */
  readonly reach?: Reach | null;
}

/** A reachable set (pack_reach): its key, and the highest seq listed before its roots were copied. */
interface Reach {
  readonly key: string;
  readonly seq: number;
}

/** A Container job, as its swap reads it. */
interface PackJobVal extends PackJobDef {
  readonly state: PackJobState;
  /** A scan's, rewrite's or check's roots as sent (engine.ts RootsRead); null for other jobs, or unrecorded. */
  readonly rootsSent: RootsRead | null;
  /** The engine's report (PackJobReport's `result`), as JSON; null until reported. */
  readonly result: string | null;
  readonly lastError: string | null;
}

type PackJobRow = {
  readonly job_id: string;
  readonly kind: Job["kind"];
  readonly state: PackJobState;
  readonly inputs: string;
  readonly output_key: string | null;
  readonly started_at: number;
  readonly deadline: number;
  readonly reach_key: string | null;
  readonly reach_seq: number | null;
  readonly result: string | null;
  readonly last_error: string | null;
  readonly roots_hash: string | null;
};

/** The highest seq listed, 0 with none: what a scan's set will have judged (Reach). */
function selectMaxSeq(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM packs")
    .toArray();
  return row?.seq ?? 0;
}

/** The reachable set in force, if a scan has stored one. */
function selectReach(sql: SqlStorage): Reach | undefined {
  const [row] = sql
    .exec<{ key: string; seq: number }>(
      "SELECT key, seq FROM pack_reach WHERE id = 1",
    )
    .toArray();
  return row;
}

function setReach(sql: SqlStorage, reach: Reach, now: number): void {
  sql.exec(
    "INSERT INTO pack_reach (id, key, seq, at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET key = excluded.key, seq = excluded.seq, at = excluded.at",
    reach.key,
    reach.seq,
    now,
  );
}

/**
 * What a read by id is checked against (engine.ts Readable, less its ids): the set in force, and the
 * packs whose every object may be read: those listed since it that hold no tip a ref refused or a
 * move may have let go (stray; MOVED_TIP alone isn't, since what a kept tip reaches may be read by
 * id) and that it doesn't judge alone. Before any set, every such pack. Bounded by the packs listed,
 * never by history.
 */
function selectReadable(sql: SqlStorage): {
  reach: string | null;
  fresh: string[];
} {
  const reach = selectReach(sql);
  // Every mark a move's: MOVED_TIP or `moved:<tip>`. The others are object ids (hex) or UNKNOWN_TIP,
  // so a mark starting with anything but "m" is one a read by id mayn't be given.
  const readable = "(stray IS NULL OR (',' || stray) NOT GLOB '*,[^m]*')";
  // With a set, only the packs listed since it, unjudged; before any, every one. Either way a range
  // of seq, read by the key.
  const fresh = sql
    .exec<{ key: string }>(
      "SELECT key FROM packs WHERE seq > ?1 AND (?2 OR judged = 0) AND " +
        readable +
        " ORDER BY seq",
      reach?.seq ?? 0,
      reach === undefined ? 1 : 0,
    )
    .toArray()
    .map((r) => r.key);
  return { reach: reach?.key ?? null, fresh };
}

/**
 * Which of `inputs` sit on each side of the set in force: those only it may vouch for (judged: one
 * already is, or was listed before the set's roots were copied and held what the scan found
 * unreachable, or wasn't scanned), and those listed since it (fresh), whose objects a read by id is
 * given by their own listing. The rest, listed before and wholly reachable, are on neither. With no
 * set, none is on either. Bounded by `inputs`, a merge's.
 */
function selectMergeSides(
  sql: SqlStorage,
  inputs: readonly string[],
): { judged: string[]; fresh: string[] } {
  const reach = selectReach(sql);
  if (reach === undefined) return { judged: [], fresh: [] };
  const rows = sql
    .exec<{ key: string; judged: number; fresh: number }>(
      `SELECT p.key,
        (p.judged = 1 OR (p.seq <= ?2 AND (l.key IS NULL OR l.unreachable > 0))) AS judged,
        (p.judged = 0 AND p.seq > ?2) AS fresh
      FROM packs p LEFT JOIN pack_live l ON l.key = p.key
      WHERE p.key IN (SELECT value FROM json_each(?1))
      ORDER BY p.seq`,
      JSON.stringify(inputs),
      reach.seq,
    )
    .toArray();
  return {
    judged: rows.filter((r) => r.judged === 1).map((r) => r.key),
    fresh: rows.filter((r) => r.fresh === 1).map((r) => r.key),
  };
}

/**
 * Whether a merge of `inputs` is one only the set in force may vouch for (PackDef's judged), and
 * whether it takes a pack listed since (selectMergeSides): never both (JobsOps unmixed).
 */
function selectMergeJudged(
  sql: SqlStorage,
  inputs: readonly string[],
): { judged: boolean; fresh: boolean } {
  const sides = selectMergeSides(sql, inputs);
  return { judged: sides.judged.length > 0, fresh: sides.fresh.length > 0 };
}

/** Drop a live pack (a job's input, at its swap), and its scan row. */
function deletePack(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM packs WHERE key = ?", key);
  sql.exec("DELETE FROM pack_live WHERE key = ?", key);
}

function insertJob(sql: SqlStorage, job: PackJobDef): void {
  sql.exec(
    "INSERT INTO pack_jobs (job_id, kind, state, inputs, output_key, started_at, deadline, reach_key, reach_seq) VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?)",
    job.jobId,
    job.kind,
    JSON.stringify(job.inputs),
    job.outputKey,
    job.startedAt,
    job.deadline,
    job.reach?.key ?? null,
    job.reach?.seq ?? null,
  );
}

function selectJob(sql: SqlStorage, jobId: string): PackJobVal | undefined {
  const [row] = sql
    .exec<PackJobRow>(
      "SELECT job_id, kind, state, inputs, output_key, started_at, deadline, reach_key, reach_seq, result, last_error, roots_hash FROM pack_jobs WHERE job_id = ?",
      jobId,
    )
    .toArray();
  if (row === undefined) return undefined;
  const inputs: unknown = JSON.parse(row.inputs);
  return {
    jobId: row.job_id,
    kind: row.kind,
    state: row.state,
    inputs:
      Array.isArray(inputs) && inputs.every((k) => typeof k === "string")
        ? inputs
        : [],
    outputKey: row.output_key,
    startedAt: row.started_at,
    deadline: row.deadline,
    reach:
      row.reach_key === null || row.reach_seq === null
        ? null
        : { key: row.reach_key, seq: row.reach_seq },
    result: row.result,
    lastError: row.last_error,
    rootsSent: rootsSentOf(row.roots_hash),
  };
}

/** pack_jobs.roots_hash read back: what a job's roots were sent as (RootsRead), or null. */
function rootsSentOf(text: string | null): RootsRead | null {
  if (text === null) return null;
  const v: unknown = JSON.parse(text);
  if (typeof v !== "object" || v === null) return null;
  const key: unknown = Reflect.get(v, "key");
  const count: unknown = Reflect.get(v, "count");
  const digest: unknown = Reflect.get(v, "digest");
  return typeof key === "string" &&
    (count === null || typeof count === "number") &&
    typeof digest === "string"
    ? { key, count, digest }
    : null;
}

/** Record what job `jobId`'s roots were sent as, before its start: its report must say the same. */
function setRootsSent(sql: SqlStorage, jobId: string, sent: RootsRead): void {
  sql.exec(
    "UPDATE pack_jobs SET roots_hash = ? WHERE job_id = ?",
    JSON.stringify(sent),
    jobId,
  );
}

/**
 * Whether a job is under way: running, or reported and not yet swapped. A job reported is still
 * the repository's one job until its packs/swap: a second started in between would plan against
 * the list before the swap (rev-engine's E1).
 */
function selectJobRunning(sql: SqlStorage, except?: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM pack_jobs WHERE state IN ('running', 'reported') AND job_id IS NOT ? LIMIT 1",
        except ?? null,
      )
      .toArray().length > 0
  );
}

/** Record a running job's report: whether it was running (a repeat, or a late report, changes nothing). */
function reportJob(sql: SqlStorage, jobId: string, result: string): boolean {
  return (
    sql
      .exec(
        "UPDATE pack_jobs SET state = 'reported', result = ? WHERE job_id = ? AND state = 'running' RETURNING job_id",
        result,
        jobId,
      )
      .toArray().length > 0
  );
}

/** End a job: swapped in, or refused with why. */
function endJob(
  sql: SqlStorage,
  jobId: string,
  state: "swapped" | "refused",
  error: string | null,
): void {
  sql.exec(
    "UPDATE pack_jobs SET state = ?, last_error = ? WHERE job_id = ?",
    state,
    error,
    jobId,
  );
}

/**
 * Set the wake mark `name` (pack_work's due_at) to `at`: true when it went from unset to set, which
 * is when its message is enqueued (backend-actor's marks).
 */
function markWork(sql: SqlStorage, name: string, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO pack_work (name, due_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET due_at = excluded.due_at WHERE pack_work.due_at IS NULL RETURNING name",
        name,
        at,
      )
      .toArray().length > 0
  );
}

/** Clear the wake mark `name`: its message's first transaction. */
function clearWork(sql: SqlStorage, name: string): void {
  sql.exec("UPDATE pack_work SET due_at = NULL WHERE name = ?", name);
}

/**
 * The first `limit` listed packs, oldest first, with what the last scan found in each (null where
 * it hasn't scanned one), and the totals over all of them.
 */
function selectReclaimPacks(
  sql: SqlStorage,
  limit: number,
): {
  packs: ReclaimPack[];
  total: number;
  bytes: number;
  live: number | null;
} {
  const packs = sql
    .exec<{
      key: string;
      bytes: number;
      duplicates: number;
      live: number | null;
      unreachable: number | null;
      hidden: number;
      marked: number;
    }>(
      "SELECT p.key, p.bytes, p.duplicates, l.live, l.unreachable, p.hidden, p.stray IS NOT NULL AS marked FROM packs p LEFT JOIN pack_live l ON l.key = p.key ORDER BY p.seq LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, hidden: r.hidden !== 0, marked: r.marked !== 0 }));
  const [t] = sql
    .exec<{
      n: number;
      bytes: number | null;
      live: number | null;
      scanned: number;
    }>(
      "SELECT count(*) AS n, SUM(p.bytes) AS bytes, SUM(l.live) AS live, count(l.key) AS scanned FROM packs p LEFT JOIN pack_live l ON l.key = p.key",
    )
    .toArray();
  return {
    packs,
    total: t?.n ?? 0,
    bytes: t?.bytes ?? 0,
    live: t !== undefined && t.scanned > 0 ? (t.live ?? 0) : null,
  };
}

/** The newest reclaim step (a scan or a rewrite): its state and why it was refused, if it was. */
function selectLastReclaimJob(
  sql: SqlStorage,
): { state: PackJobState; lastError: string | null } | undefined {
  const [row] = sql
    .exec<{ state: PackJobState; last_error: string | null }>(
      "SELECT state, last_error FROM pack_jobs WHERE kind IN ('scan', 'rewrite') ORDER BY started_at DESC LIMIT 1",
    )
    .toArray();
  return row === undefined
    ? undefined
    : { state: row.state, lastError: row.last_error };
}

/** The kind of the newest pack job that ended (swapped or refused), if any did. */
function selectLastEndedKind(sql: SqlStorage): Job["kind"] | undefined {
  const [row] = sql
    .exec<{ kind: Job["kind"] }>(
      "SELECT kind FROM pack_jobs WHERE state IN ('swapped', 'refused') ORDER BY started_at DESC LIMIT 1",
    )
    .toArray();
  return row?.kind;
}

/** The pack job running now, if one is (at most one runs). */
function selectRunningKind(sql: SqlStorage): Job["kind"] | undefined {
  const [row] = sql
    .exec<{
      kind: Job["kind"];
    }>("SELECT kind FROM pack_jobs WHERE state = 'running' LIMIT 1")
    .toArray();
  return row?.kind;
}

/** The last scan's rows for the packs still listed, oldest first (reclaimPick's input). */
function selectLive(sql: SqlStorage): PackLive[] {
  return sql
    .exec<Omit<PackLive, "apart"> & { apart: number }>(
      "SELECT l.key, l.bytes, l.live, l.hidden, l.unreachable, l.duplicates, p.hidden AS apart FROM pack_live l JOIN packs p ON p.key = l.key ORDER BY p.seq",
    )
    .toArray()
    .map((r) => ({ ...r, apart: Number(r.apart) !== 0 }));
}

/**
 * A scan's result replaces the last one. Each listed pack's `duplicates` becomes the exact count:
 * no pack older than one scanned can appear later (merges and pushes append), so a zero stays true.
 */
function replaceLive(
  sql: SqlStorage,
  scanned: readonly (Omit<PackLive, "apart" | "hidden"> & {
    readonly hidden?: number;
  })[],
  now: number,
  clear = true,
): void {
  sql.exec("DELETE FROM pack_live");
  for (const p of scanned) {
    sql.exec(
      "INSERT INTO pack_live (key, bytes, live, hidden, unreachable, duplicates, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      p.key,
      p.bytes,
      p.live,
      p.hidden ?? 0,
      p.unreachable,
      p.duplicates,
      now,
    );
    // The mark clears when the pack holds only what it may: nothing unreachable, and nothing only
    // kept roots reach (a pack that isn't hidden) or nothing a clone may (a hidden pack). Only when
    // no mark was set after the scan's roots were copied (`clear`): a scan from older roots can't
    // vouch for a pack a deletion or a move since marked.
    sql.exec(
      "UPDATE packs SET duplicates = ?, stray = CASE WHEN ? AND ? = 0 AND (CASE WHEN hidden = 1 THEN ? - ? ELSE ? END) = 0 THEN NULL ELSE stray END WHERE key = ?",
      p.duplicates,
      clear ? 1 : 0,
      p.unreachable,
      p.live,
      p.hidden ?? 0,
      p.hidden ?? 0,
      p.key,
    );
    // And it's set, after the clear, on a hidden pack a visible root reaches into, whatever listed
    // it unmarked: while it's marked, a fetch's grant lists the hidden packs (readable-ops.ts
    // packsFor), and reclaim's rewrite takes it apart (plan.ts reclaimPick).
    if (p.live - (p.hidden ?? 0) > 0)
      sql.exec(
        `UPDATE packs SET stray = CASE WHEN stray IS NULL THEN ?1 ELSE stray || ',' || ?1 END WHERE key = ?2 AND hidden = 1 AND instr(',' || COALESCE(stray, '') || ',', ',' || ?1 || ',') = 0`,
        UNKNOWN_TIP,
        p.key,
      );
  }
}

/** Whether a frozen pack (over `frozen` bytes) that may overlap older ones was never scanned. */
function selectUnsettled(sql: SqlStorage, frozen: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM packs p WHERE p.bytes > ? AND p.duplicates > 0 AND NOT EXISTS (SELECT 1 FROM pack_live l WHERE l.key = p.key) LIMIT 1",
        frozen,
      )
      .toArray().length > 0
  );
}

/** An object id, in SQL: 40 lowercase hex digits (a branch name in a root column isn't one). */
const IS_OID = "length(oid) = 40 AND oid NOT GLOB '*[^0-9a-f]*'";

/**
 * pack_job_roots is kept between jobs and brought up to date before each (ReclaimOps.copyRoots):
 * a page of it, `limit` rows after `after` by oid, loses the rows no query of `queries` has now, and
 * the visible flag of those no query of `visible` has, each row asked of each query by its root
 * column's index. Writes only what changed: a root that stayed costs its reads.
 * → the page's last oid, where the next starts, or undefined past the last.
 */
function pruneRootsPage(
  sql: SqlStorage,
  queries: readonly string[],
  visible: readonly string[],
  after: string,
  limit: number,
): string | undefined {
  const [row] = sql
    .exec<{ oid: string | null }>(
      "SELECT MAX(oid) AS oid FROM (SELECT oid FROM pack_job_roots WHERE oid > ? ORDER BY oid LIMIT ?)",
      after,
      limit,
    )
    .toArray();
  const last = row?.oid ?? undefined;
  if (last === undefined) return undefined;
  // A probe of each query per row, stopping at the first that has it: a root column is indexed
  // (refs, kept tips and pulls on each), so a root that stayed costs a probe or a few.
  const outside = (qs: readonly string[]): string =>
    qs
      .map(
        (q) =>
          ` AND NOT EXISTS (SELECT 1 FROM (${q}) r WHERE r.oid = pack_job_roots.oid)`,
      )
      .join("");
  sql.exec(
    `DELETE FROM pack_job_roots WHERE oid > ?1 AND oid <= ?2${outside(queries)}`,
    after,
    last,
  );
  sql.exec(
    `UPDATE pack_job_roots SET visible = 0 WHERE oid > ?1 AND oid <= ?2 AND visible = 1${outside(visible)}`,
    after,
    last,
  );
  return last;
}

/**
 * One page of a job's roots into pack_job_roots: at most `limit` rows of `query` (a SELECT of `oid`
 * and its rowid `k`, from the aspect that owns it) after `after`, inside SQL, so no list of them is
 * held here. A root already there is left as it is, unless it's `visible` now and wasn't: only new
 * roots are written. → the last row's `k`, where the next page starts, or undefined past the last.
 */
function copyRootsPage(
  sql: SqlStorage,
  query: string,
  after: number,
  limit: number,
  visible = false,
): number | undefined {
  const [row] = sql
    .exec<{ k: number | null }>(
      `SELECT MAX(k) AS k FROM (SELECT k FROM (${query}) WHERE k > ? ORDER BY k LIMIT ?)`,
      after,
      limit,
    )
    .toArray();
  const last = row?.k ?? undefined;
  if (last === undefined) return undefined;
  sql.exec(
    visible
      ? `INSERT INTO pack_job_roots (oid, visible) SELECT oid, 1 FROM (${query}) WHERE k > ? AND k <= ? AND ${IS_OID} ON CONFLICT (oid) DO UPDATE SET visible = 1 WHERE visible = 0`
      : `INSERT OR IGNORE INTO pack_job_roots (oid, visible) SELECT oid, 0 FROM (${query}) WHERE k > ? AND k <= ? AND ${IS_OID}`,
    after,
    last,
  );
  return last;
}

/** The rows of pack_roots a job's delta lists (pack_roots_delta's condition). */
const DELTA = "(base IS NULL OR live = 0 OR base != visible)";

/** The roots object in force, as pack_roots_base has it; undefined before the log was seeded. */
interface RootsBase {
  /** Null: seeded, no object stored yet. */
  readonly key: string | null;
  readonly count: number;
  readonly visible: number;
  /** The root and visible queries pack_roots was seeded with. */
  readonly queries: string;
}

function selectRootsBase(sql: SqlStorage): RootsBase | undefined {
  const [row] = sql
    .exec<{
      key: string | null;
      count: number;
      visible: number;
      queries: string;
    }>("SELECT key, count, visible, queries FROM pack_roots_base WHERE id = 1")
    .toArray();
  return row;
}

function setRootsBase(sql: SqlStorage, base: RootsBase): void {
  sql.exec(
    "INSERT INTO pack_roots_base (id, key, count, visible, queries) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET key = excluded.key, count = excluded.count, visible = excluded.visible, queries = excluded.queries",
    base.key,
    base.count,
    base.visible,
    base.queries,
  );
}

/**
 * Store the roots object anew at the next sync, as before the first: the one in force may be what
 * failed a job. One that's gone (a database put back to a time before it was replaced) would
 * otherwise fail every job until enough roots had changed for a new one.
 */
function distrustRootsBase(sql: SqlStorage, now: number): void {
  const base = selectRootsBase(sql);
  if (base === undefined || base.key === null) return;
  insertGarbage(sql, base.key, "a roots object a failed job read", now);
  setRootsBase(sql, { ...base, key: null });
}

/**
 * Seed pack_roots again at the next sync: what it holds can't be trusted, or was seeded with other
 * queries. Until then nothing starts from it, and a rewrite already running isn't swapped in
 * (selectRootsChanged). Its rows stay, for the seed to put right.
 */
function dropRootsBase(sql: SqlStorage, now: number): void {
  const base = selectRootsBase(sql);
  if (base === undefined) return;
  if (base.key !== null)
    insertGarbage(sql, base.key, "a roots object of a list seeded again", now);
  sql.exec("DELETE FROM pack_roots_base");
  clearWork(sql, ROOTS_SETTLE);
}

/**
 * One page of `query`'s roots (a SELECT of `oid` and its rowid `k`) after `after`, by `k`: what
 * pack_roots is seeded from, for the roots the log never saw.
 */
function selectRootsAfter(
  sql: SqlStorage,
  query: string,
  after: number,
  limit: number,
): { k: number; oid: string }[] {
  return sql
    .exec<{
      k: number;
      oid: string;
    }>(
      `SELECT k, oid FROM (${query}) WHERE k > ? ORDER BY k LIMIT ?`,
      after,
      limit,
    )
    .toArray();
}

/** Whether pack_roots has any row: a seed that starts with some has to put those right too. */
const anyRoots = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM pack_roots LIMIT 1").toArray().length > 0;

/** A page of the live roots after `after`, by oid, with whether each is visible. */
function selectLiveRootsAfter(
  sql: SqlStorage,
  after: string,
  limit: number,
): { oid: string; visible: number }[] {
  return sql
    .exec<{ oid: string; visible: number }>(
      "SELECT oid, visible FROM pack_roots WHERE oid > ? AND live = 1 ORDER BY oid LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/**
 * One page of pack_roots held against the root queries (ReclaimOps.wrongRoots): the next `limit`
 * live roots after `after`, by oid, and every root `queries` and `visible` find in the same stretch,
 * each read by its column's index. → the ids the two disagree on (a root missing, one that isn't a
 * root, one on the wrong side) that the log doesn't explain, and where the next page starts,
 * undefined past the last.
 */
function compareRootsPage(
  sql: SqlStorage,
  queries: readonly string[],
  visible: readonly string[],
  after: string,
  limit: number,
): { readonly wrong: string[]; readonly next: string | undefined } {
  const listed = new Map(
    selectLiveRootsAfter(sql, after, limit).map((r) => [
      r.oid,
      r.visible === 1,
    ]),
  );
  const next = listed.size < limit ? undefined : [...listed.keys()].at(-1);
  // More than the list has in the stretch is wrong already: one past it is enough to say so.
  const found = (qs: readonly string[]): Set<string> =>
    new Set(
      qs.flatMap((q) =>
        sql
          .exec<{ oid: string }>(
            `SELECT DISTINCT oid FROM (${q}) WHERE oid > ?1 AND oid <= ?2 AND ${IS_OID} LIMIT ?3`,
            after,
            next ?? "g",
            limit + 1,
          )
          .toArray()
          .map((r) => r.oid),
      ),
    );
  const roots = found(queries);
  const shown = found(visible);
  const wrong = [
    ...[...roots].filter((o) => listed.get(o) !== shown.has(o)),
    ...[...listed.keys()].filter((o) => !roots.has(o)),
  ];
  if (wrong.length === 0) return { wrong, next };
  const logged = new Set(
    sql
      .exec<{ oid: string }>(
        "SELECT DISTINCT oid FROM pack_roots_changed WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify(wrong),
      )
      .toArray()
      .map((r) => r.oid),
  );
  return { wrong: wrong.filter((o) => !logged.has(o)), next };
}

/** How long the log is, by its two ends. */
function lengthOfLog(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ n: number | null }>(
      "SELECT (SELECT MAX(seq) FROM pack_roots_changed) - (SELECT MIN(seq) FROM pack_roots_changed) + 1 AS n",
    )
    .toArray();
  return row?.n ?? 0;
}

/** Drop the log's oldest `limit` changes: before the first seed, which reads every root itself. */
function trimLog(sql: SqlStorage, limit: number): void {
  sql.exec(
    "DELETE FROM pack_roots_changed WHERE seq IN (SELECT seq FROM pack_roots_changed ORDER BY seq LIMIT ?)",
    limit,
  );
}

/** The oldest `limit` changes logged: what the next fold takes. */
function selectChanged(
  sql: SqlStorage,
  limit: number,
): { seq: number; oid: string }[] {
  return sql
    .exec<{
      seq: number;
      oid: string;
    }>("SELECT seq, oid FROM pack_roots_changed ORDER BY seq LIMIT ?", limit)
    .toArray();
}

/**
 * Fold changes up to `upTo` into pack_roots: of the ids they name, `roots` are roots now (`shown`
 * of them visible), and the rest aren't. Only rows whose state changes are written. A root gone is
 * deleted, unless the base lists it: then it's kept, not live, for the delta's `removed`.
 */
function foldChanged(
  sql: SqlStorage,
  roots: readonly string[],
  shown: ReadonlySet<string>,
  gone: readonly string[],
  upTo: number,
): void {
  if (roots.length > 0)
    sql.exec(
      "INSERT INTO pack_roots (oid, visible, live, base) SELECT j.value, j.value IN (SELECT value FROM json_each(?2)), 1, NULL FROM json_each(?1) j WHERE true ON CONFLICT (oid) DO UPDATE SET live = 1, visible = excluded.visible WHERE live = 0 OR visible != excluded.visible",
      JSON.stringify(roots),
      JSON.stringify(roots.filter((o) => shown.has(o))),
    );
  if (gone.length > 0) {
    const ids = JSON.stringify(gone);
    sql.exec(
      "DELETE FROM pack_roots WHERE oid IN (SELECT value FROM json_each(?)) AND base IS NULL",
      ids,
    );
    sql.exec(
      "UPDATE pack_roots SET live = 0 WHERE oid IN (SELECT value FROM json_each(?)) AND live = 1",
      ids,
    );
  }
  sql.exec("DELETE FROM pack_roots_changed WHERE seq <= ?", upTo);
}

/** How many rows a delta from the base would list now: read by its index, so as many as it lists. */
function countRootsDelta(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pack_roots WHERE ${DELTA}`)
    .toArray();
  return row?.n ?? 0;
}

/**
 * What a job is sent beside the base object: its key, the roots it lists in all and of those the
 * visible (as the job's split counts them), and the change: roots to add on each side, and roots
 * the base lists that are to go (gone, or moved to the other side). Undefined: no base stored.
 */
interface JobRoots {
  readonly key: string;
  readonly count: number;
  readonly visible: number;
  readonly delta: {
    readonly base: number;
    readonly visible: string[];
    readonly kept: string[];
    readonly removed: string[];
  };
}

function selectJobRoots(sql: SqlStorage): JobRoots | undefined {
  const base = selectRootsBase(sql);
  if (base?.key === undefined || base.key === null) return undefined;
  const rows = sql
    .exec<{
      oid: string;
      visible: number;
      live: number;
      base: number | null;
    }>(`SELECT oid, visible, live, base FROM pack_roots WHERE ${DELTA}`)
    .toArray();
  const removed = rows.filter((r) => r.base !== null);
  const added = rows.filter((r) => r.live === 1);
  const visible = added.filter((r) => r.visible === 1).map((r) => r.oid);
  const kept = added.filter((r) => r.visible === 0).map((r) => r.oid);
  return {
    key: base.key,
    count: base.count - removed.length + added.length,
    visible:
      base.visible -
      removed.filter((r) => r.base === 1).length +
      visible.length,
    delta: {
      base: base.visible,
      visible,
      kept,
      removed: removed.map((r) => r.oid),
    },
  };
}

/** How many roots are live now, and how many of them visible: a rebase's count, one read of each. */
function countLiveRoots(sql: SqlStorage): { count: number; visible: number } {
  const [row] = sql
    .exec<{
      n: number;
      v: number | null;
    }>("SELECT COUNT(*) AS n, SUM(visible) AS v FROM pack_roots WHERE live = 1")
    .toArray();
  return { count: row?.n ?? 0, visible: row?.v ?? 0 };
}

/** A page of the live roots after `after`, the visible first, each part by oid: a new base's lines. */
function selectLiveRootsPage(
  sql: SqlStorage,
  after: { readonly oid: string; readonly visible: boolean },
  limit: number,
): { oid: string; visible: boolean }[] {
  const part = (
    visible: boolean,
    from: string,
    n: number,
  ): { oid: string; visible: boolean }[] =>
    sql
      .exec<{ oid: string }>(
        "SELECT oid FROM pack_roots WHERE live = 1 AND visible = ? AND oid > ? ORDER BY oid LIMIT ?",
        visible ? 1 : 0,
        from,
        n,
      )
      .toArray()
      .map((r) => ({ oid: r.oid, visible }));
  const page = part(after.visible, after.oid, limit);
  return after.visible && page.length < limit
    ? [...page, ...part(false, "", limit - page.length)]
    : page;
}

/** pack_work's mark while pack_roots is brought to the base just stored (settleRootsPage). */
const ROOTS_SETTLE = "roots-settle";

/**
 * A new base object, `base`, is in force: it lists every live root as pack_roots has it. Its rows
 * are settled a page at a time after this (settleRootsPage), and nothing folds or starts a job
 * until they are, so pack_roots doesn't move under it.
 */
function settleRootsBase(sql: SqlStorage, base: RootsBase, now: number): void {
  setRootsBase(sql, base);
  setWork(sql, ROOTS_SETTLE, now);
}

/** Whether pack_roots is being settled to a new base (settleRootsBase). */
const settlingRoots = (sql: SqlStorage): boolean =>
  selectWork(sql, ROOTS_SETTLE) !== undefined;

/**
 * Settle a page of pack_roots to the base in force: of up to `limit` rows where it and the base
 * differ, the gone go, and the rest record the side the base lists them on. The first base writes
 * every root once, so it goes by pages. A short page was the last, and clears the mark. → its rows.
 */
function settleRootsPage(sql: SqlStorage, limit: number): number {
  const ids = sql
    .exec<{ oid: string }>(
      `SELECT oid FROM pack_roots WHERE ${DELTA} ORDER BY oid LIMIT ?`,
      limit,
    )
    .toArray()
    .map((r) => r.oid);
  const json = JSON.stringify(ids);
  sql.exec(
    "DELETE FROM pack_roots WHERE oid IN (SELECT value FROM json_each(?)) AND live = 0",
    json,
  );
  sql.exec(
    "UPDATE pack_roots SET base = visible WHERE oid IN (SELECT value FROM json_each(?))",
    json,
  );
  if (ids.length < limit) clearWork(sql, ROOTS_SETTLE);
  return ids.length;
}

/**
 * Whether a root moved since the last sync: an id logged since that is a root of `queries` now and
 * isn't live in pack_roots (what the running job was given). Reads the log, a probe per query each.
 * With no base, the job was started before the log was there (a deploy between its start and its
 * swap), and what moved before that was never logged: it counts as moved. So does a list seeded with
 * other queries than `text` has now: a deploy may have made roots of rows no trigger logged.
 */
function selectRootsChanged(
  sql: SqlStorage,
  queries: readonly string[],
  text: string,
): boolean {
  if (selectRootsBase(sql)?.queries !== text) return true;
  return (
    sql
      .exec(
        `SELECT 1 FROM pack_roots_changed c WHERE NOT EXISTS (SELECT 1 FROM pack_roots p WHERE p.oid = c.oid AND p.live = 1) AND (${queries
          .map((q) => `EXISTS (SELECT 1 FROM (${q}) r WHERE r.oid = c.oid)`)
          .join(" OR ")}) LIMIT 1`,
      )
      .toArray().length > 0
  );
}

/** How many roots the job has, without repeats, and how many of them a clone may reach: one read. */
function countJobRoots(sql: SqlStorage): {
  readonly count: number;
  readonly visible: number;
} {
  const [row] = sql
    .exec<{
      n: number;
      v: number | null;
    }>("SELECT COUNT(*) AS n, SUM(visible) AS v FROM pack_job_roots")
    .toArray();
  return { count: row?.n ?? 0, visible: row?.v ?? 0 };
}

/**
 * Whether a root now isn't among those the running job was given (a push, a new pull head since):
 * one probe of pack_job_roots' key per root, in SQL, stopping at the first.
 */
function selectRootMoved(sql: SqlStorage, queries: readonly string[]): boolean {
  return queries.some(
    (q) =>
      sql
        .exec(
          `SELECT 1 FROM (${q}) r WHERE ${IS_OID} AND NOT EXISTS (SELECT 1 FROM pack_job_roots j WHERE j.oid = r.oid) LIMIT 1`,
        )
        .toArray().length > 0,
  );
}

/** Whether one of `queries`' roots is `oid`. */
function isRoot(
  sql: SqlStorage,
  queries: readonly string[],
  oid: string,
): boolean {
  return queries.some(
    (q) =>
      sql.exec(`SELECT 1 FROM (${q}) r WHERE r.oid = ? LIMIT 1`, oid).toArray()
        .length > 0,
  );
}

/** selectRootsAmong's statement: the ids, a JSON array, as its one parameter. */
const rootsAmongSql = (queries: readonly string[]): string =>
  `SELECT DISTINCT j.value AS oid FROM json_each(?) j WHERE ${queries
    .map((q) => `EXISTS (SELECT 1 FROM (${q}) r WHERE r.oid = j.value)`)
    .join(" OR ")}`;

/**
 * Which of `oids` a root query's rows are at: one statement for all of them, each query asked per id.
 * SQLite folds each query into its probe, so a root table indexed on the column it selects (refs,
 * kept tips and pulls are, on every root column) answers by index: the cost is the ids asked,
 * never the repository's every ref. A query over an unindexed column is read once per id.
 */
function selectRootsAmong(
  sql: SqlStorage,
  queries: readonly string[],
  oids: readonly string[],
): Set<string> {
  if (oids.length === 0 || queries.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ oid: string }>(rootsAmongSql(queries), JSON.stringify(oids))
      .toArray()
      .map((r) => r.oid),
  );
}

/**
 * A page of the job's roots after `after` (its last root, and whether that was visible), the
 * visible first, each part in order: what its roots object is written from.
 */
function selectRootsPage(
  sql: SqlStorage,
  after: { readonly oid: string; readonly visible: boolean },
  limit: number,
): { oid: string; visible: boolean }[] {
  // Each part read by its index (pack_job_roots_visible) from where the last page ended.
  const part = (
    visible: boolean,
    from: string,
    n: number,
  ): { oid: string; visible: boolean }[] =>
    sql
      .exec<{ oid: string }>(
        "SELECT oid FROM pack_job_roots WHERE visible = ? AND oid > ? ORDER BY oid LIMIT ?",
        visible ? 1 : 0,
        from,
        n,
      )
      .toArray()
      .map((r) => ({ oid: r.oid, visible }));
  const page = part(after.visible, after.oid, limit);
  return after.visible && page.length < limit
    ? [...page, ...part(false, "", limit - page.length)]
    : page;
}

/**
 * A rewrite's output takes its pack's place in the list (same seq), holding nothing an older one
 * does. Its cut stays true when only unreachable objects left: what's kept links only to what's
 * kept or to the bottom's history; duplicates left to older packs (`deduplicated`) can break that,
 * so then it has none. `merged` gains the old pack: the copy holds only its objects, so a push
 * checked against the old pack doesn't count as overlapping it (insertPack). A hidden pack's output
 * is visible, so the visible packs after it are marked as having duplicates.
 */
function replaceInPlace(
  sql: SqlStorage,
  old: string,
  out: {
    readonly key: string;
    readonly objects: number;
    readonly bytes: number;
    readonly deduplicated: number;
  },
  /** Whether some of it went into a hidden pack: a head among it may have, so the cut goes. */
  split = false,
): void {
  // A hidden pack comes out visible, in its place. Every visible pack listed after it counted its
  // duplicates without it (insertPack and the scan's held_older skip hidden packs), so a 0 there
  // no longer says it shares nothing with an older pack: a stream beside this one could send an
  // object twice, and a merge of this one would drop what the newer holds yet keep a cut (plan.ts
  // mergedCut). Each is marked as having some until the next scan counts it exactly.
  sql.exec(
    "UPDATE packs SET duplicates = 1 WHERE duplicates = 0 AND hidden = 0 AND seq > (SELECT seq FROM packs WHERE key = ? AND hidden = 1)",
    old,
  );
  sql.exec(
    `UPDATE packs SET key = ?, objects = ?, bytes = ?, duplicates = 0, stray = NULL, hidden = 0, merged = CASE WHEN merged IS NULL THEN ? ELSE merged || ',' || ? END${out.deduplicated > 0 || split ? ", bottom = NULL, heads = NULL" : ""} WHERE key = ?`,
    out.key,
    out.objects,
    out.bytes,
    old,
    old,
    old,
  );
  sql.exec("DELETE FROM pack_live WHERE key = ?", old);
}

/**
 * Packs being put back (the update's guard, reclaim-ops putBack): asked of the engine by packs/revive
 * until it says it lifted their tombstones, then listed.
 */
function selectReviving(sql: SqlStorage): string[] {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'reviving'",
    )
    .toArray();
  if (row?.cursor === null || row?.cursor === undefined) return [];
  const keys: unknown = JSON.parse(row.cursor);
  return Array.isArray(keys) && keys.every((k) => typeof k === "string")
    ? keys
    : [];
}

/** A pack being put back, until the engine has lifted its tombstone. */
function addReviving(sql: SqlStorage, key: string): void {
  const keys = selectReviving(sql);
  if (keys.includes(key)) return;
  sql.exec(
    "INSERT INTO pack_work (name, due_at, cursor) VALUES ('reviving', NULL, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor",
    JSON.stringify([...keys, key]),
  );
}

/** Packs no longer being put back: listed, or refused. */
function dropRevived(sql: SqlStorage, done: readonly string[]): void {
  const gone = new Set(done);
  const left = selectReviving(sql).filter((k) => !gone.has(k));
  if (left.length === 0)
    sql.exec("DELETE FROM pack_work WHERE name = 'reviving'");
  else
    sql.exec(
      "UPDATE pack_work SET cursor = ? WHERE name = 'reviving'",
      JSON.stringify(left),
    );
}

/** A pack a rewrite replaced: every grant names it in `forget` until the engine echoes it. */
function addForget(sql: SqlStorage, key: string): void {
  const keys = selectForget(sql);
  if (keys.includes(key)) return;
  sql.exec(
    "INSERT INTO pack_work (name, due_at, cursor) VALUES ('forget', NULL, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor",
    JSON.stringify([...keys, key]),
  );
}

/**
 * A rewrite to collect again (pack_work 'reclaim-collect'): its pack, its output's key, and the
 * extras it stored so far. Set when a root moved during it; the next packs/reclaim starts the same
 * job again, and the engine walks only what moved.
 */
interface CollectVal {
  readonly pick: string;
  readonly key: string;
  readonly extras: readonly string[];
  /**
   * The packs listed before `pick` when the output was first planned: the rewrite left out what
   * they held. The output is good only while every one is still listed (stillOlder); undefined on a
   * row written before this was kept, which is never good.
   */
  readonly older?: readonly string[] | undefined;
  /** The key the job keeps apart what only kept roots reach under (engine.ts Job `kept`). */
  readonly kept?: string | undefined;
}

function selectCollect(sql: SqlStorage): CollectVal | undefined {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'reclaim-collect'",
    )
    .toArray();
  if (row === undefined || row.cursor === null) return undefined;
  const v: unknown = JSON.parse(row.cursor);
  if (typeof v !== "object" || v === null) return undefined;
  const pick: unknown = "pick" in v ? v.pick : undefined;
  const key: unknown = "key" in v ? v.key : undefined;
  const extras: unknown = "extras" in v ? v.extras : undefined;
  const older: unknown = "older" in v ? v.older : undefined;
  const kept: unknown = "kept" in v ? v.kept : undefined;
  return typeof pick === "string" &&
    typeof key === "string" &&
    Array.isArray(extras) &&
    extras.every((x) => typeof x === "string")
    ? {
        pick,
        key,
        extras,
        older:
          Array.isArray(older) && older.every((x) => typeof x === "string")
            ? older
            : undefined,
        ...(typeof kept === "string" ? { kept } : {}),
      }
    : undefined;
}

function setCollect(sql: SqlStorage, collect: CollectVal | undefined): void {
  if (collect === undefined)
    sql.exec("DELETE FROM pack_work WHERE name = 'reclaim-collect'");
  else
    sql.exec(
      "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('reclaim-collect', NULL, ?)",
      JSON.stringify(collect),
    );
}

/** When the last scan ended (pack_work 'reclaim-at'), or 0. */
function selectScannedAt(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = 'reclaim-at'",
    )
    .toArray();
  const n = Number(row?.cursor ?? 0);
  return Number.isSafeInteger(n) ? n : 0;
}

function setScannedAt(sql: SqlStorage, at: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO pack_work (name, due_at, cursor) VALUES ('reclaim-at', NULL, ?)",
    String(at),
  );
}

/** Set the wake mark `name` to `at`, whatever it was. */
function setWork(sql: SqlStorage, name: string, at: number): void {
  sql.exec(
    "INSERT INTO pack_work (name, due_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET due_at = excluded.due_at",
    name,
    at,
  );
}

/** The cursor the wake mark `name` keeps (a listing's place), or null when it keeps none. */
function selectWorkCursor(sql: SqlStorage, name: string): string | null {
  const [row] = sql
    .exec<{ cursor: string | null }>(
      "SELECT cursor FROM pack_work WHERE name = ?",
      name,
    )
    .toArray();
  return row?.cursor ?? null;
}

/** Keep `cursor` beside the wake mark `name` (null forgets it), its due time as it is. */
function setWorkCursor(
  sql: SqlStorage,
  name: string,
  cursor: string | null,
): void {
  sql.exec(
    "INSERT INTO pack_work (name, due_at, cursor) VALUES (?, NULL, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor",
    name,
    cursor,
  );
}

/**
 * Of `keys`, those a row names: a listed pack, garbage, a receive's pack, the output of a job
 * not yet ended, or a cover being built or serving (a base lives as long as its ref, often past
 * the sweep's day). One query, whatever the number of keys.
 */
function selectNamed(sql: SqlStorage, keys: readonly string[]): Set<string> {
  if (keys.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ key: string }>(
        `SELECT value AS key FROM json_each(?) WHERE value IN (SELECT key FROM packs)
           OR value IN (SELECT key FROM pack_garbage)
           OR value IN (SELECT pack_key FROM receives)
           OR value IN (SELECT output_key FROM pack_jobs WHERE state IN ('running', 'reported') AND output_key IS NOT NULL)
           OR value IN (SELECT key FROM pack_covers WHERE state IN ('running', 'reported', 'ready'))`,
        JSON.stringify(keys),
      )
      .toArray()
      .map((r) => r.key),
  );
}

/** When the wake mark `name` is due, or undefined while it's unset. */
function selectWork(sql: SqlStorage, name: string): number | undefined {
  const [row] = sql
    .exec<{ due_at: number | null }>(
      "SELECT due_at FROM pack_work WHERE name = ?",
      name,
    )
    .toArray();
  return row?.due_at ?? undefined;
}

/** A removal's state as its row has it (migrations/packs/0009). */
type RemovalRowState =
  | "looking"
  | "shown"
  | "counting"
  | "ready"
  | "confirmed"
  | "stopped"
  | "clearing"
  | "removing"
  | "gone"
  | "refused"
  | "failed";

/** The states whose steps take the repository's pack job: at most one removal is in one. */
const REMOVAL_UNDER_WAY =
  "('looking', 'counting', 'confirmed', 'clearing', 'removing')";

/**
 * A commit being removed for good, while the rounds let go of what holds it: a root for reclaim, so it
 * stays stored until nothing else holds it (removal-ops.ts release).
 */
const REMOVAL_ROOTS: readonly string[] = [
  "SELECT id AS k, commit_oid AS oid FROM commit_removals WHERE state IN ('confirmed', 'clearing') AND commit_oid IS NOT NULL",
];

/** A removal of a commit for good, as its row has it. */
interface RemovalVal {
  readonly id: number;
  /** The commit asked about, kept as the record of what was removed. */
  readonly commit: string | null;
  readonly state: RemovalRowState;
  readonly askedBy: Repo.Actor;
  readonly askedAt: number;
  /** The step's job running now; null between steps. */
  readonly jobId: string | null;
  /** The look's job and the count's, whose answers stay on their rows. */
  readonly lookJobId: string | null;
  readonly countJobId: string | null;
  /** Who confirmed it and when; null until confirmed. */
  readonly confirmedBy: Repo.Actor | null;
  readonly confirmedAt: number | null;
  /** The rounds run since confirming, and how many holders they let go of. */
  readonly rounds: number;
  readonly letGo: number;
  /** The clearing steps run, apart from the rounds: each clears the hunks of up to 500 commits. */
  readonly clears: number;
  /** Comments whose hunks it cleared, and those whose commit couldn't be read to tell. */
  readonly commentsCleared: number;
  readonly commentsUnchecked: number;
  readonly error: string | null;
}

type RemovalRow = {
  readonly id: number;
  readonly commit_oid: string | null;
  readonly state: RemovalRowState;
  readonly asked_by_id: number;
  readonly asked_by_owner_id: number | null;
  readonly asked_at: number;
  readonly job_id: string | null;
  readonly look_job_id: string | null;
  readonly count_job_id: string | null;
  readonly confirmed_by_id: number | null;
  readonly confirmed_by_owner_id: number | null;
  readonly confirmed_at: number | null;
  readonly rounds: number;
  readonly clears: number;
  readonly let_go: number;
  readonly comments_cleared: number;
  readonly comments_unchecked: number;
  readonly error: string | null;
};

const REMOVAL_COLUMNS =
  "id, commit_oid, state, asked_by_id, asked_by_owner_id, asked_at, job_id, look_job_id, count_job_id, confirmed_by_id, confirmed_by_owner_id, confirmed_at, rounds, clears, let_go, comments_cleared, comments_unchecked, error";

const removalOf = (r: RemovalRow): RemovalVal => ({
  id: r.id,
  commit: r.commit_oid,
  state: r.state,
  askedBy: { accountId: r.asked_by_id, ownerId: r.asked_by_owner_id },
  askedAt: r.asked_at,
  jobId: r.job_id,
  lookJobId: r.look_job_id,
  countJobId: r.count_job_id,
  confirmedBy:
    r.confirmed_by_id === null
      ? null
      : { accountId: r.confirmed_by_id, ownerId: r.confirmed_by_owner_id },
  confirmedAt: r.confirmed_at,
  rounds: r.rounds,
  clears: r.clears,
  letGo: r.let_go,
  commentsCleared: r.comments_cleared,
  commentsUnchecked: r.comments_unchecked,
  error: r.error,
});

/** A removal, looking, of `commit`, asked by `by` at `at`. → its id. */
function insertRemoval(
  sql: SqlStorage,
  commit: string,
  by: Repo.Actor,
  at: number,
): number {
  const [row] = sql
    .exec<{ id: number }>(
      "INSERT INTO commit_removals (commit_oid, state, asked_by_id, asked_by_owner_id, asked_at) VALUES (?, 'looking', ?, ?, ?) RETURNING id",
      commit,
      by.accountId,
      by.ownerId,
      at,
    )
    .toArray();
  if (row === undefined) throw new Error("no removal inserted");
  return row.id;
}

function selectRemoval(sql: SqlStorage, id: number): RemovalVal | undefined {
  const [row] = sql
    .exec<RemovalRow>(
      `SELECT ${REMOVAL_COLUMNS} FROM commit_removals WHERE id = ?`,
      id,
    )
    .toArray();
  return row === undefined ? undefined : removalOf(row);
}

/** The removal under way, if one is (at most one: commit_removals_under_way). */
function selectRemovalUnderWay(sql: SqlStorage): RemovalVal | undefined {
  const [row] = sql
    .exec<RemovalRow>(
      `SELECT ${REMOVAL_COLUMNS} FROM commit_removals WHERE state IN ${REMOVAL_UNDER_WAY}`,
    )
    .toArray();
  return row === undefined ? undefined : removalOf(row);
}

/**
 * The step `step` of removal `id` runs as the job `jobId`. The look's and the count's answers stay
 * on their jobs' rows; a round's is read at its swap and counted.
 */
function setRemovalJob(
  sql: SqlStorage,
  id: number,
  step: "look" | "count" | "round" | "clear" | "end",
  jobId: string,
): void {
  const also =
    step === "look"
      ? ", look_job_id = ?1"
      : step === "count"
        ? ", count_job_id = ?1"
        : step === "round"
          ? ", rounds = rounds + 1"
          : step === "clear"
            ? ", clears = clears + 1"
            : "";
  sql.exec(
    `UPDATE commit_removals SET job_id = ?1${also} WHERE id = ?2`,
    jobId,
    id,
  );
}

/** Removal `id`, ready, confirmed by `by` at `at`. False if it isn't ready. */
function confirmRemoval(
  sql: SqlStorage,
  id: number,
  by: Repo.Actor,
  at: number,
): boolean {
  return (
    sql.exec(
      "UPDATE commit_removals SET state = 'confirmed', confirmed_by_id = ?, confirmed_by_owner_id = ?, confirmed_at = ? WHERE id = ? AND state = 'ready'",
      by.accountId,
      by.ownerId,
      at,
      id,
    ).rowsWritten > 0
  );
}

/** Removal `id` cleared the hunks of `cleared` more comments; `unchecked` couldn't be told. */
function addRemovalComments(
  sql: SqlStorage,
  id: number,
  cleared: number,
  unchecked: number,
): void {
  sql.exec(
    "UPDATE commit_removals SET comments_cleared = comments_cleared + ?, comments_unchecked = ? WHERE id = ?",
    cleared,
    unchecked,
    id,
  );
}

/** A round of removal `id` let go of `n` more holders. */
function addRemovalLetGo(sql: SqlStorage, id: number, n: number): void {
  sql.exec(
    "UPDATE commit_removals SET let_go = let_go + ? WHERE id = ?",
    n,
    id,
  );
}

/** Removal `id` moves to `state`, between steps (no job running for it). */
function setRemovalState(
  sql: SqlStorage,
  id: number,
  state: RemovalRowState,
  error: string | null,
): void {
  sql.exec(
    "UPDATE commit_removals SET state = ?, error = ?, job_id = NULL WHERE id = ?",
    state,
    error,
    id,
  );
}

export type {
  Reach,
  RootsBase,
  JobRoots,
  RemovalVal as Removal,
  RemovalRowState as RemovalState,
  CollectVal as Collect,
  PackJobDef as JobDef,
  PackJobState as JobState,
  PackJobVal as JobVal,
  PackCut as Cut,
  PackDef as Def,
  Overlap,
  PackVal as Val,
  ReceiveVal as Receive,
  StagedVal as Staged,
};
export {
  isRoot,
  rootsAmongSql,
  selectRootsAmong,
  COLLECT_GRACE_MS,
  RECLAIM_ASKED,
  REPACKED,
  selectRepacked,
  selectRewritten,
  addRewritten,
  selectCollectable,
  selectGarbageAt,
  selectGarbageOldest,
  deleteGarbage,
  isRecorded,
  setReceiveUpload,
  selectCount,
  setCount,
  bumpCacheEpoch,
  selectCacheEpoch,
  packsMigrations as migrations,
  selectPacks as select,
  UNCOUNTED,
  insertPack as insert,
  insertGarbage,
  insertReceive,
  receiveKey,
  receiveReserved,
  receiveSeal,
  takeReceive,
  setStagedBlob,
  selectStaged,
  selectStagedOpen,
  selectForget,
  dropForgotten,
  selectPurged,
  markOwnPurged,
  markPurged,
  selectBorrowed,
  selectOwnPurged,
  selectPurgeCursor,
  setPurgeCursor,
  deletePack,
  selectMaxSeq,
  selectReach,
  setReach,
  selectReadable,
  selectMergeJudged,
  selectMergeSides,
  insertJob,
  insertRemoval,
  selectRemoval,
  selectRemovalUnderWay,
  setRemovalJob,
  confirmRemoval,
  addRemovalLetGo,
  addRemovalComments,
  setRemovalState,
  selectJob,
  selectJobRunning,
  setRootsSent,
  reportJob,
  endJob,
  markWork,
  clearWork,
  selectLastEndedKind,
  selectLastReclaimJob,
  selectNamed,
  selectReclaimPacks,
  selectRunningKind,
  selectWork,
  selectWorkCursor,
  setWork,
  setWorkCursor,
  selectLive,
  replaceLive,
  selectUnsettled,
  pruneRootsPage,
  rootsLogMigrations,
  selectRootsBase,
  setRootsBase,
  distrustRootsBase,
  dropRootsBase,
  anyRoots,
  selectLiveRootsAfter,
  compareRootsPage,
  lengthOfLog,
  trimLog,
  selectRootsAfter,
  selectChanged,
  foldChanged,
  countRootsDelta,
  selectJobRoots,
  countLiveRoots,
  selectLiveRootsPage,
  settleRootsBase,
  settleRootsPage,
  settlingRoots,
  selectRootsChanged,
  copyRootsPage,
  countJobRoots,
  selectRootMoved,
  REMOVAL_ROOTS,
  selectRootsPage,
  nameStray,
  isMoveMark,
  markUnknown,
  MOVED_TIP,
  hasHidden,
  reachStray,
  replaceInPlace,
  addForget,
  addReviving,
  dropRevived,
  selectReviving,
  UNKNOWN_TIP,
  selectCollect,
  setCollect,
  selectScannedAt,
  setScannedAt,
};
