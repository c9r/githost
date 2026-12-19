// How each state looks, by kind (StateLabel, and islands that draw the same labels): a color
// role, an icon, and the word when it isn't the state's own. Colors mean one thing each
// (docs/contributing/ui.md, "Status"; the matrix is on /-/ui).
import type { IconName } from "./icons";

export type StateKind =
  | "deployment"
  | "pull"
  | "issue"
  | "review"
  | "run"
  | "session"
  | "runner";
export type Look = {
  v: "accent" | "success" | "danger" | "done" | "attention" | "default";
  icon: IconName;
  word?: string;
};

/** Per kind; anything a kind doesn't name falls back to `COMMON`. */
export const BY_KIND: Record<StateKind, Record<string, Look>> = {
  // A deployment's newest status (docs/api/deployments.md). Success is the one serving now, so
  // "active"; `destroyed` is a transient environment's inactive, as GitHub words it.
  deployment: {
    success: { v: "success", icon: "check-circle", word: "active" },
    inactive: { v: "default", icon: "dot-fill" },
    destroyed: { v: "default", icon: "trash" },
    failure: { v: "danger", icon: "x-circle" },
    error: { v: "danger", icon: "alert" },
    in_progress: { v: "attention", icon: "dot-fill", word: "deploying" },
    queued: { v: "attention", icon: "clock" },
    pending: { v: "attention", icon: "clock" },
    none: { v: "default", icon: "dot-fill", word: "no status" },
  },
  pull: {
    open: { v: "success", icon: "git-pull-request" },
    draft: { v: "default", icon: "git-pull-request-draft" },
    closed: { v: "danger", icon: "git-pull-request-closed" },
    merged: { v: "done", icon: "git-merge" },
  },
  issue: {
    open: { v: "success", icon: "issue-opened" },
    reopened: { v: "success", icon: "issue-reopened" },
    closed: { v: "done", icon: "issue-closed" },
    completed: { v: "done", icon: "issue-closed", word: "closed" },
    not_planned: { v: "default", icon: "skip", word: "not planned" },
  },
  review: {
    approved: { v: "success", icon: "check-circle" },
    changes_requested: {
      v: "danger",
      icon: "file-diff",
      word: "changes requested",
    },
    rejected: { v: "danger", icon: "x-circle", word: "changes requested" },
    commented: { v: "default", icon: "comment" },
    dismissed: { v: "default", icon: "x", word: "dismissed" },
    pending: { v: "attention", icon: "dot-fill" },
  },
  // Workflow runs, jobs, steps, check runs and commit statuses (lib/format.ts ciState).
  run: {
    queued: { v: "attention", icon: "clock" },
    waiting: { v: "attention", icon: "clock" },
    in_progress: { v: "attention", icon: "dot-fill", word: "in progress" },
    pending: { v: "attention", icon: "clock" },
    success: { v: "success", icon: "check-circle" },
    failure: { v: "danger", icon: "x-circle" },
    error: { v: "danger", icon: "alert" },
    timed_out: { v: "danger", icon: "clock", word: "timed out" },
    action_required: { v: "danger", icon: "alert", word: "needs action" },
    cancelled: { v: "default", icon: "stop" },
    skipped: { v: "default", icon: "skip" },
    neutral: { v: "default", icon: "dot-fill" },
    stale: { v: "default", icon: "clock" },
  },
  // An agent's sessions (docs/api/runners.md) and its compact state. Running is its healthy
  // normal, so green; `unheard` (running, but nothing takes its deliveries) is the stuck case and
  // reads "Not getting messages" (lib/account/agent-state.ts UNHEARD), in attention: githost's to fix,
  // not the agent's fault; asleep and ended are quiet.
  session: {
    starting: { v: "attention", icon: "clock", word: "Starting" },
    running: { v: "success", icon: "dot-fill", word: "Running" },
    unheard: { v: "attention", icon: "alert", word: "Not getting messages" },
    // Its budget is spent (docs/api/runners.md "Budgets"): an expected stop that waits on someone's
    // decision (fund it), not a fault, so attention, as an open question is.
    exhausted: { v: "attention", icon: "stop", word: "Out of budget" },
    asleep: { v: "default", icon: "moon", word: "Asleep" },
    // The agent's line (githost#145): between turns it's done for now, whatever its machine is
    // doing; reaching it brings it back, so no machine state shows.
    done: { v: "default", icon: "check", word: "Done for now" },
    stopping: { v: "attention", icon: "clock", word: "Stopping" },
    ended: { v: "default", icon: "dot-fill", word: "Ended" },
    failed: { v: "danger", icon: "x-circle", word: "Failed to start" },
    none: { v: "default", icon: "dot-fill", word: "Not running" },
  },
  // A runner: online when it reported in the last few minutes.
  runner: {
    online: { v: "success", icon: "dot-fill", word: "Online" },
    offline: { v: "default", icon: "dot-fill", word: "Offline" },
  },
};

export const COMMON: Record<string, Look> = {
  open: { v: "success", icon: "git-pull-request" },
  approved: { v: "success", icon: "check-circle" },
  rejected: { v: "danger", icon: "x-circle", word: "changes requested" },
  closed: { v: "danger", icon: "git-pull-request-closed" },
  merged: { v: "done", icon: "git-merge" },
  draft: { v: "default", icon: "git-pull-request-draft" },
  clean: { v: "success", icon: "check" },
  "fast-forward": { v: "success", icon: "check" },
  success: { v: "success", icon: "check-circle" },
  conflict: { v: "danger", icon: "alert" },
  failure: { v: "danger", icon: "x-circle" },
  unknown: { v: "attention", icon: "clock" },
  pending: { v: "attention", icon: "dot-fill" },
};

export const lookOf = (state: string, kind: StateKind = "pull"): Look =>
  BY_KIND[kind][state] ?? COMMON[state] ?? { v: "default", icon: "dot-fill" };

/** The word for a state: the look's, else the state with "_" as spaces. */
export const wordOf = (state: string, kind: StateKind = "pull") =>
  lookOf(state, kind).word ?? state.replace(/_/g, " ");
