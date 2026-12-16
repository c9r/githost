// A fork pull's run reading its own commit (forks.md, fork reads). The head's packs are never listed
// in the base, so whatever reads the commit for the run borrows them for that one read: the
// dispatch's workflow files (ci-dispatch-ops.ts), and the checkout, planned here for git's fetch.
import { borrowedFor } from "../forks/forks-ops.ts";
import { decidingClaims } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";

/** The pull whose head's packs a read of dispatch `body`'s commit borrows: a fork's, else null. */
function headPull(body: Dispatch.Body): number | null {
  return body.pr?.fork === true ? body.pr.number : null;
}

/** The dispatch a CI fetch acts for: its runner's own claims, or a job's token's run's attempt. */
function dispatchOf(access: Repo.ContextAccess): Dispatch.Val | undefined {
  const { sql } = access.context;
  const c = decidingClaims(access.claims);
  if (c?.kind === "dispatch")
    return CiDispatchSql.select(sql, { dispatchId: c.dispatch });
  if (c?.kind === "job")
    return CiDispatchSql.selectRegistering(sql, c.run, c.attempt);
  return undefined;
}

/**
 * The fork's keys a fetch of `wants` borrows: for a fork pull's own run alone, and only when all it
 * wants is the run's commit and what this repository shows anyone who reads it (the pull's base, its
 * refs' tips). So a run reads the commit its author offered, and no other of the fork's by naming
 * it. None for any other fetch. ≤ 1 subrequest (the head's loan), after a can() that made none.
 */
async function borrowedByRun(
  access: Repo.ContextAccess,
  wants: readonly Repo.Oid[],
): Promise<readonly string[]> {
  const body = dispatchOf(access)?.body;
  if (body === undefined) return [];
  const pull = headPull(body);
  if (pull === null || !wants.includes(body.sha)) return [];
  const { context } = access;
  const others = new Set(wants);
  others.delete(body.sha);
  if (body.pr !== undefined) others.delete(body.pr.baseSha);
  if (others.size > 0) {
    const shown = RefsSql.selectTargets(context.sql);
    for (const oid of others) if (!shown.has(oid)) return [];
  }
  return borrowedFor(context, pull);
}

export { borrowedByRun, headPull };
