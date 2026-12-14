// A pull request's checks at its head, as the review index and waitingOn see them: one summary
// computed inside the Repo DO from CI's own tables (no subrequests), stored on the review row
// (`reviews.checks`) and refreshed when a check or status for the head changes
// (headChecksChanged, called by ci/store.ts in the same transaction as the write).
import type { SqlStorage } from "@cloudflare/workers-types";
import { requiredChecksState } from "../ci/store";
import { repoIdentity } from "../events/emit";
import { ruleFor } from "./gate";
import { runnerContexts } from "./protection";

export type HeadChecks = {
  /** failing: some check failed; pending: some still running or a required one hasn't reported; passing: all passed. */
  state: "failing" | "pending" | "passing";
  /** Failing checks, required first; `url`: the status's target_url, or the check run's page (origin-relative). */
  failing: { name: string; required: boolean; url: string | null }[];
  /**
   * More than MAX_CONTEXTS contexts reported at the head: `state` and `failing` are of the
   * required ones and the first 50 others, failing ones first, so what's cut is only running or
   * passing (the checks page lists them all). Absent on checks
   * stored before it was added.
   */
  truncated?: boolean | undefined;
} | null;

/**
 * Contexts read at a sha, past the required ones: failing ones first, then running ones, so the
 * cut only ever leaves out passing contexts, and the state is never "passing" while one past it
 * fails (each read is a few queries, on every check write at the head).
 */
const MAX_CONTEXTS = 50;

export function headChecks(
  sql: SqlStorage,
  head: string,
  target: string,
): HeadChecks {
  const rc = ruleFor(sql, target)?.rule.checks;
  const required = rc?.contexts ?? [];
  let names: string[];
  try {
    // Each name's newest report, as requiredChecksState reads it: 0 failing, 1 running, 2 passing.
    names = sql
      .exec<{ name: string }>(
        `SELECT name FROM (
           SELECT c.name AS name, CASE WHEN c.status != 'completed' THEN 1 WHEN COALESCE(c.conclusion, '') IN ('success', 'neutral', 'skipped') THEN 2 ELSE 0 END AS rank
             FROM ci_checks c WHERE c.head_sha = ?1
             AND c.id = (SELECT MAX(d.id) FROM ci_checks d WHERE d.head_sha = c.head_sha AND d.name = c.name
               AND (d.kind = 'check' OR d.attempt = (SELECT attempt FROM ci_runs WHERE id = d.run_id)))
           UNION ALL
           SELECT s.context, CASE s.state WHEN 'pending' THEN 1 WHEN 'success' THEN 2 ELSE 0 END
             FROM ci_statuses s WHERE s.sha = ?1
             AND s.id = (SELECT MAX(t.id) FROM ci_statuses t WHERE t.sha = s.sha AND t.context = s.context)
         ) GROUP BY name ORDER BY MIN(rank), name LIMIT ${MAX_CONTEXTS + 1}`,
        head,
      )
      .toArray()
      .map((x) => x.name);
  } catch {
    names = []; // no CI tables yet
  }
  const truncated = names.length > MAX_CONTEXTS;
  const all = [...new Set([...required, ...names.slice(0, MAX_CONTEXTS)])];
  if (all.length === 0) return null;
  const s = requiredChecksState(sql, head, all, runnerContexts(rc));
  const req = new Set(required);
  const full = repoIdentity(sql)?.full_name ?? null;
  const failing = s.failing
    .map((name) => ({
      name,
      required: req.has(name),
      url: urlOf(sql, head, name, full),
    }))
    // Required first, then by name.
    .sort((a, b) =>
      a.required === b.required
        ? a.name.localeCompare(b.name)
        : a.required
          ? -1
          : 1,
    );
  return {
    state:
      s.state === "failure"
        ? "failing"
        : s.state === "pending"
          ? "pending"
          : "passing",
    failing,
    truncated,
  };
}

/** True when a check the base's rule requires is failing at the head. */
export const requiredFailing = (c: HeadChecks): boolean =>
  c !== null && c.failing.some((f) => f.required);

function urlOf(
  sql: SqlStorage,
  sha: string,
  name: string,
  full: string | null,
): string | null {
  const c = sql
    .exec<{ id: number; kind: string; run_id: number | null }>(
      `SELECT c.id, c.kind, c.run_id FROM ci_checks c WHERE c.head_sha = ? AND c.name = ?
       AND (c.kind = 'check' OR c.attempt = (SELECT attempt FROM ci_runs WHERE id = c.run_id)) ORDER BY c.id DESC LIMIT 1`,
      sha,
      name,
    )
    .toArray()[0];
  if (c !== undefined && full !== null)
    return c.kind === "job"
      ? `/${full}/actions/runs/${c.run_id}/job/${c.id}`
      : `/${full}/runs/${c.id}`;
  return (
    sql
      .exec<{ u: string | null }>(
        "SELECT target_url AS u FROM ci_statuses WHERE sha = ? AND context = ? ORDER BY id DESC LIMIT 1",
        sha,
        name,
      )
      .toArray()[0]?.u ?? null
  );
}
