// A fork pull's run reading its own commit (forks.md, fork reads). The head's packs are never listed
// in the base, so whatever reads the commit for the run borrows them for that one read: the
// dispatch's workflow files (ci-dispatch-ops.ts), and the checkout, planned here for git's fetch.
//
// pull_request_target's run is the repository's own, at the default branch's tip: its workflow read
// borrows a fork's head only to count what the pull changes, and its jobs' fetches borrow nothing,
// so no checkout of it, githost's or actions/checkout's, can reach a fork's commit.
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import { borrowedFor } from "../forks/forks-ops.ts";
import { decidingClaims } from "../repo/can.ts";
import type { Answer as EngineAnswer } from "../repo/engine-port.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";

/** The pull whose head's packs a read of dispatch `body`'s commit borrows: a fork's, else null. */
function headPull(body: Dispatch.Body): number | null {
  return body.pr?.fork === true ? body.pr.number : null;
}

/** The most wants of a fetch asked after by id: those that moved while it was on its way are few. */
const MAX_ASKED = 100;

/** Whether `error` is a head refusing its loan: its author can't read it any longer, or it left. */
const lendsNothing = (error: unknown): error is HttpError =>
  error instanceof HttpError && error.status === 422;

/**
 * The workflow files at dispatch `body`'s commit. A head that lends nothing now leaves what this
 * repository holds itself: a merged pull's commit, for a re-run. When that isn't here either, the
 * head's own reason is the answer. ≤ 2 subrequests: the loan, and the read.
 */
async function readWorkflows<T>(
  context: Repo.Context,
  body: Dispatch.Body,
  /** More of the read's parameters, beside the commit. */
  more: Readonly<Record<string, unknown>> = {},
): Promise<EngineAnswer<T>> {
  let refused: HttpError | undefined;
  let grant: Awaited<ReturnType<typeof codeGrant>>;
  try {
    grant = await codeGrant(context, null, "code", headPull(body), [
      body.sha,
      ...(body.pr?.headSha === undefined ? [] : [body.pr.headSha]),
    ]);
  } catch (error) {
    if (!lendsNothing(error)) throw error;
    refused = error;
    grant = await codeGrant(context, null);
  }
  const answer = await context.ports.engine.code<T>(grant, "workflows", {
    ...more,
    commit: body.sha,
    // pull_request_target: the default branch's files, the pull's change (paths filters).
    ...(body.event === "pull_request_target" && body.pr?.headSha !== undefined
      ? { changed_of: body.pr.headSha }
      : {}),
  });
  if (refused !== undefined && !answer.ok && answer.status === 404)
    throw refused;
  return answer;
}

/** Whether this repository's own packs hold every one of these commits. 1 subrequest. */
async function holds(
  context: Repo.Context,
  oids: readonly Repo.Oid[],
): Promise<boolean> {
  const answer = await context.ports.engine.code<readonly unknown[]>(
    await codeGrant(context, null),
    "commits",
    { oids },
  );
  return (
    answer.ok &&
    answer.value.length === oids.length &&
    answer.value.every((c) => c !== null)
  );
}

/** The dispatch a CI fetch acts for: a job's token's run's attempt's. */
function dispatchOf(access: Repo.ContextAccess): Dispatch.Val | undefined {
  const { sql } = access.context;
  const c = decidingClaims(access.claims);
  if (c?.kind === "job")
    return CiDispatchSql.selectRegistering(sql, c.run, c.attempt);
  return undefined;
}

/** Whether a fetch is a CI job's: the fork commits it reads are borrowedByRun's to lend, and no others. */
function isJobs(access: Repo.ContextAccess): boolean {
  return decidingClaims(access.claims)?.kind === "job";
}

/**
 * The fork's keys a fetch of `wants` borrows: for a fork pull's own run alone, and only when all it
 * wants is the run's commit and what this repository serves anyone who reads it: the pull's base, its
 * refs' tips, and commits its own packs hold (a branch that moved since the run listed the refs). So
 * a run reads the commit its author offered, and no other of the fork's by naming it. None for any
 * other fetch, or when the head lends nothing now and this repository holds the commit itself (a
 * merged pull's, re-run); when it doesn't, the head's 422. ≤ 3 subrequests beside a can() that made
 * none: the wants asked after, the head's loan and, when that's refused, the run's commit.
 */
async function borrowedByRun(
  access: Repo.ContextAccess,
  wants: readonly Repo.Oid[],
): Promise<readonly string[]> {
  const body = dispatchOf(access)?.body;
  // A pull_request_target job runs with the base's secrets: a fork's commit is never lent to it.
  if (body === undefined || body.event === "pull_request_target") return [];
  const pull = headPull(body);
  if (pull === null || !wants.includes(body.sha)) return [];
  const { context } = access;
  const others = new Set(wants);
  others.delete(body.sha);
  if (body.pr !== undefined) others.delete(body.pr.baseSha);
  if (others.size > 0) {
    const shown = RefsSql.selectTargets(context.sql);
    const asked = [...others].filter((oid) => !shown.has(oid));
    if (asked.length > MAX_ASKED) return [];
    if (asked.length > 0 && !(await holds(context, asked))) return [];
  }
  try {
    return await borrowedFor(context, pull, [body.sha]);
  } catch (error) {
    if (lendsNothing(error) && (await holds(context, [body.sha]))) return [];
    throw error;
  }
}

export { borrowedByRun, isJobs, readWorkflows };
