// CI's events, shaped as platform's RepoEvent (program repo, projects/platform/MODEL.md §5):
// GitHub's webhook event name and action, the actor, and GitHub's payload minus repository and
// sender. Until platform's `emit(sql, ev)` (events/emit.ts) is on main, they go to this Repo DO's
// own `ci_events` table, in the same transaction as the change; switching is this one function.

export interface CiEvent {
  type: "workflow_run" | "workflow_job" | "check_run" | "check_suite" | "status";
  action: string | null;
  actor: { login: string; type: string };
  payload: Record<string, unknown>;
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
}
