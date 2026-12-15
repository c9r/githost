// CI dispatch (design/repo.md, ci): an event that can start workflows becomes a pending dispatch, in
// the transaction that records the event, and `ci/dispatch` hands what's due to the engine's Runner,
// at most DISPATCH_BATCH a step. Each is admitted at the payer's Tenant first, so a payer over its CI
// minutes is refused before a runner starts. A dispatch no runner takes is tried again with backoff,
// and fails at DISPATCH_HORIZON_MS. The runner reads the workflow files at the commit and decides
// which run: Repo never reads trees here.
import { capPerms } from "@githost/lib/claims";
import * as Queue from "@githost/lib/queue";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import type * as Events from "../events/events.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSql from "./ci-sql.ts";

/** Dispatches sent per step: each is a Tenant admission and a Runner call (2), with one logins read. */
const DISPATCH_BATCH = 4;
/** A dispatch no runner has taken for this long fails. */
const DISPATCH_HORIZON_MS = 6 * 3600_000;
const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;

/** The wait before try `tries` (1-based): 15 s, 30 s, 1 min, 2 min, 4 min, then every 5 min. */
function retryDelay(tries: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, tries - 1), 5 * 60_000);
}

/** The pull events that start `pull_request` workflows, with GitHub's action names (its default types). */
const PULL_ACTIONS: { readonly [type: string]: string } = {
  "pulls.opened": "opened",
  "pulls.reopened": "reopened",
  "pulls.synchronized": "synchronize",
};

/** A title's most characters in a dispatch (the run's display title). */
const MAX_TITLE = 256;

/**
 * The `pull_request` dispatch a pull event asks for, from the pull as it stands (read in the event's
 * transaction), or undefined. A fork's head waits for the fork slice: it runs without secrets and
 * needs a writer's approval, which isn't ported yet.
 */
