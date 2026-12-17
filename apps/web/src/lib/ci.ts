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

/** What a queued job waits for, as repo says it (Ci.Wait). */
export interface Wait {
  readonly for: "jobs" | "group" | "place" | "start";
  readonly tries: number;
  readonly error: string | null;
}

/** What a queued job waits for, in a word or two: its card on the run's page. */
export function waitWord(w: Wait): string {
  switch (w.for) {
    case "jobs":
      return "waits for other jobs";
    case "group":
      // Said by what ends it: a workflow's `concurrency` lets one run at a time, and another holds it.
      return "waits for another run to finish";
    case "place":
      return "waits for a place";
    case "start":
      return w.error === null ? "starting" : "couldn't start yet";
  }
}

/** The same in full: what ends the wait, and who can do something about it. */
export function waitWhy(w: Wait): string {
  switch (w.for) {
    case "jobs":
      return "The jobs it needs.";
    case "group":
      return "Its concurrency group, which another run or job holds. It starts when that one ends.";
    case "place":
      return "A place. The owner's account is running as many jobs at once as it may, across its repositories, and this one starts as soon as one ends. A githost administrator can raise that number.";
    case "start":
      return w.error === null
        ? "Its machine, which is starting."
        : `Its start. githost tried ${w.tries === 1 ? "once" : `${String(w.tries)} times`} and keeps trying. The last answer: ${w.error}`;
  }
}
