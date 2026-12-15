// Mutes (program project/notify PLAN.md: notify owns mute): a person stops hearing about one
// subject, or a whole repository. GitHub's shapes carry them: a thread's subscription with
// `ignored: true`, a repository's subscription with `ignored: true`. DO-local SQL only.
//
// notify-core's slots call `isMuted` before making a slot and before firing one; setting a mute
// calls `clearMuted`, which drops what was already waiting (the slot, through slots.ts, and the
// pushes queued for every device).

import type { SqlStorage } from "@cloudflare/workers-types";
import { dropSlot, dropSlotsOfRepo } from "./slots";

export type MuteKind = "thread" | "repo";

/** Mutes one principal keeps: a new one past it is refused ("full"); unmute one first. */
export const MAX_MUTES = 1_000;

export interface Mute {
  kind: MuteKind;
  /**
   * The thread's key (`Acme/atlas|Issue|12`, as stored) or the repository's full name in lowercase:
   * names are case-insensitive, so a repository mute holds however its name was typed.
   */
  target: string;
  repo: string;
  label: string;
  created_at: number;
}

/** A subject's key begins with its repository's full name and a bar (events/inbox.ts deliver). */
const prefixOf = (repo: string) => `${repo.toLowerCase()}|`;

/** A mute's target as stored: a repository's name lowercased, a thread's key as it is. */
const targetOf = (kind: MuteKind, target: string) =>
  kind === "repo" ? target.toLowerCase() : target;

/** Is this subject, or its repository, muted? One indexed read. */
export function isMuted(sql: SqlStorage, key: string, repo: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM mutes WHERE (kind = 'thread' AND target = ?) OR (kind = 'repo' AND target = ?) LIMIT 1",
        key,
        repo.toLowerCase(),
      )
      .toArray().length > 0
  );
}

type MuteRow = {
  kind: MuteKind;
  target: string;
  repo_name: string;
  label: string;
  created_at: number;
};

const COLUMNS = "kind, target, repo_name, label, created_at";

const muteOf = (r: MuteRow): Mute => ({
  kind: r.kind,
  target: r.target,
  repo: r.repo_name,
  label: r.label,
  created_at: r.created_at,
});

/** A page of mutes, newest first, and how many there are. */
export interface MutePage {
  mutes: Mute[];
  total: number;
}

/**
 * One page of mutes, newest first (at most MAX_MUTES exist, so an offset stays cheap), and their
 * total. `repos`: only mutes in these repositories (lowercase full names; a fine-grained token's
 * scope), filtered here rather than after the page is cut.
 */
export function mutesPage(
  sql: SqlStorage,
  offset: number,
  limit: number,
  repos: readonly string[] | undefined,
): MutePage {
  const where =
    repos === undefined
      ? ""
      : "WHERE lower(repo_name) IN (SELECT value FROM json_each(?))";
  const args = repos === undefined ? [] : [JSON.stringify(repos)];
  const total =
    sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM mutes ${where}`, ...args)
      .toArray()[0]?.n ?? 0;
  const rows = sql
    .exec<MuteRow>(
      `SELECT ${COLUMNS} FROM mutes ${where} ORDER BY created_at DESC, target LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    )
    .toArray();
  return { mutes: rows.map(muteOf), total };
}

/** One mute by its key (one indexed read). */
export function getMute(
  sql: SqlStorage,
  kind: MuteKind,
  target: string,
): Mute | undefined {
  const r = sql
    .exec<MuteRow>(
      `SELECT ${COLUMNS} FROM mutes WHERE kind = ? AND target = ? LIMIT 1`,
      kind,
      targetOf(kind, target),
    )
    .toArray()[0];
  return r === undefined ? undefined : muteOf(r);
}

/**
 * Mute (idempotent: muting again keeps the first time), then drop what was waiting. "full": a new
 * mute past MAX_MUTES, refused before anything changes.
 */
export function mute(sql: SqlStorage, given: Mute): Mute | "full" {
  const m = { ...given, target: targetOf(given.kind, given.target) };
  const had = getMute(sql, m.kind, m.target);
  if (had !== undefined) return had;
  const n =
    sql.exec<{ n: number }>("SELECT count(*) AS n FROM mutes").toArray()[0]
      ?.n ?? 0;
  if (n >= MAX_MUTES) return "full";
  sql.exec(
    "INSERT OR IGNORE INTO mutes (kind, target, repo_name, label, created_at) VALUES (?, ?, ?, ?, ?)",
    m.kind,
    m.target,
    m.repo,
    m.label,
    m.created_at,
  );
  clearMuted(sql, m.kind, m.target);
  return getMute(sql, m.kind, m.target) ?? m;
}

export function unmute(
  sql: SqlStorage,
  kind: MuteKind,
  target: string,
): boolean {
  return (
    sql.exec(
      "DELETE FROM mutes WHERE kind = ? AND target = ?",
      kind,
      targetOf(kind, target),
    ).rowsWritten > 0
  );
}

/**
 * Drop what a new mute covers that was already on its way: the subject's pending slot, or every
 * slot in the repository (events/slots.ts), and the pushes queued for every device.
 */
export function clearMuted(
  sql: SqlStorage,
  kind: MuteKind,
  target: string,
): void {
  if (kind === "thread") dropSlot(sql, target);
  else dropSlotsOfRepo(sql, target);
  if (kind === "thread")
    sql.exec("DELETE FROM push_queue WHERE key = ?", target);
  else
    sql.exec(
      "DELETE FROM push_queue WHERE lower(substr(key, 1, ?)) = ?",
      prefixOf(target).length,
      prefixOf(target),
    );
}

/** The drain's own guard: queued rows a mute now covers (set by any path) never go. */
export function dropMutedPushes(sql: SqlStorage): void {
  sql.exec(
    `DELETE FROM push_queue WHERE key IN (SELECT target FROM mutes WHERE kind = 'thread')
       OR EXISTS (SELECT 1 FROM mutes m WHERE m.kind = 'repo' AND lower(substr(push_queue.key, 1, length(m.target) + 1)) = m.target || '|')`,
  );
}
