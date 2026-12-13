// A CI step and its states, as GitHub shapes them (docs/api/ci.md, "CI"): the fields the UI reads.
// Their own module, importing nothing, so joblog.ts (and its tests under Node) can use them
// without api.ts and its Workers graph; api.ts re-exports them.

export type CiStatus =
  | "queued"
  | "in_progress"
  | "waiting"
  | "pending"
  | "requested"
  | "completed";
export type CiConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "neutral"
  | "timed_out"
  | "action_required"
  | "stale"
  | null;
export interface CiStep {
  number: number;
  name: string;
  status: CiStatus;
  conclusion: CiConclusion;
  started_at: string | null;
  completed_at: string | null;
}
