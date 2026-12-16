// Whether a finished run can be re-run at all, whoever asks, as GitHub's: its workflow is on, and
// the run is no more than 30 days old. The Repo refuses a re-run past either (CiControlOps.rerun);
// the web leaves out the buttons that would ask for one.
import type * as Ci from "./ci.ts";

/** How long after a run starts it can be re-run: GitHub's 30 days. */
const RERUN_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/** Why nobody can re-run `run`, as the Repo's refusal: its status and message. */
interface Closed {
  /** Which: the workflow is off, or the run is past RERUN_FOR_MS. */
  readonly why: "workflow" | "age";
  readonly status: number;
  readonly type: string;
  readonly message: string;
}

/** Why `run` can't be re-run by anyone at `now`, or null when its workflow and age allow it. Pure. */
function rerunClosed(
  run: Pick<Ci.RunVal, "workflowState" | "createdAt">,
  now: number,
): Closed | null {
  if (run.workflowState !== "active")
    return {
      why: "workflow",
      status: 422,
      type: "validation",
      message: "the workflow is disabled: enable it to re-run",
    };
  if (now - run.createdAt > RERUN_FOR_MS)
    return {
      why: "age",
      status: 403,
      type: "forbidden",
      message: "the run is more than 30 days old, too old to re-run",
    };
  return null;
}

export type { Closed };
export { RERUN_FOR_MS, rerunClosed };