function pullDispatchFor(
  sql: Repo.Context["sql"],
  repoId: number,
  event: Events.Def,
): Dispatch.Body | undefined {
  const action = PULL_ACTIONS[event.type];
  if (action === undefined || event.subject.kind !== "pull") return undefined;
  const number = Number(event.subject.id);
  if (!Number.isSafeInteger(number)) return undefined;
  const row = PullsSql.selectRow(sql, number);
  if (row === undefined || row.headRepoId !== repoId) return undefined;
  if (!OID.test(row.headOid)) return undefined;
  const title = IssuesSql.select(sql, repoId, number)?.title ?? "";
  const short = (r: string) => r.replace(/^refs\/heads\//, "");
  return {
    event: "pull_request",
    sha: row.headOid,
    // GitHub runs pull_request workflows at refs/pull/<n>/merge; githost runs the head, named so.
    ref: "refs/pull/" + String(number) + "/head",
    pr: {
      number,
      baseRef: short(row.baseRef),
      baseSha: OID.test(row.baseOid) ? row.baseOid : ZERO_OID,
      headRef: short(row.headRef),
      action,
      ...(title === "" ? {} : { title: title.slice(0, MAX_TITLE) }),
    },
  };
}

/** The dispatch an event asks for, or undefined when it can't start a workflow. Pure. */
function dispatchFor(event: Events.Def): Dispatch.Body | undefined {
  if (event.type !== "refs.pushed") return undefined;
  const p = event.payload;
  const ref = typeof p.ref === "string" ? p.ref : "";
  const after = typeof p.new === "string" ? p.new : "";
  // Branches and tags only (not refs/pull, refs/for, the merge queue's own refs); deletions run nothing.
  if (!/^refs\/(heads|tags)\//.test(ref)) return undefined;
  if (ref.startsWith("refs/heads/gh-readonly-queue/")) return undefined;
  if (!OID.test(after) || after === ZERO_OID) return undefined;
  // A new ref has no `before`, as the runner reads it (github.event.before is then the zero oid).
  return typeof p.old === "string" && OID.test(p.old) && p.old !== ZERO_OID
    ? { event: "push", sha: after, ref, before: p.old }
    : { event: "push", sha: after, ref };
}

/**
 * Record the dispatch `event` asks for, if any, and arm ci/dispatch for now. Inside the transaction
 * that records the event (events/record.ts): local and synchronous. An event made for no one starts
 * nothing (no one to run it as).
 */
function recordDispatch(
  context: Pick<Repo.Context, "sql">,
  repoId: number,
  event: Events.Def & { readonly seq: number },
  now: number,
): void {
  if (event.actor === null) return;
  const body =
    dispatchFor(event) ?? pullDispatchFor(context.sql, repoId, event);
  if (body === undefined) return;
  const made = CiDispatchSql.insert(
    context.sql,
    {
      dispatchId: crypto.randomUUID(),
      eventId: "e" + String(event.seq),
      body,
      actorId: event.actor.accountId,
      actorOwnerId: event.actor.ownerId,
    },
    now,
    now,
  );
  if (made) armDispatch(context.sql, now);
}

/** Queue ci/dispatch for `due` unless one is queued for no later. */
function armDispatch(sql: Repo.Context["sql"], due: number): void {
  if (CiDispatchSql.arm(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "ci/dispatch" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

/**
 * One ci/dispatch step: send what's due, at most DISPATCH_BATCH, and arm the next. Subrequests: one
 * directory read for the logins, then per dispatch the Tenant's admission and the Runner's call.
 */
async function sendDue(context: Repo.Context, now: number): Promise<void> {
  const { sql, ports } = context;
  const due = context.storage.transactionSync(() => {
    CiDispatchSql.disarm(sql);
    return CiDispatchSql.selectDue(sql, now, DISPATCH_BATCH);
  });
  const live: Dispatch.Val[] = [];
  for (const d of due) {
    if (d.createdAt <= now - DISPATCH_HORIZON_MS)
      CiDispatchSql.markEnded(
        sql,
        d,
        "failed",
        "No runner took this run in 6 hours" +
          (d.error !== null ? " (last: " + d.error + ")" : ""),
      );
    else if (d.actorId === null)
      CiDispatchSql.markEnded(sql, d, "failed", "No one to run it as");
    else live.push(d);
  }
  if (live.length > 0) {
    const repo = context.entity;
    const ids = new Set([repo.ownerId]);
    for (const d of live) if (d.actorId !== null) ids.add(d.actorId);
    let logins: ReadonlyMap<number, string>;
    try {
      logins = await ports.directory.logins([...ids]);
    } catch (error) {
      logins = new Map();
      for (const d of live) retry(sql, d, now, "logins: " + messageOf(error));
      live.length = 0;
    }
    const owner = logins.get(repo.ownerId);
    for (const d of live) {
      const actor = d.actorId === null ? undefined : logins.get(d.actorId);
      if (owner === undefined || actor === undefined) {
        retry(
          sql,
          d,
          now,
          "the repository's owner or the run's actor has no login",
        );
        continue;
      }
      try {
        const admitted = await ports.tenant.admitCi(repo.tenantId, {
          repoId: repo.repoId,
        });
        if (!admitted.ok) {
          CiDispatchSql.markEnded(sql, d, "refused", admitted.message);
          continue;
        }
      } catch (error) {
        retry(sql, d, now, "admission: " + messageOf(error));
        continue;
      }
      const sent = await ports.runner.dispatch(
        {
          dispatchId: d.dispatchId,
          repo: owner + "/" + repo.name,
          actor,
          ...d.body,
        },
        repo.repoId,
      );
      if (sent.kind === "taken") CiDispatchSql.markSent(sql, d, Date.now());
      else retry(sql, d, now, sent.error);
    }
  }
  context.storage.transactionSync(() => {
    const next = CiDispatchSql.selectNextDue(sql);
    if (next !== null) armDispatch(sql, Math.max(next, now));
  });
}

/**
 * GET /ci/dispatches/:id/workflows: a sent dispatch's workflow files at its own commit, one engine
 * read. 404 for a dispatch that isn't sent (pending, ended or unknown): the runner only has one once
 * it's sent. The engine's refusal of the commit (404) is a 404; any other failure a 502.
 */
async function dispatchWorkflows(
  context: Repo.Context,
  ref: Dispatch.Ref,
): Promise<Dispatch.Workflows> {
  const d = CiDispatchSql.select(context.sql, ref);
  if (d === undefined || d.state !== "sent")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no dispatch " + ref.dispatchId + " in flight",
    });
  const answer = await context.ports.engine.code<Dispatch.Workflows>(
    await codeGrant(context, null),
    "workflows",
    { commit: d.body.sha },
  );
  if (answer.ok) return answer.value;
  throw new HttpError(
    answer.status === 404
      ? {
          status: 404,
          type: "not-found",
          message: "the dispatch's commit isn't stored",
        }
      : { status: 502, type: "engine", message: "engine: " + answer.message },
  );
}

/** A run's most jobs (GitHub's matrix limit, which the runner expands before it registers). */
const MAX_JOBS = 256;
/** A workflow file's path, a job key's and a name's most characters. */
const MAX_PATH = 255;
const MAX_NAME = 255;
const JOB_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** POST /ci/dispatches/:id/runs's body, checked whole: a body this deploy can't read is a 400. */
function parseRegister(body: unknown): Dispatch.RegisterBody {
  if (!isRecord(body)) return contract("Body must be an object");
  const { workflowPath, workflowName, jobs, title } = body;
  if (
    typeof workflowPath !== "string" ||
    workflowPath.length > MAX_PATH ||
    !WORKFLOW_PATH.test(workflowPath)
  )
    contract("workflowPath must be .github/workflows/<file>.yml");
  if (
    typeof workflowName !== "string" ||
    workflowName === "" ||
    workflowName.length > MAX_NAME
  )
    contract("workflowName must be 1 to 255 characters");
  if (
    title !== undefined &&
    (typeof title !== "string" || title.length > MAX_NAME)
  )
    contract("title must be at most 255 characters");
  if (!Array.isArray(jobs) || jobs.length === 0 || jobs.length > MAX_JOBS)
    return contract("jobs must be a list of 1 to " + String(MAX_JOBS));
  const keys = new Set<string>();
  const parsed = jobs.map((j: unknown): Dispatch.RegisterJob => {
    if (!isRecord(j))
      return contract("each job is {key, name, needs?, permissions?}");
    const { key, name, needs, permissions } = j;
    if (typeof key !== "string" || !JOB_KEY.test(key) || keys.has(key))
      contract("each job needs its own key (letters, digits, - and _)");
    if (typeof name !== "string" || name === "" || name.length > MAX_NAME)
      contract("each job's name is 1 to 255 characters");
    const list = needs === undefined ? [] : needs;
    if (!Array.isArray(list) || !list.every((n) => typeof n === "string"))
      contract("a job's needs are its jobs' keys");
    if (
      permissions !== undefined &&
      permissions !== null &&
      !isRecord(permissions)
    )
      contract("a job's permissions are {scope: read | write}");
    keys.add(key as string);
    return {
      key: key as string,
      name: name as string,
      needs: list as string[],
      perms:
        permissions === undefined || permissions === null
          ? null
          : capPerms(permissions),
    };
  });
  for (const j of parsed)
    for (const n of j.needs)
      if (!keys.has(n) || n === j.key)
        contract(
          "job " +
            j.key +
            " needs " +
            n +
            ", which isn't another job of this run",
        );
  return {
    workflowPath: workflowPath as string,
    workflowName: workflowName as string,
    jobs: parsed,
    ...(title === undefined ? {} : { title: title as string }),
  };
}

/** The branch a dispatch's run is on: a push's branch, a pull's head branch, else none (a tag). */
function headBranchOf(body: Dispatch.Body): string | null {
  if (body.pr !== undefined) return body.pr.headRef;
  return body.ref.startsWith("refs/heads/")
    ? body.ref.slice("refs/heads/".length)
    : null;
}

/**
 * POST /ci/dispatches/:id/runs: the run the runner made of one of a sent dispatch's workflows, with
 * its jobs queued, in one transaction and no subrequest. Registering the same workflow of the same
 * dispatch again answers the run made the first time (`made` false), so a runner's retry makes
 * nothing more. 404 for a dispatch that isn't sent.
 */
function registerRun(
  context: Repo.Context,
  ref: Dispatch.Ref,
  reg: Dispatch.RegisterBody,
  now: number,
): { readonly made: boolean; readonly registered: Dispatch.Registered } {
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    const d = CiDispatchSql.select(sql, ref);
    if (d === undefined || d.state !== "sent" || d.actorId === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "no dispatch " + ref.dispatchId + " in flight",
      });
    const known = CiDispatchSql.selectRegistration(sql, ref, reg.workflowPath);
    if (known !== undefined) {
      const run = CiRunsSql.selectRun(sql, repoId, known);
      if (run === undefined) throw new Error("registration without its run");
      const jobs = CiRunsSql.selectJobs(
        sql,
        repoId,
        known,
        run.attempt,
        0,
        MAX_JOBS,
      );
      return {
        made: false,
        registered: {
          runId: known,
          runNumber: run.runNumber,
          attempt: run.attempt,
          jobs: jobs.map((j) => ({ key: j.key ?? "", jobId: j.checkId })),
        },
      };
    }
    const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
    if (d.body.rerun !== undefined)
      return registerRerun(context, ref, d.body.rerun, reg, actor, now);
    const headBranch = headBranchOf(d.body);
    const workflow = CiRunsSql.registerWorkflow(
      sql,
      repoId,
      { path: reg.workflowPath, name: reg.workflowName },
      now,
    );
    const run = CiRunsSql.insertRun(
      sql,
      repoId,
      {
        workflowId: workflow.workflowId,
        title: d.body.pr?.title ?? reg.title ?? null,
        event: d.body.event,
        headOid: d.body.sha,
        headBranch,
        actor,
        triggeringActor: actor,
        status: "queued",
        pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
      },
      now,
    );
    const jobs = reg.jobs.map((j) => {
      const job = CiSql.insertCheck(
        sql,
        repoId,
        {
          kind: "job",
          headOid: d.body.sha,
          headBranch,
          name: j.name,
          creator: actor,
          status: "queued",
          conclusion: null,
          detailsUrl: null,
          externalId: null,
          startedAt: null,
          completedAt: null,
          output: null,
          job: {
            runId: run.runId,
            suiteId: run.suiteId,
            attempt: 1,
            key: j.key,
            needs: j.needs,
            perms: j.perms,
          },
        },
        now,
      );
      return { key: j.key, jobId: job.checkId };
    });
    CiDispatchSql.insertRegistration(
      sql,
      ref,
      reg.workflowPath,
      run.runId,
      now,
    );
    return {
      made: true,
      registered: {
        runId: run.runId,
        runNumber: run.runNumber,
        attempt: 1,
        jobs,
      },
    };
  });
}

