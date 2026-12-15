// CI's REST writes (docs/api/v3.md): a check run an app or agent reports, and a commit status.
// The Repo object records each on the caller's seal and decides who may (`checks:write`); rest
// turns GitHub's body into Repo's (ISO times into milliseconds) and shapes the answer with its
// creator's name.
//
// Each write: the repository (1), the Repo object (1), the creator's name (1). A check run's
// annotations: the repository (1), the Repo object's page (1). A workflow job: the repository (1), the
// Repo object's job (1). A running job's live log: the repository (1), the Repo object's live read
// (1), whose engine call (1) reads at most six parts.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import {
  artifactShape,
  annotationShape,
  checkRunShape,
  checkSuiteList,
  checkSuiteShape,
  jobShape,
  statusShape,
} from "@githost/github-shapes/ci";
import type { Shaping } from "@githost/github-shapes/people";
import type { Account } from "@githost/github-shapes/users";
import {
  deleteArtifact as repoDeleteArtifact,
  getArtifact as repoArtifact,
  listArtifacts as repoArtifacts,
  commitSuites,
  createCheck,
  createStatus,
  getSuite,
  getJob as repoJob,
  listCheckAnnotations,
  listChecks,
  liveLog,
} from "@githost/repo/ci-client";
import { branchTip } from "@githost/repo/refs-client";
import type * as Ci from "@githost/repo/ci";
import {
  count,
  invalid,
  oneOf,
  record,
  text,
  time,
  type Body,
} from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  keyOf,
  limitOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createCheckRun: 3,
  createStatus: 3,
  listCheckRunAnnotations: 2,
  listCheckRuns: 4,
  getJob: 2,
  getCheckSuite: 3,
  listCommitCheckSuites: 3,
  getJobLogsLive: 3,
  listArtifacts: 2,
  getArtifact: 2,
  deleteArtifact: 2,
} as const;

export type { Body } from "./body.ts";

const STATUSES = ["queued", "in_progress", "completed"] as const;
const CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
] as const;
const STATES = ["error", "failure", "pending", "success"] as const;
const LEVELS = ["notice", "warning", "failure"] as const;
/** Annotations one write carries at most (GitHub's 50 a request; Repo refuses more too). */
const MAX_ANNOTATIONS = 50;

/**
 * `output.annotations` in Repo's words: each field's type checked here under GitHub's name (422),
 * so what Repo refuses after (a length, a path) is only what it alone knows. Undefined when absent.
 */
function annotationsOf(output: Body): Ci.AnnotationWrite[] | undefined {
  const list = output["annotations"];
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list))
    throw invalid("output.annotations must be an array");
  if (list.length > MAX_ANNOTATIONS)
    throw invalid(
      "output.annotations has more than " +
        String(MAX_ANNOTATIONS) +
        "; add more with further updates",
    );
  return list.map((v: unknown, i): Ci.AnnotationWrite => {
    const at = "output.annotations[" + String(i) + "]";
    if (typeof v !== "object" || v === null || Array.isArray(v))
      throw invalid(at + " must be an object");
    // Each field under its full name, so a refusal says which annotation.
    const a: Body = Object.fromEntries(
      Object.entries(v).map(([k, x]) => [at + "." + k, x]),
    );
    const required = <T>(key: string, x: T | undefined): T => {
      if (x === undefined) throw invalid(at + "." + key + " is required");
      return x;
    };
    const startLine = required("start_line", count(a, at + ".start_line"));
    const endLine = required("end_line", count(a, at + ".end_line"));
    if (endLine < startLine)
      throw invalid(at + ".end_line is before start_line");
    return {
      path: required("path", text(a, at + ".path")),
      startLine,
      endLine,
      startColumn: count(a, at + ".start_column"),
      endColumn: count(a, at + ".end_column"),
      level: required(
        "annotation_level",
        oneOf(a, at + ".annotation_level", LEVELS),
      ),
      title: text(a, at + ".title"),
      message: required("message", text(a, at + ".message")),
      rawDetails: text(a, at + ".raw_details"),
    };
  });
}

