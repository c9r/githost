// The directory's sweep: it finishes repository creates and deletes whose request ended partway
// (program projects/platform/notebooks/registry-design.md). A create claims its row `pending`, sets
// up the Repo DO, then settles it `ready`; a delete marks it `deleting`, deletes the Repo DO, then
// releases the row. A row left `pending` or `deleting` longer than SWEEP_AFTER_MS is the sweep's:
// a pending one whose Repo DO was set up with its id settles, any other is released; a deleting
// one's Repo DO is deleted again (an org's team lists forget it), then the row is released.
// Runs from the cron trigger (wrangler.jsonc `triggers`). Subrequests: one read, at most
// SWEEP_CALLS Durable Object calls, one write: 14, whatever the number of rows left over.

import { accountStub, type Env, repoStub } from "../env";
import { SYSTEM } from "../repo";
import { finishRepos, unsettledRepos } from "./repos-d1";

/** Durable Object calls per run: with the read and the write, 14. */
export const SWEEP_CALLS = 12;

export interface SweepResult {
  settled: number;
  released: number;
  /** Rows left for a later run: a busy Repo DO, or past this run's calls. */
  left: number;
}

export async function sweepDirectory(env: Env): Promise<SweepResult> {
  const rows = await unsettledRepos(env, Date.now());
  const settle: number[] = [];
  const release: number[] = [];
  let calls = 0;
  for (const r of rows) {
    const cost =
      r.state === "deleting" && r.owner_type === "Organization" ? 2 : 1;
    if (calls + cost > SWEEP_CALLS) break;
    calls += cost;
    if (r.state === "pending") {
      const id = await repoStub(env, r.full_name_lc).createdId();
      (id === r.id ? settle : release).push(r.id);
      continue;
    }
    // The request that began it is gone: the system finishes it.
    const done = await repoStub(env, r.full_name_lc).deleteRepo(SYSTEM);
    if (done === "busy") continue;
    if (r.owner_type === "Organization")
      await accountStub(env, { id: r.owner_id, login: r.owner }).forgetRepo(
        r.full_name_lc,
      );
    release.push(r.id);
  }
  await finishRepos(env, settle, release);
  return {
    settled: settle.length,
    released: release.length,
    left: rows.length - settle.length - release.length,
  };
}