/**
 * A re-run's registration, in registerRun's transaction: run `rerun.runId` starts its next attempt,
 * by the re-runner, with the jobs the runner planned. The jobs it runs are the asked ones and every
 * job that needs one (all of them when none were named), as the runner selects them; the rest carry
 * their last attempt's result over, since the runner doesn't run or report them.
 */
function registerRerun(
  context: Repo.Context,
  ref: Dispatch.Ref,
  rerun: Dispatch.Rerun,
  reg: Dispatch.RegisterBody,
  actor: Repo.Actor,
  now: number,
): { readonly made: boolean; readonly registered: Dispatch.Registered } {
  const { sql } = context;
  const repoId = context.entity.repoId;
  const run = CiRunsSql.selectRun(sql, repoId, rerun.runId);
  if (run === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no run " + String(rerun.runId) + " to re-run",
    });
  const selected = new Set(rerun.jobs ?? reg.jobs.map((j) => j.key));
  for (let grew = true; grew;) {
    grew = false;
    for (const j of reg.jobs)
      if (!selected.has(j.key) && j.needs.some((n) => selected.has(n))) {
        selected.add(j.key);
        grew = true;
      }
  }
  const before = new Map(
    CiRunsSql.selectJobs(sql, repoId, run.runId, run.attempt, 0, MAX_JOBS).map(
      (j) => [j.key ?? "", j],
    ),
  );
  const attempt = run.attempt + 1;
  CiRunsSql.startAttempt(sql, run.runId, attempt, actor, now);
  const jobs = reg.jobs.map((j) => {
    const last = selected.has(j.key) ? undefined : before.get(j.key);
    const job = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid: run.headOid,
        headBranch: run.headBranch,
        name: j.name,
        creator: actor,
        status: selected.has(j.key) ? "queued" : "completed",
        // A job the runner treats as done without its last result (new since) counts as it does.
        conclusion: selected.has(j.key)
          ? null
          : (last?.conclusion ?? "success"),
        detailsUrl: null,
        externalId: null,
        startedAt: last?.startedAt ?? null,
        completedAt: selected.has(j.key) ? null : (last?.completedAt ?? now),
        output: null,
        job: {
          runId: run.runId,
          suiteId: run.suiteId,
          attempt,
          key: j.key,
          needs: j.needs,
          perms: j.perms,
        },
      },
      now,
    );
    return { key: j.key, jobId: job.checkId };
  });
  CiDispatchSql.insertRegistration(sql, ref, reg.workflowPath, run.runId, now);
  return {
    made: true,
    registered: {
      runId: run.runId,
      runNumber: run.runNumber,
      attempt,
      jobs,
    },
  };
}

function retry(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
  now: number,
  error: string,
): void {
  CiDispatchSql.markRetry(sql, d, now + retryDelay(d.tries + 1), error);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export {
  DISPATCH_BATCH,
  DISPATCH_HORIZON_MS,
  retryDelay,
  dispatchFor,
  pullDispatchFor,
  recordDispatch as record,
  armDispatch as arm,
  sendDue,
  dispatchWorkflows as workflows,
  parseRegister,
  registerRun,
  MAX_JOBS,
};
