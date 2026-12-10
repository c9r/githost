// CI's events, shaped as platform's RepoEvent (program repo, projects/platform/MODEL.md §5):
// GitHub's webhook event name and action, the actor, and GitHub's payload minus repository and
// sender. Each goes to platform's outbox (events/emit.ts: webhooks, feed, notifications) and to
// this Repo DO's own `ci_events` table (GET actions/events), in the same transaction as the change.
import { emit as emitRepoEvent, type NotifySpec } from "../events/emit";

export interface CiEvent {
  type: "workflow_run" | "workflow_job" | "check_run" | "check_suite" | "status";
  action: string | null;
  actor: { login: string; type: string };
  payload: Record<string, unknown>;
  /** Who hears about it in their notifications (platform's notify consumer), and why. */
  notify?: NotifySpec;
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
    actor: { id: 0, login: ev.actor.login, type: ev.actor.type === "Bot" ? "Bot" : "User" },
    payload: ev.payload,
    ...(ev.notify ? { notify: ev.notify } : {}),
    at,
  });
}
