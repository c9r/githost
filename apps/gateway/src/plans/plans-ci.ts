// CI minutes, kept in the Repo DO until the owner's Account DO has them.
//
// When a run ends, its charges are written in the same transaction (record), and sent to the
// owner's Account DO after the operation that ended it, or by the next alarm (flush): one call
// for up to a page of charges. Each charge has a key, so a resend applies once.
//
// What a run costs the account (program repository, projects/managed/notebooks/costs.md): each
// job's own run time, from its start to its end, rounded up to a minute per job, as GitHub
// counts Actions minutes. The runner's idle tail is the operator's to absorb. A job that never
// started charges nothing; neither does a run no runner took.

import type { SqlStorage } from "@cloudflare/workers-types";
import { type Env, accountStubByLogin } from "../env";
import { plansOn } from "./plans-config";
import type { StorageUse } from "./plans-ops";
import { gitLine } from "./plans-refusal";
import type { ComputeCharge, Warning } from "./plans";

const PAGE = 50;

/** Record the charges for run `runId`'s attempt `attempt`, which just completed. No-op without plans. */
function recordRun(
  sql: SqlStorage,
  env: object,
  repoKey: string,
  r: { runId: number; attempt: number },
  now: number,
): void {
  if (!plansOn(env)) return;
  // Each job rounded up on its own, summed: one charge per run attempt, applied once by its key.
  const { minutes, jobs } = sql
    .exec<{ minutes: number | null; jobs: number }>(
      "SELECT SUM(MAX(1, (completed_at - started_at + 59999) / 60000)) AS minutes, COUNT(*) AS jobs FROM ci_checks " +
        // Not jobs carried from an earlier attempt (log_job), nor the "(runner)" job githost writes
        // for a run no runner took (refused, or never taken): no container ran those.
        "WHERE run_id = ? AND attempt = ? AND log_job IS NULL AND job_key IS NOT '(runner)' AND started_at IS NOT NULL AND completed_at IS NOT NULL",
      r.runId,
      r.attempt,
    )
    .one();
  if (jobs === 0 || minutes === null) return;
  sql
    .exec(
      "INSERT INTO plans_ci_charges (key, minutes, at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING key",
      `ci:${repoKey}:run:${r.runId}:${r.attempt}`,
      minutes,
      now,
    )
    .toArray();
}

/**
 * Send pending charges to `owner`'s Account DO: one call for up to a page, then forget them.
 * Returns whether any remain (the caller arms its alarm to try again), and the owner's warnings
 * when the call was made.
 */
async function flush(
  sql: SqlStorage,
  env: Env,
  owner: string | null,
): Promise<{ more: boolean; warnings: Warning[] | null }> {
  if (!plansOn(env) || owner === null) return { more: false, warnings: null };
  const page = sql
    .exec<{ key: string; minutes: number; at: number }>(
      "SELECT key, minutes, at FROM plans_ci_charges ORDER BY at, key LIMIT ?",
      PAGE,
    )
    .toArray();
  if (page.length === 0) return { more: false, warnings: null };
  const charges: ComputeCharge[] = page.map((c) => ({
    key: c.key,
    minutes: c.minutes,
    at: c.at,
  }));
  let warnings: Warning[];
  try {
    warnings = await accountStubByLogin(env, owner).chargeCompute(charges);
  } catch (e) {
    console.error(`plans: CI charges for ${owner}: ${(e as Error).message}`);
    return { more: true, warnings: null };
  }
  for (const c of page)
    sql
      .exec("DELETE FROM plans_ci_charges WHERE key = ? RETURNING key", c.key)
      .toArray();
  return {
    more:
      sql.exec("SELECT 1 FROM plans_ci_charges LIMIT 1").toArray().length > 0,
    warnings,
  };
}

/**
 * Plans (M6): may this repository store an upload of `bytes` (a CI artifact or cache entry)?
 * null when it may, or plans are off; else the refusal's text, in the same words as git's and the
 * API's. One call to the owner's Account DO, from the Repo DO, only with plans.
 */
async function uploadRefusal(
  sql: SqlStorage,
  env: Env,
  bytes: number,
  use: StorageUse,
): Promise<string | null> {
  if (!plansOn(env) || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
  const owner = sql
    .exec<{ owner: string }>("SELECT owner FROM access_meta LIMIT 1")
    .toArray()[0]?.owner;
  if (owner === undefined) return null;
  const r = await accountStubByLogin(env, owner).storageRoom(bytes, use);
  return r !== null
    ? gitLine(r, env.PUBLIC_ORIGIN?.replace(/\/+$/, "") ?? "")
    : null;
}

export { recordRun, flush, uploadRefusal };
