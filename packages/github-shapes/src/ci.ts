// GitHub's Actions and checks JSON (docs/api/v3.md): workflows, runs, jobs, check runs and suites,
// commit statuses, their list envelopes and their webhook payloads, from Repo's own values (apps/repo's
// Ci types). Ported from the gateway's ci/shape.ts and the envelopes its ci/store.ts built. Our
// additions are extra fields only.
import { issueId, nodeId, type NodeType } from "./ids.ts";
import { repoHtmlUrl } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser } from "./users.ts";
import { repoApiUrl, type Shaping } from "./people.ts";
import {
  headCommitShape,
  statusCommitShape,
  type CommitFacts,
} from "./push.ts";

/** Repo's principal: ids only, resolved to an Account through `people`. */
export interface ActorFacts {
  readonly accountId: number;
}

export type CiStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "waiting"
  | "requested"
  | "pending";

export type CiConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure";

/** A workflow on, or why it is off: by hand, its repository idle for 60 days, or brought by a fork (GitHub's). */
export type WorkflowState =
  | "active"
  | "disabled_manually"
  | "disabled_inactivity"
  | "disabled_fork";

/** The parts of Repo's WorkflowVal the workflow shape reads. */
export interface WorkflowFacts {
  readonly workflowId: number;
  readonly path: string;
  readonly name: string;
  readonly state: WorkflowState;
  readonly canStart: boolean;
  readonly unsupportedEvents: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's RunVal the run shape reads. */
export interface RunFacts {
  readonly runId: number;
  readonly workflowId: number;
  readonly workflowPath: string;
  readonly workflowName: string;
  readonly runNumber: number;
  readonly attempt: number;
  readonly title: string | null;
  readonly event: string;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly actor: ActorFacts;
  readonly triggeringActor: ActorFacts;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly suiteId: number;
  readonly cancelRequested: boolean;
  readonly approved: { readonly by: ActorFacts; readonly at: number } | null;
  readonly noSecrets: string | null;
  readonly dispatch: {
    readonly state: "pending" | "sent" | "refused" | "failed";
    readonly tries: number;
    readonly nextAt: number | null;
    readonly error: string | null;
  } | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number;
}

/** One of a job's steps (Repo's Ci.Step). */
export interface StepFacts {
  readonly number: number;
  readonly name: string;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
}

/** The parts of Repo's CheckVal a job's shape reads (a check run of kind `job`). */
export interface JobFacts {
  readonly checkId: number;
  readonly runId: number | null;
  readonly attempt: number | null;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly name: string;
  /** The job's key in its workflow (`jobs.<key>`), and the keys it waits for. */
  readonly key: string | null;
  readonly needs: readonly string[];
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly steps: readonly StepFacts[];
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly log: "live" | "stored" | "expired" | "none";
  /** Live parts uploaded while it ran (GET …/logs/live pages them). */
  readonly logParts: number;
  readonly workflowName: string | null;
  readonly summaryBytes: number | null;
  readonly createdAt: number;
  /** Why it ended, when its steps didn't decide it: a name from the causes table. */
  readonly cause: string | null;
}

/** The parts of Repo's CheckVal the check run shape reads. */
export interface CheckRunFacts {
  readonly checkId: number;
  readonly kind: "job" | "check";
  readonly runId: number | null;
  readonly suiteId: number;
  readonly headOid: string;
  readonly name: string;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly creator: ActorFacts;
  readonly detailsUrl: string | null;
  readonly externalId: string | null;
  readonly output: {
    readonly title: string | null;
    readonly summary: string | null;
    readonly text: string | null;
    readonly annotations: number;
    readonly annotationsDropped: number;
  };
  /** When its annotations expired with the log; null while they haven't, or when it has none. */
  readonly annotationsExpiredAt: number | null;
  readonly workflowName: string | null;
  readonly runEvent: string | null;
  readonly createdAt: number;
}

/** The parts of Repo's SuiteVal the check suite shape reads. */
export interface CheckSuiteFacts {
  readonly suiteId: number;
  readonly headOid: string;
  readonly headBranch: string | null;
  readonly creator: ActorFacts;
  readonly runId: number | null;
  readonly status: CiStatus;
  readonly conclusion: CiConclusion | null;
  readonly checks: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's AnnotationVal the check run annotation shape reads. */
export interface AnnotationFacts {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number | null;
  readonly endColumn: number | null;
  readonly level: "notice" | "warning" | "failure";
  readonly title: string | null;
  readonly message: string;
  readonly rawDetails: string | null;
}

export type StatusState = "error" | "failure" | "pending" | "success";

/** The parts of Repo's StatusVal the commit status shape reads. */
export interface StatusFacts {
  readonly statusId: number;
  readonly oid: string;
  readonly context: string;
  readonly state: StatusState;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly creator: ActorFacts;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's CombinedStatus the combined status shape reads. */
export interface CombinedStatusFacts {
  readonly oid: string;
  readonly state: StatusState;
  readonly statuses: readonly StatusFacts[];
}

/**
 * GitHub Actions' app id, which githost's runner answers as: a workflow job's check run carries
 * it, and a required check with this app_id counts only those.
 */
export const RUNNER_APP_ID = 15368;

const ACTIONS_APP = {
  id: RUNNER_APP_ID,
  slug: "github-actions",
  name: "GitHub Actions",
  owner: null,
};

/** What a shape needs to name the repository's URLs and node ids: no people. */
type Naming = Pick<Shaping, "origin" | "repo">;

const apiOf = (s: Naming): string =>
  s.origin + "/api/v3/repos/" + s.repo.owner + "/" + s.repo.name;
const htmlOf = (s: Naming): string =>
  repoHtmlUrl(s.origin, s.repo.owner, s.repo.name);
const node = (s: Naming, type: NodeType, id: number): string =>
  nodeId(type, s.repo, id);
const person = (s: Shaping, a: ActorFacts) =>
  simpleUser(s.origin, s.people(a.accountId));

/** A ref's short name: `refs/heads/` or `refs/tags/` taken off. */
export const branchOf = (ref: string): string =>
  ref.startsWith("refs/heads/")
    ? ref.slice(11)
    : ref.startsWith("refs/tags/")
      ? ref.slice(10)
      : ref;

/** The minimal repository object CI's shapes carry, with the same id and node_id as GET /repos. */
export function ciRepository(s: Shaping) {
  return {
    id: s.repo.id,
    node_id: nodeId("Repository", s.repo),
    name: s.repo.name,
    full_name: s.repo.owner + "/" + s.repo.name,
    owner: { login: s.repo.owner },
    html_url: htmlOf(s),
    url: apiOf(s),
  };
}

/** An app's check run or suite names its creator as the app. */
function appOf(s: Shaping, isActions: boolean, creator: ActorFacts) {
  if (isActions) return ACTIONS_APP;
  const login = s.people(creator.accountId).login;
  return { id: 0, slug: login, name: login, owner: person(s, creator) };
}

const fileOf = (path: string): string => path.split("/").pop() ?? path;

export function workflowShape(s: Shaping, w: WorkflowFacts) {
  const html = htmlOf(s) + "/actions/workflows/" + fileOf(w.path);
  return {
    id: w.workflowId,
    node_id: node(s, "Workflow", w.workflowId),
    name: w.name,
    path: w.path,
    state: w.state,
    // Ours: GitHub starts every event it accepts.
    can_start: w.canStart,
    unsupported_events: w.unsupportedEvents,
    created_at: iso(w.createdAt),
    updated_at: iso(w.updatedAt),
    url: apiOf(s) + "/actions/workflows/" + w.workflowId,
    html_url: html,
    badge_url: html + "/badge.svg",
  };
}

/**
 * GitHub's display_title: the pull request's title or the head commit's subject when known, the
 * workflow's name otherwise.
 */
export const displayTitle = (
  r: Pick<RunFacts, "workflowName" | "title">,
): string => (r.title === null || r.title === "" ? r.workflowName : r.title);

export function runShape(s: Shaping, r: RunFacts) {
  const api = apiOf(s);
  const url = api + "/actions/runs/" + r.runId;
  return {
    id: r.runId,
    name: r.workflowName,
    node_id: node(s, "WorkflowRun", r.runId),
    head_branch: r.headBranch === null ? null : branchOf(r.headBranch),
    head_sha: r.headOid,
    path: r.workflowPath,
    display_title: displayTitle(r),
    run_number: r.runNumber,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    workflow_id: r.workflowId,
    check_suite_id: r.suiteId,
    check_suite_node_id: node(s, "CheckSuite", r.suiteId),
    url,
    html_url: htmlOf(s) + "/actions/runs/" + r.runId,
    pull_requests: [],
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
    actor: person(s, r.actor),
    run_attempt: r.attempt,
    run_started_at: iso(r.startedAt),
    triggering_actor: person(s, r.triggeringActor),
    jobs_url: url + "/jobs",
    logs_url: url + "/logs",
    check_suite_url: api + "/check-suites/" + r.suiteId,
    artifacts_url: url + "/artifacts",
    cancel_url: url + "/cancel",
    rerun_url: url + "/rerun",
    previous_attempt_url:
      r.attempt > 1 ? url + "/attempts/" + (r.attempt - 1) : null,
    workflow_url: api + "/actions/workflows/" + r.workflowId,
    repository: ciRepository(s),
    // Ours: a re-run or cancel has been asked for and the runner hasn't acted on it yet.
    cancel_requested: r.cancelRequested,
    // Ours: who approved this run that waited for approval (conclusion action_required), and when.
    approved_by:
      r.approved === null
        ? null
        : { login: s.people(r.approved.by.accountId).login },
    approved_at: iso(r.approved?.at),
    // Ours: why its jobs get no secrets and a read-only token; null when they have them.
    no_secrets: r.noSecrets,
    // Ours: the runner hasn't taken this run yet (down or starting); githost keeps trying.
    waiting_for_runner:
      r.dispatch !== null && r.dispatch.state === "pending"
        ? {
            tries: r.dispatch.tries,
            next_try_at: iso(r.dispatch.nextAt),
            last_error: r.dispatch.error,
          }
        : null,
  };
}

export function stepShape(x: StepFacts) {
  return {
    name: x.name,
    status: x.status,
    conclusion: x.conclusion,
    number: x.number,
    started_at: iso(x.startedAt),
    completed_at: iso(x.completedAt),
  };
}

export function jobShape(s: Naming, j: JobFacts) {
  const api = apiOf(s);
  const url = api + "/actions/jobs/" + j.checkId;
  return {
    id: j.checkId,
    run_id: j.runId,
    run_url: api + "/actions/runs/" + j.runId,
    run_attempt: j.attempt,
    node_id: node(s, "CheckRun", j.checkId),
    head_sha: j.headOid,
    head_branch: j.headBranch,
    url,
    html_url: htmlOf(s) + "/actions/runs/" + j.runId + "/job/" + j.checkId,
    status: j.status,
    conclusion: j.conclusion,
    created_at: iso(j.createdAt),
    started_at: iso(j.startedAt ?? j.createdAt),
    completed_at: iso(j.completedAt),
    name: j.name,
    steps: j.steps.map(stepShape),
    check_run_url: api + "/check-runs/" + j.checkId,
    labels: ["githost"],
    runner_id: null,
    runner_name: null,
    runner_group_id: null,
    runner_group_name: null,
    workflow_name: j.workflowName,
    // Ours: where the log is, whether it is whole yet (else read the live parts at live_url), and
    // how many live parts there are. Repo doesn't say when a log expired: that is null.
    logs_url: url + "/logs",
    log: {
      complete: j.log === "stored",
      parts: j.logParts,
      live_url: url + "/logs/live",
      expired_at: null,
    },
    // Ours: the job's key in the workflow and the keys it waits for.
    key: j.key,
    needs: j.needs,
    // Ours: when it was archived. Repo doesn't say.
    archived_at: null,
    // Ours: the job's step summary (markdown), or null if it wrote none.
    summary_url: j.summaryBytes === null ? null : url + "/summary",
    // Ours: why it ended when its steps didn't decide it (the causes table, MECHANISMS.md §7), else
    // null. The check run's output (check_run_url) says it in words.
    cause: j.cause,
  };
}

export function checkRunShape(s: Shaping, c: CheckRunFacts) {
  const api = apiOf(s);
  const isJob = c.kind === "job";
  const jobPage = htmlOf(s) + "/actions/runs/" + c.runId + "/job/" + c.checkId;
  return {
    id: c.checkId,
    head_sha: c.headOid,
    node_id: node(s, "CheckRun", c.checkId),
    external_id: c.externalId ?? (isJob ? String(c.checkId) : ""),
    url: api + "/check-runs/" + c.checkId,
    html_url: isJob ? jobPage : htmlOf(s) + "/runs/" + c.checkId,
    details_url: c.detailsUrl ?? (isJob ? jobPage : null),
    status: c.status,
    conclusion: c.conclusion,
    started_at: iso(c.startedAt ?? c.createdAt),
    completed_at: iso(c.completedAt),
    output: {
      title: c.output.title,
      summary: c.output.summary,
      text: c.output.text,
      // Every annotation reported, including those past the cap (counted, not stored).
      annotations_count: c.output.annotations + c.output.annotationsDropped,
      annotations_url: api + "/check-runs/" + c.checkId + "/annotations",
      // Ours: how many of them weren't stored.
      annotations_dropped: c.output.annotationsDropped,
      // Ours: when the annotations expired with the log.
      annotations_expired_at: iso(c.annotationsExpiredAt),
    },
    name: c.name,
    // Ours: when output.text moved to the archive. Repo doesn't say.
    archived_at: null,
    check_suite: { id: c.suiteId },
    app: appOf(s, isJob, c.creator),
    pull_requests: [],
    // Ours: who posted it (agents post their own check runs), and for jobs, the workflow run.
    creator: person(s, c.creator),
    workflow_run_id: c.runId,
    // Ours, for jobs: the workflow's name and the run's event.
    ...(isJob ? { workflow_name: c.workflowName, event: c.runEvent } : {}),
  };
}

export function checkSuiteShape(s: Shaping, c: CheckSuiteFacts) {
  const api = apiOf(s);
  const isRun = c.runId !== null;
  return {
    id: c.suiteId,
    node_id: node(s, "CheckSuite", c.suiteId),
    head_branch: c.headBranch === null ? null : branchOf(c.headBranch),
    head_sha: c.headOid,
    status: c.status,
    conclusion: c.conclusion,
    url: api + "/check-suites/" + c.suiteId,
    before: null,
    after: c.headOid,
    pull_requests: [],
    app: appOf(s, isRun, c.creator),
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
    rerequestable: isRun,
    runs_rerequestable: isRun,
    latest_check_runs_count: c.checks,
    check_runs_url: api + "/check-suites/" + c.suiteId + "/check-runs",
    repository: ciRepository(s),
    // Ours: the workflow run this suite is, if any.
    workflow_run_id: c.runId,
  };
}

/**
 * GitHub's check run annotation (GET …/check-runs/:id/annotations): `blob_href` links the file at
 * the check run's commit `headOid`.
 */
export function annotationShape(
  s: Pick<Shaping, "origin" | "repo">,
  headOid: string,
  a: AnnotationFacts,
) {
  return {
    path: a.path,
    blob_href:
      repoHtmlUrl(s.origin, s.repo.owner, s.repo.name) +
      "/blob/" +
      headOid +
      "/" +
      a.path.split("/").map(encodeURIComponent).join("/"),
    start_line: a.startLine,
    start_column: a.startColumn,
    end_line: a.endLine,
    end_column: a.endColumn,
    annotation_level: a.level,
    title: a.title,
    message: a.message,
    raw_details: a.rawDetails,
  };
}

export function statusShape(s: Shaping, x: StatusFacts) {
  return {
    url: apiOf(s) + "/statuses/" + x.oid,
    avatar_url: null,
    id: x.statusId,
    node_id: node(s, "StatusContext", x.statusId),
    state: x.state,
    description: x.description,
    target_url: x.targetUrl,
    context: x.context,
    created_at: iso(x.createdAt),
    updated_at: iso(x.updatedAt),
    creator: person(s, x.creator),
  };
}

/**
 * A commit's combined status. `total` counts every context's latest status, when `statuses` is one
 * page of them; by default, the statuses given.
 */
export function combinedStatusShape(
  s: Shaping,
  c: CombinedStatusFacts,
  total: number = c.statuses.length,
) {
  const commit = apiOf(s) + "/commits/" + c.oid;
  return {
    state: c.state,
    statuses: c.statuses.map((x) => statusShape(s, x)),
    sha: c.oid,
    total_count: total,
    repository: ciRepository(s),
    commit_url: commit,
    url: commit + "/status",
  };
}

// List envelopes: `total_count` counts the whole list, the items are one page of it.

export const workflowList = (
  s: Shaping,
  total: number,
  ws: readonly WorkflowFacts[],
) => ({ total_count: total, workflows: ws.map((w) => workflowShape(s, w)) });

export const runList = (
  s: Shaping,
  total: number,
  rs: readonly RunFacts[],
) => ({
  total_count: total,
  workflow_runs: rs.map((r) => runShape(s, r)),
});

export const jobList = (
  s: Shaping,
  total: number,
  js: readonly JobFacts[],
) => ({
  total_count: total,
  jobs: js.map((j) => jobShape(s, j)),
});

export const checkRunList = (
  s: Shaping,
  total: number,
  cs: readonly CheckRunFacts[],
) => ({ total_count: total, check_runs: cs.map((c) => checkRunShape(s, c)) });

export const checkSuiteList = (
  s: Shaping,
  total: number,
  cs: readonly CheckSuiteFacts[],
) => ({
  total_count: total,
  check_suites: cs.map((c) => checkSuiteShape(s, c)),
});

// Webhook payloads (the event-specific part: webhooks.ts adds action, repository and sender). They
// say more of the commit than the REST shapes do: GitHub's carry it, and the open pull requests at it.

/** An open pull request of this repository's own branch whose head is the commit. */
export interface PullAtFacts {
  readonly number: number;
  readonly head: { readonly ref: string; readonly oid: string };
  readonly base: { readonly ref: string; readonly oid: string };
}

/** The commit a run, suite or check is of: itself (null: it couldn't be read), and its pulls. */
export interface AtCommitFacts {
  readonly commit: CommitFacts | null;
  readonly pulls: readonly PullAtFacts[];
}

function pullsAt(s: Shaping, pulls: readonly PullAtFacts[]) {
  const url = repoApiUrl(s.origin, s.repo);
  const side = (b: PullAtFacts["head"]) => ({
    ref: branchOf(b.ref),
    sha: b.oid,
    repo: { id: s.repo.id, url, name: s.repo.name },
  });
  return pulls.map((p) => ({
    url: url + "/pulls/" + p.number,
    id: issueId(s.repo.id, p.number),
    number: p.number,
    head: side(p.head),
    base: side(p.base),
  }));
}

const commitAt = (s: Shaping, at: AtCommitFacts) =>
  at.commit === null ? null : headCommitShape(s, at.commit);

/** `workflow_run`: the run and its workflow. */
export const workflowRunPayload = (
  s: Shaping,
  r: RunFacts,
  w: WorkflowFacts | null,
  at: AtCommitFacts,
) => ({
  workflow_run: {
    ...runShape(s, r),
    pull_requests: pullsAt(s, at.pulls),
    head_commit: commitAt(s, at),
    head_repository: ciRepository(s),
  },
  workflow: w === null ? null : workflowShape(s, w),
});

/** `workflow_job`. */
export const workflowJobPayload = (s: Shaping, j: JobFacts) => ({
  workflow_job: jobShape(s, j),
});

/** `check_run`, with its whole suite when there is one. */
export const checkRunPayload = (
  s: Shaping,
  c: CheckRunFacts,
  suite: CheckSuiteFacts | null,
  pulls: readonly PullAtFacts[],
) => {
  const pull_requests = pullsAt(s, pulls);
  return {
    check_run: {
      ...checkRunShape(s, c),
      pull_requests,
      check_suite:
        suite === null
          ? { id: c.suiteId }
          : { ...checkSuiteShape(s, suite), pull_requests },
    },
  };
};

/** `check_suite`. */
export const checkSuitePayload = (
  s: Shaping,
  c: CheckSuiteFacts,
  at: AtCommitFacts,
) => ({
  check_suite: {
    ...checkSuiteShape(s, c),
    pull_requests: pullsAt(s, at.pulls),
    head_commit: commitAt(s, at),
  },
});

/**
 * `status`: the status's fields at the top level, with its commit, the branches whose tip it is
 * and the repository's full name.
 */
export const statusPayload = (
  s: Shaping,
  x: StatusFacts,
  commit: CommitFacts | null,
  branches: readonly { readonly name: string; readonly protected: boolean }[],
) => ({
  sha: x.oid,
  ...statusShape(s, x),
  name: s.repo.owner + "/" + s.repo.name,
  commit: commit === null ? null : statusCommitShape(s, commit),
  branches: branches.map((b) => ({
    name: branchOf(b.name),
    commit: { sha: x.oid, url: apiOf(s) + "/commits/" + x.oid },
    protected: b.protected,
  })),
});

/** What an artifact's shape needs: GitHub's fields, in our words. */
export interface ArtifactFacts {
  readonly artifactId: number;
  readonly runId: number;
  readonly name: string;
  readonly bytes: number;
  readonly digest: string | null;
  readonly state: "uploading" | "ready" | "expired";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly headOid: string | null;
  readonly headBranch: string | null;
}

/** GitHub's artifact. */
export function artifactShape(s: Naming, a: ArtifactFacts) {
  const url = apiOf(s) + "/actions/artifacts/" + String(a.artifactId);
  return {
    id: a.artifactId,
    node_id: node(s, "Artifact", a.artifactId),
    name: a.name,
    size_in_bytes: a.bytes,
    url,
    archive_download_url: url + "/zip",
    expired: a.state === "expired",
    digest: a.digest,
    created_at: new Date(a.createdAt).toISOString(),
    updated_at: new Date(a.updatedAt).toISOString(),
    expires_at: new Date(a.expiresAt).toISOString(),
    workflow_run: {
      id: a.runId,
      repository_id: s.repo.id,
      head_repository_id: s.repo.id,
      head_branch: a.headBranch,
      head_sha: a.headOid,
    },
  };
}
