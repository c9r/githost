// REST v3's CI writes and branch protection (docs/api/v3.md): a check run, a commit status, and a
// branch's protection rule, each one @githost/rest function on the caller's seal; the Repo object
// decides who may. api checks only that a write has a caller, and adds GitHub's status codes. And
// the repository's CI log retention, read and set on the Repo object (ci-client) the same way.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { credentialed } from "@githost/rest/names";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  enableWorkflow,
  getRetention,
  liveLog,
  setRetention,
  workflowDispatch,
} from "@githost/repo/ci-client";
import {
  downloadArtifact,
  downloadJobSummary,
  downloadJobLog,
  downloadRunLogs,
  runLogsFilename,
} from "@githost/repo/ci-service-client";
import * as Actions from "@githost/rest/actions";
import * as Ci from "@githost/rest/ci";
import type { Deps } from "@githost/rest/deps";
import * as Branches from "@githost/rest/branches";
import * as Protection from "@githost/rest/protection";
import * as SecretScanning from "@githost/rest/secret-scanning";
import {
  json,
  linkedResponse,
  pageQueryOf,
  pageResponse,
} from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

/** A write's deps and body: 401 for a stranger, before the body is read. */
async function writing(
  call: RestCall,
): Promise<{ readonly deps: Deps; readonly body: Ci.Body }> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  return { deps, body: await bodyOf(call.request) };
}

