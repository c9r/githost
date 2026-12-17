// The mutes aspect's table. Only this module writes it; slots and push read `isMuted` and
// `mutedKeys` before they make, fire or send anything.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/mutes/0001-mutes.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const mutesMigrations: readonly Migration[] = [
  { aspect: "mutes", version: 1, name: "mutes", sql: migration0001 },
];

type MuteRow = {
  readonly kind: Inbox.MuteKind;
  readonly key: string;
  readonly target: string;
  readonly repoId: number | null;
  readonly label: string;
  readonly until: number | null;
  readonly createdAt: number;
};

const COLUMNS =
  "kind, key, target, repo_id AS repoId, label, until, created_at AS createdAt";

const muteOf = (r: MuteRow): Inbox.Mute => ({
  kind: r.kind,
  label: r.label,
  key: r.key,
  target: r.target,
  repoId: r.repoId,
  until: r.until,
  createdAt: r.createdAt,
});

/** Is this subject (its slot key), or its repository, muted at `now`? One indexed read each. */
function isMuted(
  sql: SqlStorage,
  key: string,
  repoId: number | null,
  now: number,
): boolean {
  return (
    sql
      .exec<{ kind: string }>(
        "SELECT kind FROM mutes WHERE (until IS NULL OR until > ?) AND " +
          "((kind = 'repo' AND target = ?) OR (kind IN ('thread', 'subject') AND target = ?)) LIMIT 1",
        now,
        repoId === null ? "" : String(repoId),
        key,
      )
      .toArray().length > 0
  );
}

/** Mutes in force at `now` besides (kind, key): what a new one counts against. */
function countOthers(
  sql: SqlStorage,
  now: number,
  kind: Inbox.MuteKind,
  key: string,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM mutes WHERE (until IS NULL OR until > ?) AND NOT (kind = ? AND key = ?)",
      now,
      kind,
      key,
    )
    .one().n;
}

/** Mute (again: the label and end change, the first time stays). */
function putMute(
  sql: SqlStorage,
  m: {
    readonly kind: Inbox.MuteKind;
    readonly key: string;
    readonly target: string;
    readonly repoId: number | null;
    readonly label: string;
    readonly until: number | null;
  },
  now: number,
): Inbox.Mute {
  return muteOf(
    sql
      .exec<MuteRow>(
        "INSERT INTO mutes (kind, key, target, repo_id, label, until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (kind, key) DO UPDATE SET label = excluded.label, until = excluded.until RETURNING " +
          COLUMNS,
        m.kind,
        m.key,
        m.target,
        m.repoId,
        m.label,
        m.until,
        now,
      )
      .one(),
  );
}

function deleteMute(sql: SqlStorage, kind: Inbox.MuteKind, key: string): void {
  sql
    .exec(
      "DELETE FROM mutes WHERE kind = ? AND key = ? RETURNING key",
      kind,
      key,
    )
    .toArray();
}

/** One mute in force at `now`, by its kind and key; undefined when there's none. */
function getMute(
  sql: SqlStorage,
  kind: Inbox.MuteKind,
  key: string,
  now: number,
): Inbox.Mute | undefined {
  const row = sql
    .exec<MuteRow>(
      "SELECT " +
        COLUMNS +
        " FROM mutes WHERE kind = ? AND key = ? AND (until IS NULL OR until > ?)",
      kind,
      key,
      now,
    )
    .toArray()[0];
  return row === undefined ? undefined : muteOf(row);
}

/** A page, newest first, at `offset`; mutes past their end are gone first. */
function listMutes(
  sql: SqlStorage,
  offset: number,
  limit: number,
  now: number,
): Inbox.Mute[] {
  sql
    .exec(
      "DELETE FROM mutes WHERE until IS NOT NULL AND until <= ? RETURNING key",
      now,
    )
    .toArray();
  return sql
    .exec<MuteRow>(
      "SELECT " +
        COLUMNS +
        " FROM mutes ORDER BY created_at DESC, kind, key LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    .toArray()
    .map(muteOf);
}

export {
  countOthers,
  deleteMute as delete,
  getMute as get,
  isMuted,
  listMutes as list,
  mutesMigrations as migrations,
  putMute as put,
};
