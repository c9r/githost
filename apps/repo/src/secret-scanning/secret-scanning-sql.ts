// The push_bypasses table (secret-scanning.ts). Every query is bounded: a refusal inserts at most leaked.rs
// MAX_TOKENS placeholders, a push reads at most MAX_ALLOWED taken bypasses, and pruning deletes at most 2 × PRUNE.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/secret-scanning/0001-bypasses.sql";
import type * as SecretScanning from "./secret-scanning.ts";
import { MAX_ALLOWED, PLACEHOLDER_MS } from "./secret-scanning.ts";

const secretScanningMigrations: readonly Migration[] = [
  {
    aspect: "secret-scanning",
    version: 1,
    name: "bypasses",
    sql: migration0001,
  },
];

/** The most rows each half of one prune deletes (untaken past a day, taken past expiry): 2 × PRUNE in all. */
const PRUNE = 16;

type BypassRow = {
  readonly placeholder: string;
  readonly hash: string;
  readonly pusher: number;
  readonly commitOid: string | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly createdAt: number;
  readonly reason: string | null;
  readonly bypassedAt: number | null;
  readonly expireAt: number | null;
};

const COLUMNS =
  "placeholder, hash, pusher, commit_oid AS commitOid, path, line, created_at AS createdAt, reason, " +
  "bypassed_at AS bypassedAt, expire_at AS expireAt";

function fromBypassRow(r: BypassRow): SecretScanning.Val {
  return {
    placeholder: r.placeholder,
    hash: r.hash,
    pusher: r.pusher,
    commit: r.commitOid,
    path: r.path,
    line: r.line,
    createdAt: r.createdAt,
    // Written only by takeBypass from a parsed reason.
    reason: r.reason as SecretScanning.Reason | null,
    bypassedAt: r.bypassedAt,
    expireAt: r.expireAt,
  };
}

/** A refusal's placeholders, one per token it found. */
function insertPlaceholders(
  sql: SqlStorage,
  rows: readonly {
    readonly placeholder: string;
    readonly hash: string;
    readonly pusher: number;
    readonly commit: string | null;
    readonly path: string | null;
    readonly line: number | null;
  }[],
  now: number,
): void {
  for (const r of rows)
    sql.exec(
      "INSERT INTO push_bypasses (placeholder, hash, pusher, commit_oid, path, line, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      r.placeholder,
      r.hash,
      r.pusher,
      r.commit,
      r.path,
      r.line,
      now,
    );
}

/** One placeholder, or undefined. */
function selectPlaceholder(
  sql: SqlStorage,
  placeholder: string,
): SecretScanning.Val | undefined {
  const row = sql
    .exec<BypassRow>(
      `SELECT ${COLUMNS} FROM push_bypasses WHERE placeholder = ?`,
      placeholder,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromBypassRow(row);
}

/** Take a placeholder's bypass: its reason, and until when. */
function takeBypass(
  sql: SqlStorage,
  placeholder: string,
  reason: SecretScanning.Reason,
  now: number,
  expireAt: number,
): void {
  sql.exec(
    "UPDATE push_bypasses SET reason = ?, bypassed_at = ?, expire_at = ? WHERE placeholder = ?",
    reason,
    now,
    expireAt,
    placeholder,
  );
}

/** The hashes of the tokens `pusher` holds a live bypass for here: at most MAX_ALLOWED, the newest first. */
function allowedFor(sql: SqlStorage, pusher: number, now: number): string[] {
  return sql
    .exec<{ hash: string }>(
      "SELECT DISTINCT hash FROM push_bypasses WHERE pusher = ? AND expire_at > ? ORDER BY expire_at DESC LIMIT ?",
      pusher,
      now,
      MAX_ALLOWED,
    )
    .toArray()
    .map((r) => r.hash);
}

/**
 * Delete what's done with: untaken placeholders past a day, taken ones past their expiry, at most PRUNE of
 * each. Two statements, each read through push_bypasses_expiry, so a prune reads what it deletes and no more.
 */
function prune(sql: SqlStorage, now: number): void {
  sql.exec(
    "DELETE FROM push_bypasses WHERE placeholder IN (SELECT placeholder FROM push_bypasses WHERE expire_at IS NULL AND created_at < ? LIMIT ?)",
    now - PLACEHOLDER_MS,
    PRUNE,
  );
  sql.exec(
    "DELETE FROM push_bypasses WHERE placeholder IN (SELECT placeholder FROM push_bypasses WHERE expire_at < ? LIMIT ?)",
    now,
    PRUNE,
  );
}

export type { BypassRow as Row };
export {
  secretScanningMigrations as migrations,
  insertPlaceholders,
  selectPlaceholder,
  takeBypass,
  allowedFor,
  prune,
};