/** @route POST /api/v3/repos/:owner/:repo/check-runs */
async function postCheckRun(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const c = await Ci.createCheckRun(deps, owner, name, body);
  return json(c, 201, { Location: c.url });
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/check-runs */
async function getCheckRuns(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  const page = await Ci.listCheckRuns(
    deps,
    owner,
    name,
    ref,
    {
      check_name: p.get("check_name") ?? undefined,
      status: p.get("status") ?? undefined,
      app_id: p.get("app_id") ?? undefined,
      filter: p.get("filter") ?? undefined,
      sort: p.get("sort") ?? undefined,
    },
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/check-runs/:check_run_id/annotations */
async function getCheckRunAnnotations(
  call: RestCall,
  owner: string,
  name: string,
  checkRunId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Ci.listCheckRunAnnotations(
    deps,
    owner,
    name,
    checkRunId,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/check-suites/:check_suite_id */
async function getCheckSuite(
  call: RestCall,
  owner: string,
  name: string,
  suiteId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.getCheckSuite(deps, owner, name, suiteId));
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/check-suites */
async function getCommitCheckSuites(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.listCommitCheckSuites(deps, owner, name, ref));
}

/** @route GET /api/v3/repos/:owner/:repo/actions/jobs/:job_id */
async function getJob(
  call: RestCall,
  owner: string,
  name: string,
  jobId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.getJob(deps, owner, name, jobId));
}

/** @route GET /api/v3/repos/:owner/:repo/actions/jobs/:job_id/logs/live */
async function getJobLogsLive(
  call: RestCall,
  owner: string,
  name: string,
  jobId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Ci.getJobLogsLive(
      deps,
      owner,
      name,
      jobId,
      call.url.searchParams.get("after"),
    ),
  );
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/jobs/:job_id/summary
 *
 * What the job wrote to GITHUB_STEP_SUMMARY (ours), markdown of at most 1 MiB, piped from
 * RepoService: the directory's row (1), then RepoService (1), whose Repo decides who reads it
 * (actions:read). 404 when it wrote none.
 */
async function getJobSummary(
  call: RestCall,
  owner: string,
  name: string,
  jobId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  if (!/^[1-9]\d{0,15}$/.test(jobId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const repo = await repoNamed(deps, owner, name);
  const summary = await downloadJobSummary(
    { RepoService: call.env.RepoService, token: deps.collab.token },
    repo.id,
    Number(jobId),
  );
  return new Response(summary.body, {
    status: 200,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Length": String(summary.size),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

/** @route POST /api/v3/repos/:owner/:repo/statuses/:sha */
async function postStatus(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Ci.createCommitStatus(deps, owner, name, sha, body), 201);
}

/** A job's log as it's answered: plain text, never sniffed into anything that renders. */
const LOG_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "private, no-store",
} as const;

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/jobs/:job_id/logs
 *
 * A job's whole log as plain text, piped from RepoService with its Content-Length and never
 * buffered. GitHub answers a redirect to a download URL; here the bytes come at once, which every
 * client that follows the redirect reads the same. The directory's row (1), then RepoService (1),
 * whose Repo decides who reads it (actions:read): 404 no such repository, job or log, 410 expired.
 * A job still running has no whole log yet: its first live page instead, from the Repo (1, whose
 * engine read is its own), marked incomplete, with a Link on to the rest.
 */
async function getJobLogs(
  call: RestCall,
  owner: string,
  name: string,
  jobId: string,
): Promise<Response> {
  const deps = await depsOf(call);
  if (!/^[1-9]\d{0,15}$/.test(jobId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  let log;
  try {
    log = await downloadJobLog(
      { RepoService: call.env.RepoService, token: deps.collab.token },
      repo.id,
      Number(jobId),
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
    // No whole log: a running job's first page, or (no such job) the Repo's 404 again.
    const page = await liveLog(deps.collab, repo.id, Number(jobId), 0);
    const more = new URL(call.url.pathname + "/live", deps.origin);
    more.searchParams.set("after", String(page.next));
    return new Response(page.text, {
      status: 200,
      headers: {
        ...LOG_HEADERS,
        "x-githost-log-complete": String(page.complete),
        ...(page.complete ? {} : { Link: "<" + more.href + '>; rel="next"' }),
      },
    });
  }
  return new Response(log.body, {
    status: 200,
    headers: {
      ...LOG_HEADERS,
      "Content-Length": String(log.size),
      "x-githost-log-complete": "true",
    },
  });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/logs
 * @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/attempts/:attempt_number/logs
 *
 * A run attempt's logs as one ZIP (`attempt` undefined: the latest's), as GitHub answers it: a
 * 302 to a download URL valid a minute where RepoService presigns one, else the ZIP itself, piped
 * with its length and never buffered, which a client that follows the redirect reads the same. A
 * 202 with Retry-After while another download builds it, the first download's wait. The
 * directory's row (1), then RepoService (1), whose Repo decides who reads it (actions:read): 404
 * no such repository, run or attempt, or one not complete; 410 expired.
 */
async function getRunLogs(
  call: RestCall,
  owner: string,
  name: string,
  runId: string,
  attempt: string | undefined,
): Promise<Response> {
  const deps = await depsOf(call);
  const notFound = () =>
    new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  if (
    !/^[1-9]\d{0,15}$/.test(runId) ||
    (attempt !== undefined && !/^[1-9]\d{0,5}$/.test(attempt))
  )
    throw notFound();
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const logs = await downloadRunLogs(
    { RepoService: call.env.RepoService, token: deps.collab.token },
    repo.id,
    Number(runId),
    attempt === undefined ? undefined : Number(attempt),
  );
  switch (logs.kind) {
    case "redirect":
      return new Response(null, {
        status: 302,
        headers: { Location: logs.url, "Cache-Control": "no-store" },
      });
    case "building":
      return json(
        { message: "The run's logs are being prepared; try again shortly" },
        202,
        { "Retry-After": String(logs.retryAfter) },
      );
    case "zip":
      return new Response(logs.body, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Length": String(logs.size),
          "Content-Disposition":
            "attachment; filename=" + runLogsFilename(Number(runId)),
          "Cache-Control": "private, no-store",
        },
      });
  }
}

/** The repository by name, or 404. 1 call. */
async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<{ readonly id: number }> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return repo;
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/permissions/artifact-and-log-retention
 *
 * GitHub's `{days, maximum_allowed_days}`: how long the repository keeps CI logs, as its Repo holds
 * it (an admin's to read). The directory's row (1), then the Repo (1).
 */
async function getLogRetention(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const repo = await repoNamed(deps, owner, name);
  const r = await getRetention(deps.collab, repo.id);
  return json({ days: r.days, maximum_allowed_days: r.maxDays });
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/actions/permissions/artifact-and-log-retention
 *
 * `{days}`, 1 to the repository's maximum (422 otherwise, as GitHub's): set on the Repo (an
 * admin's), which applies it to the logs already kept. 204, as GitHub's. The directory's row (1),
 * then the Repo (1).
 */
async function putLogRetention(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const days = body["days"];
  if (typeof days !== "number" || !Number.isSafeInteger(days))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "days must be a whole number of days",
    });
  const repo = await repoNamed(deps, owner, name);
  await setRetention(deps.collab, repo.id, { days });
  return new Response(null, { status: 204 });
}

/** GitHub's `page` (1-based) and `per_page` (30; a larger one is its most, 100): 422 otherwise. */
function branchPageOf(url: URL): { page: number; perPage: number } {
  const p = url.searchParams;
  const whole = (key: string, fallback: number): number => {
    const raw = p.get(key);
    const n = raw === null || raw === "" ? fallback : Number(raw);
    if (!Number.isSafeInteger(n) || n < 1)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: key + " must be a positive whole number",
      });
    return n;
  };
  return {
    page: whole("page", 1),
    perPage: Math.min(whole("per_page", 30), 100),
  };
}

/** @route GET /api/v3/repos/:owner/:repo/branches */
async function listBranches(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { page, perPage } = branchPageOf(call.url);
  const want = call.url.searchParams.get("protected");
  const deps = await depsOf(call, READ_METER);
  const answer = await Branches.listBranchesOf(deps, owner, name, {
    page,
    perPage,
    protected: want === "true" ? true : want === "false" ? false : null,
  });
  if (!answer.more) return json(answer.items);
  const next = new URL(call.url.pathname + call.url.search, deps.origin);
  next.searchParams.set("page", String(page + 1));
  return json(answer.items, 200, {
    Link: "<" + next.toString() + '>; rel="next"',
  });
}

/** @route GET /api/v3/repos/:owner/:repo/branches/*branch */
async function getBranch(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  return json(
    await Branches.getBranch(
      await depsOf(call, READ_METER),
      owner,
      name,
      branch,
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/rules/branches/*branch */
async function getBranchRules(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  return json(
    await Branches.branchRules(
      await depsOf(call, READ_METER),
      owner,
      name,
      branch,
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/rulesets */
async function listRulesets(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  return json(
    await Branches.listRulesets(await depsOf(call, READ_METER), owner, name),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/rulesets/:ruleset_id */
async function getRuleset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = /^\d{1,10}$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(n))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return json(
    await Branches.getRuleset(await depsOf(call, READ_METER), owner, name, n),
  );
}

/** A ruleset id from the path: GitHub's are integers; anything else is no ruleset (404). */
function rulesetIdOf(id: string): number {
  const n = /^\d{1,10}$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(n))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

/** @route POST /api/v3/repos/:owner/:repo/rulesets */
async function createRuleset(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Branches.createRuleset(deps, owner, name, body), 201);
}

/** @route PUT /api/v3/repos/:owner/:repo/rulesets/:ruleset_id */
async function updateRuleset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = rulesetIdOf(id);
  const { deps, body } = await writing(call);
  return json(await Branches.updateRuleset(deps, owner, name, n, body));
}

/** @route DELETE /api/v3/repos/:owner/:repo/rulesets/:ruleset_id */
async function deleteRuleset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = rulesetIdOf(id);
  const { deps } = await writing(call);
  await Branches.deleteRuleset(deps, owner, name, n);
  return new Response(null, { status: 204 });
}

/**
 * @route POST /api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/dispatches
 *
 * `{ref, inputs?}`: run a workflow by its `workflow_dispatch` trigger (actions:write, the Repo's
 * check). The workflow is its id, its file name or its path; the ref a branch or a tag, never a sha;
 * at most 25 inputs, 65,535 bytes as JSON (422 otherwise, as main's and GitHub's). 204, as GitHub's.
 * The directory's row (1), then the Repo (1).
 */
async function postWorkflowDispatch(
  call: RestCall,
  owner: string,
  name: string,
  workflow: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const ref = body["ref"];
  if (typeof ref !== "string" || ref === "") throw invalid("ref is required");
  const raw: unknown = body["inputs"] ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalid("inputs must be an object");
  const inputs: { [key: string]: string | number | boolean } = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      typeof v !== "string" &&
      typeof v !== "number" &&
      typeof v !== "boolean"
    )
      throw invalid("input " + k + " must be a string, a number or a boolean");
    inputs[k] = v;
  }
  if (Object.keys(inputs).length > 25) throw invalid("at most 25 inputs");
  if (JSON.stringify(inputs).length > 65_535) throw invalid("inputs too large");
  const repo = await repoNamed(deps, owner, name);
  await workflowDispatch(deps.collab, repo.id, { workflow, ref, inputs });
  return new Response(null, { status: 204 });
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/enable
 * @route PUT /api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/disable
 *
 * 204, as GitHub's; 401 for a stranger. The directory's row (1), then the Repo (1; actions:write).
 */
async function putWorkflowEnabled(
  call: RestCall,
  owner: string,
  name: string,
  workflow: string,
  enabled: boolean,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const repo = await repoNamed(deps, owner, name);
  await enableWorkflow(deps.collab, repo.id, { workflow, enabled });
  return new Response(null, { status: 204 });
}

/** A 422 for a body GitHub's validation refuses. */
function invalid(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** @route PUT /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function putProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Protection.putProtection(deps, owner, name, branch, body));
}

/** @route GET /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function getProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  return json(
    await Protection.getProtection(
      await depsOf(call, READ_METER),
      owner,
      name,
      branch,
    ),
  );
}

/** @route POST /api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses */
async function createPushProtectionBypass(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(
    await SecretScanning.createPushProtectionBypass(deps, owner, name, body),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function deleteProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  await Protection.deleteProtection(deps, owner, name, branch);
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/artifacts
 * @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/artifacts
 */
async function listArtifacts(
  call: RestCall,
  owner: string,
  name: string,
  runId: string | undefined,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const url = new URL(call.request.url);
  return json(
    await Ci.listArtifacts(deps, owner, name, runId, url.searchParams),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id */
async function getArtifact(
  call: RestCall,
  owner: string,
  name: string,
  artifactId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.getArtifact(deps, owner, name, artifactId));
}

/** @route DELETE /api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id */
async function deleteArtifact(
  call: RestCall,
  owner: string,
  name: string,
  artifactId: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  await Ci.deleteArtifact(deps, owner, name, artifactId);
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id/:archive_format
 *
 * The artifact's ZIP (`zip` the only format, else 404), streamed with its length: the directory's
 * row (1), then RepoService (1), which checks actions:read at the Repo and gets it from R2. 410
 * once expired.
 */
async function getArtifactZip(
  call: RestCall,
  owner: string,
  name: string,
  artifactId: string,
  format: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  if (format !== "zip" || !/^[1-9]\d{0,15}$/.test(artifactId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const repo = await repoNamed(deps, owner, name);
  const zip = await downloadArtifact(
    { RepoService: call.env.RepoService, token: deps.collab.token },
    repo.id,
    Number(artifactId),
  );
  const headers = new Headers({
    "Content-Type": "application/zip",
    "Cache-Control": "private, no-store",
  });
  for (const h of ["Content-Length", "Content-Disposition"]) {
    const v = zip.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  return new Response(zip.body, { status: 200, headers });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/workflows */
async function listWorkflows(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Actions.listWorkflows(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/actions/workflows/:workflow_id */
async function getWorkflow(
  call: RestCall,
  owner: string,
  name: string,
  workflowId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Actions.getWorkflow(deps, owner, name, workflowId));
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/runs
 * @route GET /api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/runs
 */
async function listRuns(
  call: RestCall,
  owner: string,
  name: string,
  workflow: string | undefined,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  const one = (k: string): string | undefined => {
    const v = p.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const page = await Actions.listRuns(
    deps,
    owner,
    name,
    workflow,
    {
      actor: one("actor"),
      branch: one("branch"),
      event: one("event"),
      status: one("status"),
      head_sha: one("head_sha"),
    },
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id */
async function getRun(
  call: RestCall,
  owner: string,
  name: string,
  runId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Actions.getRun(deps, owner, name, runId));
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/jobs
 * @route GET /api/v3/repos/:owner/:repo/actions/runs/:run_id/attempts/:attempt_number/jobs
 */
async function listRunJobs(
  call: RestCall,
  owner: string,
  name: string,
  runId: string,
  attempt: string | undefined,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Actions.listRunJobs(
    deps,
    owner,
    name,
    runId,
    attempt,
    call.url.searchParams.get("filter") ?? undefined,
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/actions/runs/:run_id/rerun
 * @route POST /api/v3/repos/:owner/:repo/actions/runs/:run_id/rerun-failed-jobs
 * @route POST /api/v3/repos/:owner/:repo/actions/runs/:run_id/cancel
 * @route POST /api/v3/repos/:owner/:repo/actions/runs/:run_id/approve
 *
 * GitHub's answers: 201 {} for a re-run or an approval, 202 {} for a cancel.
 */
async function postRunAction(
  call: RestCall,
  owner: string,
  name: string,
  runId: string,
  action: "rerun" | "rerun-failed-jobs" | "cancel" | "approve",
): Promise<Response> {
  const { deps } = await writing(call);
  if (action === "cancel") {
    await Actions.cancelRun(deps, owner, name, runId);
    return json({}, 202);
  }
  if (action === "approve") await Actions.approveRun(deps, owner, name, runId);
  else
    await Actions.rerunRun(
      deps,
      owner,
      name,
      runId,
      action === "rerun-failed-jobs",
    );
  return json({}, 201);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/actions/jobs/:job_id/rerun
 *
 * GitHub's answer: 201 {}. Its `enable_debug_logging` is read by no runner here, so it's ignored.
 */
async function postJobRerun(
  call: RestCall,
  owner: string,
  name: string,
  jobId: string,
): Promise<Response> {
  const { deps } = await writing(call);
  await Actions.rerunJob(deps, owner, name, jobId);
  return json({}, 201);
}

/** @route GET /api/v3/repos/:owner/:repo/check-runs/:check_run_id */
async function getCheckRun(
  call: RestCall,
  owner: string,
  name: string,
  checkRunId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.getCheckRun(deps, owner, name, checkRunId));
}

/** @route PATCH /api/v3/repos/:owner/:repo/check-runs/:check_run_id */
async function patchCheckRun(
  call: RestCall,
  owner: string,
  name: string,
  checkRunId: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Ci.updateCheckRun(deps, owner, name, checkRunId, body));
}

/** @route GET /api/v3/repos/:owner/:repo/check-suites/:check_suite_id/check-runs */
async function getSuiteCheckRuns(
  call: RestCall,
  owner: string,
  name: string,
  suiteId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  const page = await Ci.listSuiteCheckRuns(
    deps,
    owner,
    name,
    suiteId,
    {
      check_name: p.get("check_name") ?? undefined,
      status: p.get("status") ?? undefined,
      app_id: p.get("app_id") ?? undefined,
      filter: p.get("filter") ?? undefined,
    },
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/check-annotations */
async function getCommitAnnotations(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const path = call.url.searchParams.get("path");
  return json(
    await Ci.listCommitAnnotations(
      deps,
      owner,
      name,
      ref,
      path === null || path === "" ? undefined : path,
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/status */
async function getCombinedStatus(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Ci.getCombinedStatus(deps, owner, name, ref));
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/statuses */
async function getCommitStatuses(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Ci.listCommitStatuses(
    deps,
    owner,
    name,
    ref,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/commits/:ref/rollup */
async function getRollup(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Ci.getRollup(
    deps,
    owner,
    name,
    ref,
    pageQueryOf(call.url),
  );
  return linkedResponse(deps.origin, call.url, page.body, page.next);
}

/** @route GET /api/v3/repos/:owner/:repo/actions/commit-states */
async function getCommitStates(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Ci.commitStates(
      deps,
      owner,
      name,
      call.url.searchParams.getAll("sha"),
    ),
  );
}

export {
  createRuleset,
  updateRuleset,
  deleteRuleset,
  putWorkflowEnabled,
  getCheckRun,
  getCombinedStatus,
  getCommitAnnotations,
  getCommitStates,
  getCommitStatuses,
  getRollup,
  getSuiteCheckRuns,
  patchCheckRun,
  getRun,
  getWorkflow,
  listRunJobs,
  listRuns,
  listWorkflows,
  postRunAction,
  postJobRerun,
  getBranch,
  getBranchRules,
  getRuleset,
  listBranches,
  listRulesets,
  deleteArtifact,
  getArtifact,
  getArtifactZip,
  listArtifacts,
  getLogRetention,
  putLogRetention,
  getRunLogs,
  getCheckSuite,
  getCommitCheckSuites,
  getJob,
  getJobLogs,
  getJobLogsLive,
  getJobSummary,
  deleteProtection,
  createPushProtectionBypass,
  getCheckRuns,
  getProtection,
  getCheckRunAnnotations,
  postCheckRun,
  postStatus,
  postWorkflowDispatch,
  putProtection,
};
