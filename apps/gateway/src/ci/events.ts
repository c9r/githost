// CI's events, shaped as platform's RepoEvent (program repo, projects/platform/MODEL.md §5):
// GitHub's webhook event name and action, the actor, and GitHub's payload minus repository and
// sender. Each goes to platform's outbox (events/emit.ts: webhooks, feed, notifications) and to
// this Repo DO's own `ci_events` table (GET actions/events), in the same transaction as the change.
import type { SqlStorage } from "@cloudflare/workers-types";
import { emit as emitRepoEvent, type NotifySpec } from "../events/emit";
import { prunePrefix } from "../retention";

/**
 * How long GET actions/events keeps an event: 90 days, the feed's window (PRODUCT.md "How long
 * githost keeps things"). A cursor older than that gets 410 (ci/api.ts).
 */
export const CI_EVENTS_KEEP_MS = 90 * 86_400_000;
const PAGE = 2_000;

/**
 * One page of CI events past the window, oldest first by their own `at` (src/retention.ts). The
 * highest seq deleted goes in meta `ci_events_pruned_through`, so a cursor behind it gets 410.
 */
export function pruneCiEvents(
  sql: SqlStorage,
  now: number,
): number | undefined {
  if (
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ci_events'",
      )
      .toArray().length === 0
  )
    return undefined;
  const { through, next } = prunePrefix(sql, {
    table: "ci_events",
    key: "seq",
    time: "at",
    cutoff: now - CI_EVENTS_KEEP_MS,
    keepMs: CI_EVENTS_KEEP_MS,
    page: PAGE,
    now,
  });
  if (through > ciEventsPrunedThrough(sql))
    sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('ci_events_pruned_through', ?)",
      String(through),
    );
  return next;
}

/** The highest CI event seq deleted (0 for none). */
export function ciEventsPrunedThrough(sql: SqlStorage): number {
  return Number(
    sql
      .exec<{ v: string }>(
        "SELECT v FROM meta WHERE k = 'ci_events_pruned_through'",
      )
      .toArray()[0]?.v ?? 0,
  );
}

export interface CiEvent {
  type:
    | "workflow_run"
    | "workflow_job"
    | "check_run"
    | "check_suite"
    | "status";
  action: string | null;
  actor: { login: string; type: string };
  payload: Record<string, unknown>;
  /** Who hears about it in their notifications (platform's notify consumer), and why. */
  notify?: NotifySpec | undefined;
}

export function emit(sql: SqlStorage, ev: CiEvent, at = Date.now()): void {
  sql.exec(
    "INSERT INTO ci_events (type, action, actor, at, payload) VALUES (?, ?, ?, ?, ?)",
    ev.type,
    ev.action,
    JSON.stringify(ev.actor),
    at,
    JSON.stringify(ev.payload),
  );
  emitRepoEvent(sql, {
    type: ev.type,
    action: ev.action,
    actor: {
      id: null,
      login: ev.actor.login,
      type: ev.actor.type === "Bot" ? "Bot" : "User",
    },
    payload: ev.payload,
    ...(ev.notify !== undefined ? { notify: ev.notify } : {}),
    at,
  });
}
