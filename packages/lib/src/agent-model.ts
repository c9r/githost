// Which model an agent runs on and how hard it thinks (program projects/product/notebooks/models.md):
// chosen by whoever starts it, in its harness's own words, so a new model or another harness's levels
// need nothing here. What nobody chose comes from its role's file, else from the agent that made it,
// else from DEFAULT_RUNS_ON (auth's session-ops.ts runsOnFor), and each session records what it got
// and where that came from.

/** A model and an effort as somebody chose them: null where nobody did. */
interface ModelChoice {
  readonly model: string | null;
  readonly effort: string | null;
}

/** What a session runs on. */
interface RunsOn {
  readonly model: string;
  readonly effort: string;
}

/** Where a session's model or effort came from: its own choice, its role's file, its maker, or githost. */
type RunsOnFrom = "chosen" | "role" | "creator" | "default";

/**
 * What an agent runs on when nobody above it has said, the same for every agent and shown before a
 * person starts one. Named, so that what pays for a harness never decides what runs: Claude Code
 * starts on one model with a key and on another with a sign-in token.
 */
const DEFAULT_RUNS_ON: RunsOn = { model: "claude-opus-5-5", effort: "medium" };

/** A harness's word, passed to it as an argument: never one that starts as a flag does. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

const isModelName = (v: unknown): v is string =>
  typeof v === "string" && MODEL.test(v);
const isEffortName = (v: unknown): v is string =>
  typeof v === "string" && EFFORT.test(v);

/** Each in words, for a refusal. */
const MODEL_SAID =
  'model is a model as its harness names it, such as "claude-opus-5-5"';
const EFFORT_SAID =
  'effort is an effort level as its harness names it, such as "medium" or "high"';

export type { ModelChoice, RunsOn, RunsOnFrom };
export { DEFAULT_RUNS_ON, EFFORT_SAID, MODEL_SAID, isEffortName, isModelName };
