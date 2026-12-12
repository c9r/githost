// Witnessed versus reported (collab-witness, program project/collab notebooks/witnessed.md): a check
// githost's own runner ran, from the workflow at that commit, against one someone posted through the
// API. Say "run by githost" (design-director), never "verified". One place, so collab-witness can replace the body with
// theirs when it lands; until then this reads the fields the notebook names (ci/shape.ts).
import type { CheckRun } from "./api";

/** Did githost's own runner run this check? Commit statuses are always reported. */
export function witnessed(c: Pick<CheckRun, "workflow_run_id" | "app">): boolean {
  return c.workflow_run_id != null && c.app?.slug === "github-actions";
}