/** A commit's full object id, as GitHub's `head_sha` and `:sha` name it. */
function oidOf(v: string | undefined, key: string): string {
  if (v === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v))
    throw invalid(key + " must be a full commit sha");
  return v;
}

/** The repository by name, or 404. 1 call. */
async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** The Shaping of `d`'s answers, with the name of the account (and agent's owner) that wrote it. */
async function shapingFor(
  deps: Deps,
  d: DirectoryRepo,
  creator: { readonly accountId: number; readonly ownerId: number | null },
): Promise<Shaping> {
  const names = await namesOf(
    deps,
    [],
    creator.ownerId === null
      ? [creator.accountId]
      : [creator.accountId, creator.ownerId],
  );
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * `POST /repos/:owner/:repo/check-runs {name, head_sha, status?, conclusion?, details_url?,
 * external_id?, started_at?, completed_at?, output?}`: a check run at a commit, its creator the
 * caller. `output.annotations` (at most 50) go on to Repo in its words, which stores them (up to
 * 1000 a check run, the rest counted). 3 calls.
 */
export async function createCheckRun(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const checkName = text(b, "name");
  if (checkName === undefined || checkName === "")
    throw invalid("name is required");
  const output = record(b, "output");
  if (b["actions"] !== undefined)
    throw invalid("actions aren't supported on a check run yet");
  const write: Ci.CheckWrite = {
    name: checkName,
    headOid: oidOf(text(b, "head_sha"), "head_sha"),
    status: oneOf(b, "status", STATUSES),
    conclusion: oneOf(b, "conclusion", CONCLUSIONS),
    detailsUrl: text(b, "details_url"),
    externalId: text(b, "external_id"),
    startedAt: time(b, "started_at"),
    completedAt: time(b, "completed_at"),
    output:
      output === undefined
        ? undefined
        : {
            title: text(output, "title"),
            summary: text(output, "summary"),
            text: text(output, "text"),
            annotations: annotationsOf(output),
          },
  };
  const d = await repoNamed(deps, owner, name);
  const c = await createCheck(deps.collab, d.id, write);
  return checkRunShape(await shapingFor(deps, d, c.creator), c);
}

/** GitHub's filters on a ref's check runs that aren't kept: refused rather than ignored. */
const UNKEPT_FILTERS = ["check_name", "status", "app_id"] as const;

/**
 * `GET /repos/:owner/:repo/commits/:ref/check-runs`: the newest check run of each name at a commit
 * (GitHub's `filter=latest`, its default), named by sha or by branch. A page of them in GitHub's
 * envelope; `total_count` is the commit's count, Repo's with the page, and a next page is the
 * Link header's. 4 calls:
 * the repository, a branch's tip, the runs, their creators' names.
 */
export async function listCheckRuns(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
  filters: Readonly<Record<string, string | undefined>>,
  q: PageQuery,
) {
  for (const f of UNKEPT_FILTERS)
    if (filters[f] !== undefined) throw invalid(f + " isn't supported yet");
  if (filters["filter"] !== undefined && filters["filter"] !== "latest")
    throw invalid("only filter=latest is supported");
  const limit = limitOf(q);
  const cursor = keyOf(q, "id");
  const d = await repoNamed(deps, owner, name);
  const oid = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref)
    ? ref
    : await branchTip(deps.collab, d.id, ref);
  if (oid === undefined) throw invalid("No commit found for SHA: " + ref);
  const page = await listChecks(deps.collab, d.id, oid, { cursor, limit });
  const names = await namesOf(
    deps,
    [],
    page.items.flatMap((c) =>
      c.creator.ownerId === null
        ? [c.creator.accountId]
        : [c.creator.accountId, c.creator.ownerId],
    ),
  );
  const s: Shaping = {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
  return {
    body: {
      total_count: page.total,
      check_runs: page.items.map((c) => checkRunShape(s, c)),
    },
    next: page.next === null ? null : cursorOf("id", page.next),
  };
}

/**
 * `GET /repos/:owner/:repo/check-runs/:check_run_id/annotations`: a check run's stored annotations
 * in the order they were made, GitHub's shape, Link's next on Repo's id. 404 for no such check
 * run. Calls: the repository (1), the Repo's page (1).
 */
export async function listCheckRunAnnotations(
  deps: Deps,
  owner: string,
  name: string,
  checkRunId: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof annotationShape>>> {
  const limit = limitOf(q);
  const after = idKeyOf(q);
  const id = Number(checkRunId);
  if (!/^[1-9]\d{0,15}$/.test(checkRunId) || !Number.isSafeInteger(id))
    throw notFound();
  const d = await repoNamed(deps, owner, name);
  const page = await listCheckAnnotations(deps.collab, d.id, id, {
    cursor: after === 0 ? undefined : String(after),
    limit,
  });
  const s = {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
  };
  const next = page.next === null ? NaN : Number(page.next);
  return {
    items: page.items.map((a) => annotationShape(s, page.headOid, a)),
    next: Number.isSafeInteger(next) ? cursorOf("id", next) : null,
    total: page.total,
  };
}

/** The shaping for check suites: their creators' names, one directory read. */
async function suiteShaping(
  deps: Deps,
  d: DirectoryRepo,
  suites: readonly Ci.SuiteVal[],
): Promise<Shaping> {
  const ids = new Set<number>();
  for (const x of suites) {
    ids.add(x.creator.accountId);
    if (x.creator.ownerId !== null) ids.add(x.creator.ownerId);
  }
  const names = await namesOf(deps, [], [...ids]);
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * `GET /repos/:owner/:repo/check-suites/:check_suite_id`: one check suite, its state from its newest
 * checks. Calls: directory repoByName (1), the Repo's suite (1; checks:read), its creator's name (1).
 */
export async function getCheckSuite(
  deps: Deps,
  owner: string,
  name: string,
  suiteId: string,
) {
  const id = Number(suiteId);
  if (!/^[1-9]\d{0,15}$/.test(suiteId) || !Number.isSafeInteger(id))
    throw notFound();
  const d = await repoNamed(deps, owner, name);
  const suite = await getSuite(deps.collab, d.id, id);
  return checkSuiteShape(await suiteShaping(deps, d, [suite]), suite);
}

/**
 * `GET /repos/:owner/:repo/commits/:sha/check-suites`: a commit's check suites (at most 100),
 * GitHub's {total_count, check_suites}. The commit is a full sha (a branch name is refused 422).
 * Calls: directory repoByName (1), the Repo's suites (1; checks:read), their creators' names (1).
 */
export async function listCommitCheckSuites(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
) {
  const oid = oidOf(sha, "ref");
  const d = await repoNamed(deps, owner, name);
  const suites = await commitSuites(deps.collab, d.id, oid);
  return checkSuiteList(
    await suiteShaping(deps, d, suites),
    suites.length,
    suites,
  );
}

/** A job's id as a path names it, else 404. */
function jobIdOf(jobId: string): number {
  const id = Number(jobId);
  if (!/^[1-9]\d{0,15}$/.test(jobId) || !Number.isSafeInteger(id))
    throw notFound();
  return id;
}

/**
 * `GET /repos/:owner/:repo/actions/jobs/:job_id`: a workflow run's job, GitHub's shape with ours
 * (`log`: complete, parts, live_url). Calls: directory repoByName (1), the Repo's job (1), which
 * decides who reads it (actions:read). 404 for a check run that isn't a workflow job.
 */
export async function getJob(
  deps: Deps,
  owner: string,
  name: string,
  jobId: string,
) {
  const id = jobIdOf(jobId);
  const d = await repoNamed(deps, owner, name);
  const job = await repoJob(deps.collab, d.id, id);
  if (job.kind !== "job") throw notFound();
  return jobShape({ origin: deps.origin, repo: d }, job);
}

/**
 * `GET /repos/:owner/:repo/actions/jobs/:job_id/logs/live?after=<part>`: ours, main's live page of a
 * running job's log, `{job_id, status, complete, parts, next, text}`: at most six parts from `after`,
 * then read on from `next` until `complete`. Calls: directory repoByName (1), the Repo's live read
 * (1), which makes one engine call (1). 422 for an `after` that isn't a part number; 410 expired.
 */
export async function getJobLogsLive(
  deps: Deps,
  owner: string,
  name: string,
  jobId: string,
  after: string | null,
) {
  const id = jobIdOf(jobId);
  const from = after === null || after === "" ? 0 : Number(after);
  if (
    after !== null &&
    after !== "" &&
    (!/^\d{1,6}$/.test(after) || !Number.isSafeInteger(from))
  )
    throw invalid("after must be a part number");
  const d = await repoNamed(deps, owner, name);
  const page = await liveLog(deps.collab, d.id, id, from);
  return {
    job_id: page.jobId,
    status: page.status,
    complete: page.complete,
    parts: page.parts,
    next: page.next,
    text: page.text,
  };
}

/**
 * `POST /repos/:owner/:repo/statuses/:sha {state, context?, description?, target_url?}`: a commit
 * status; the newest per context counts. 3 calls.
 */
export async function createCommitStatus(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
  b: Body,
) {
  const state = oneOf(b, "state", STATES);
  if (state === undefined) throw invalid("state is required");
  const create: Ci.StatusCreate = {
    state,
    context: text(b, "context"),
    description: text(b, "description"),
    targetUrl: text(b, "target_url"),
  };
  const oid = oidOf(sha, "sha");
  const d = await repoNamed(deps, owner, name);
  const x = await createStatus(deps.collab, d.id, oid, create);
  return statusShape(await shapingFor(deps, d, x.creator), x);
}

/** A path's id (an artifact's, a run's), else 404. */
function idOf(raw: string): number {
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw notFound();
  return Number(raw);
}

/** GitHub's `per_page` (30, at most 100) and `page` (1). */
function pagingOf(query: URLSearchParams): { perPage: number; page: number } {
  const perPage = Number(query.get("per_page") ?? 30);
  const page = Number(query.get("page") ?? 1);
  return {
    perPage: Number.isInteger(perPage)
      ? Math.min(Math.max(perPage, 1), 100)
      : 30,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/**
 * `GET /repos/:owner/:repo/actions/artifacts` and `…/actions/runs/:run_id/artifacts`
 * (`?name=&per_page=&page=`): ready and expired artifacts, newest first, `{total_count,
 * artifacts}`. Calls: directory repoByName (1), the Repo's page (1), which decides who reads it
 * (actions:read; a private repository's artifacts are no stranger's). The page is at most 100.
 */
export async function listArtifacts(
  deps: Deps,
  owner: string,
  name: string,
  runId: string | undefined,
  query: URLSearchParams,
) {
  const run = runId === undefined ? undefined : idOf(runId);
  const d = await repoNamed(deps, owner, name);
  const named = query.get("name");
  const page = await repoArtifacts(deps.collab, d.id, {
    runId: run,
    name: named === null || named === "" ? undefined : named,
    ...pagingOf(query),
  });
  const naming = { origin: deps.origin, repo: d };
  return {
    total_count: page.total,
    artifacts: page.artifacts.map((a) => artifactShape(naming, a)),
  };
}

/**
 * `GET /repos/:owner/:repo/actions/artifacts/:artifact_id`: one artifact, ready or expired. Calls:
 * directory repoByName (1), the Repo's (1; actions:read).
 */
export async function getArtifact(
  deps: Deps,
  owner: string,
  name: string,
  artifactId: string,
) {
  const id = idOf(artifactId);
  const d = await repoNamed(deps, owner, name);
  return artifactShape(
    { origin: deps.origin, repo: d },
    await repoArtifact(deps.collab, d.id, id),
  );
}

/**
 * `DELETE /repos/:owner/:repo/actions/artifacts/:artifact_id`: gone at once, its bytes deleted in
 * the Repo's queue. Calls: directory repoByName (1), the Repo's delete (1; actions:write).
 */
export async function deleteArtifact(
  deps: Deps,
  owner: string,
  name: string,
  artifactId: string,
): Promise<void> {
  const id = idOf(artifactId);
  const d = await repoNamed(deps, owner, name);
  await repoDeleteArtifact(deps.collab, d.id, id);
}
