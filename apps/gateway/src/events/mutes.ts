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

export function mutes(sql: SqlStorage): Mute[] {
  return sql
    .exec<{
      kind: MuteKind;
      target: string;
      repo_name: string;
      label: string;
      created_at: number;
    }>(
      "SELECT kind, target, repo_name, label, created_at FROM mutes ORDER BY created_at DESC, target",
    )
    .toArray()
    .map((r) => ({
      kind: r.kind,
      target: r.target,
      repo: r.repo_name,
      label: r.label,
      created_at: r.created_at,
    }));
}

export function getMute(
  sql: SqlStorage,
  kind: MuteKind,
  target: string,
): Mute | undefined {
  const t = targetOf(kind, target);
  return mutes(sql).find((m) => m.kind === kind && m.target === t);
}

/** Mute (idempotent: muting again keeps the first time), then drop what was waiting. */
export function mute(sql: SqlStorage, given: Mute): Mute {
  const m = { ...given, target: targetOf(given.kind, given.target) };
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
