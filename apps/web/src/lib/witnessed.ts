// Witnessed versus reported (collab-witness, program project/collab notebooks/witnessed.md): a check
// githost's own runner ran, from the workflow at that commit, against one someone posted through the
// API. Say "run by githost", never "verified". The test is a workflow run (ci/store's kind 'job'):
// a check a workflow step posts with GITHUB_TOKEN has app "github-actions" but no workflow run, so
// it's reported. One definition, used by the merge box (ChecksSummary) and What githost saw (Evidence).
import type { CheckRun } from "./api";

/** Did githost's own runner run this check? Commit statuses are always reported. */
export function witnessed(c: Pick<CheckRun, "workflow_run_id">): boolean {
  return c.workflow_run_id != null;
}
