// GitHub v3 JSON shapes for CI rows (snake_case, ISO 8601 times without milliseconds). Used by
// the API (responses) and the store (event payloads), so both say the same thing.

import { repoHtmlUrl } from "../accounts/names";
import { nodeId as gqlNodeId, type NodeType } from "../api/graphql/ids";

export type RunRow = {
  id: number;
  workflow_id: number;
  workflow_path: string;
  workflow_name: string;
  run_number: number;
  attempt: number;
  dispatch_id: string;
  /** The PR's title (pull_request) or the head commit's subject (push), when known. */
  title: string | null;
  event: string;
  sha: string;
  ref: string;
  actor: string;
  actor_type: string;
  triggering_actor: string;
  triggering_actor_type: string;
  status: string;
  conclusion: string | null;
  suite_id: number;
  cancel_requested: number;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
  run_started_at: number;
  /** From the LEFT JOIN on the run's dispatch: null when it has none. */
  dispatch_state: string | null;
  dispatch_tries: number | null;
  dispatch_next_at: number | null;
  dispatch_error: string | null;
};

export type CheckRow = {
  id: number;
  kind: "job" | "check";
  run_id: number | null;
  attempt: number | null;
  job_key: string | null;
  needs: string | null;
  suite_id: number;
  head_sha: string;
  head_branch: string | null;
  name: string;
  status: string;
  conclusion: string | null;
  steps: string | null;
  started_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
  creator: string;
  creator_type: string;
  /** An agent creator's owner and its type, when CI kept them (ci/6). */
  creator_owner?: string | null;
  creator_owner_type?: string | null;
  details_url: string | null;
  external_id: string | null;
  output: string | null;
  log_job: number | null;
  log_parts: number;
  log_stored: number;
  /** Annotations stored, and those counted past the cap (ci/annotations.ts). */
  ann_stored: number;
  ann_dropped: number;
  /** When its log and annotations expired (ci/retention.ts), or null. */
  expired_at: number | null;
  /** When its output.text and steps moved to R2 (ci/retention.ts), or null. */
  archived_at: number | null;
  /** Joined from the run, for jobs: null for a check run an agent posted. */
  workflow_name: string | null;
  /** Joined from the run, for jobs: the event that triggered it. */
  run_event: string | null;
  /** Joined from ci_summaries: the job's GITHUB_STEP_SUMMARY, if it wrote one. */
  summary_bytes: number | null;
};

export interface SuiteRow {
  id: number;
  head_sha: string;
  head_branch: string | null;
  creator: string;
  creator_type: string;
  run_id: number | null;
  status: string;
  conclusion: string | null;
  checks: number;
  created_at: number;
  updated_at: number;
}

export type StatusRow = {
  id: number;
  sha: string;
  context: string;
  state: string;
  description: string | null;
  target_url: string | null;
  creator: string;
  creator_type: string;
  /** An agent creator's owner and its type, when CI kept them (ci/6). */
  creator_owner?: string | null;
  creator_owner_type?: string | null;
  created_at: number;
  updated_at: number;
};

export type WorkflowRow = {
  id: number;
  path: string;
  name: string;
  created_at: number;
  updated_at: number;
};

/** Where URLs point: the API base for the repository, and its page in the UI. */
export interface Base {
  api: string; // <origin>/api/v3/repos/<owner>/<name>
  html: string; // <origin>/<owner>/<name>
  full: string; // owner/name
  id: number; // the repository's id, as GET /repos/:owner/:repo answers it
}

/** `owner/name`'s two halves. CI only ever names repositories in full, so one without its slash is a bug. */
function halves(full: string): { owner: string; name: string } {
  const [owner, name] = full.split("/");
  if (owner === undefined || name === undefined)
    throw new Error(`not an owner/name: ${full}`);
  return { owner, name };
}

export function baseFor(origin: string, full: string, id: number): Base {
  const o = origin.replace(/\/+$/, "");
  const { owner, name } = halves(full);
  // The page: the same helper as every other html_url (/<owner>/<name>, web's routes since the URL move).
  return {
    api: `${o}/api/v3/repos/${full}`,
    html: repoHtmlUrl(o, { owner, name }),
    full,
    id,
  };
}

/** The repository object CI's shapes carry: GitHub's minimal one, with the same id and node_id as GET /repos. */
export const repository = (b: Base) => ({
  id: b.id,
  node_id: gqlNodeId("Repository", nodeRepo(b)),
  name: b.full.split("/")[1],
  full_name: b.full,
  owner: { login: b.full.split("/")[0] },
  html_url: b.html,
  url: b.api,
});

export const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** An opaque id, for kinds GraphQL doesn't have (artifacts). */
export const nodeId = (kind: string, id: number) =>
  btoa(`${kind}:${id}`).replace(/=+$/, "");

/** The repository as GraphQL's ids name it (api/graphql/ids.ts). */
const nodeRepo = (b: Base) => ({ id: b.id, ...halves(b.full) });
/** The node id GraphQL gives the object (api/graphql/ids.ts): REST's node_id is the same. */
const ciNode = (b: Base, type: NodeType, id: number) =>
  gqlNodeId(type, nodeRepo(b), id);

export function user(login: string, type = "Bot") {
  return { login, id: 0, node_id: "", type, site_admin: false };
}

const OWNER_TYPES = ["User", "Bot", "Organization"] as const;

/** Who posted a check run or status: `user()`, plus ours, `agent_owner`, for an agent with one. */
export function creator(
  login: string,
  type: string,
  owner: string | null | undefined,
  ownerType: string | null | undefined,
) {
  const t = OWNER_TYPES.find((x) => x === ownerType) ?? null;
  return {
    ...user(login, type),
    ...(type === "Bot" && owner !== null && owner !== undefined
      ? { agent_owner: { login: owner, type: t } }
      : {}),
  };
}

export const branchOf = (ref: string) =>
  ref.startsWith("refs/heads/")
    ? ref.slice(11)
    : ref.startsWith("refs/tags/")
      ? ref.slice(10)
      : ref;

/**
 * GitHub Actions' app id, which githost's runner answers as: a workflow job's check run carries
 * it, and a required check with this app_id counts only those (pulls/protection.ts).
 */
export const RUNNER_APP_ID = 15368;

const ACTIONS_APP = {
  id: RUNNER_APP_ID,
  slug: "github-actions",
  name: "GitHub Actions",
  owner: null,
};

export function workflow(b: Base, w: WorkflowRow) {
  return {
    id: w.id,
    node_id: ciNode(b, "Workflow", w.id),
    name: w.name,
    path: w.path,
    state: "active",
    created_at: iso(w.created_at),
    updated_at: iso(w.updated_at),
    url: `${b.api}/actions/workflows/${w.id}`,
    html_url: `${b.html}/actions/workflows/${w.path.split("/").pop()}`,
    badge_url: `${b.html}/actions/workflows/${w.path.split("/").pop()}/badge.svg`,
  };
}

/**
 * GitHub's display_title: the pull request's title for pull_request, the head commit's subject for
 * push (both kept on the run when it's made), and the workflow's name otherwise (workflow_dispatch)
 * or when neither is known.
 */
export function displayTitle(
  r: Pick<RunRow, "workflow_name" | "title">,
): string {
  return r.title === null || r.title === "" ? r.workflow_name : r.title;
}

export function run(b: Base, r: RunRow) {
  const url = `${b.api}/actions/runs/${r.id}`;
  return {
    id: r.id,
    name: r.workflow_name,
    node_id: ciNode(b, "WorkflowRun", r.id),
    head_branch: branchOf(r.ref),
    head_sha: r.sha,
    path: r.workflow_path,
    display_title: displayTitle(r),
    run_number: r.run_number,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    workflow_id: r.workflow_id,
    check_suite_id: r.suite_id,
    check_suite_node_id: ciNode(b, "CheckSuite", r.suite_id),
    url,
    html_url: `${b.html}/actions/runs/${r.id}`,
    pull_requests: [],
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    actor: user(r.actor, r.actor_type),
    run_attempt: r.attempt,
    run_started_at: iso(r.run_started_at),
    triggering_actor: user(r.triggering_actor, r.triggering_actor_type),
    jobs_url: `${url}/jobs`,
    logs_url: `${url}/logs`,
    check_suite_url: `${b.api}/check-suites/${r.suite_id}`,
    artifacts_url: `${url}/artifacts`,
    cancel_url: `${url}/cancel`,
    rerun_url: `${url}/rerun`,
    previous_attempt_url:
      r.attempt > 1 ? `${url}/attempts/${r.attempt - 1}` : null,
    workflow_url: `${b.api}/actions/workflows/${r.workflow_id}`,
    repository: repository(b),
    // Ours: a re-run or cancel has been asked for and the runner hasn't acted on it yet.
    cancel_requested: r.cancel_requested === 1,
    // Ours: who approved this fork run that waited for approval (conclusion action_required), and when.
    approved_by: r.approved_by !== null ? { login: r.approved_by } : null,
    approved_at: iso(r.approved_at),
    // Ours: the runner hasn't taken this run yet (down or starting); githost keeps trying.
    waiting_for_runner:
      r.dispatch_state === "pending"
        ? {
            tries: r.dispatch_tries ?? 0,
            next_try_at: iso(r.dispatch_next_at),
            last_error: r.dispatch_error,
          }
        : null,
  };
}

interface Step {
  number: number;
  name: string;
  status: string;
  conclusion?: string | null | undefined;
  startedAt?: string | null | undefined;
  completedAt?: string | null | undefined;
}

/**
 * A job's stored steps, closed as the watchdog ends the job: the step that was running ends with
 * the job's conclusion, and steps that never started end as skipped, so a finished job never shows
 * a step still running.
 */
export function closeSteps(
  raw: string | null,
  conclusion: string,
  at: string,
): string | null {
  if (raw === null) return raw;
  const s = JSON.parse(raw) as Step[];
  return JSON.stringify(
    s.map((x) =>
      x.status === "completed"
        ? x
        : {
            ...x,
            status: "completed",
            conclusion: x.status === "in_progress" ? conclusion : "skipped",
            completedAt:
              x.status === "in_progress" ? at : (x.completedAt ?? null),
          },
    ),
  );
}

export function steps(raw: string | null) {
  const s = raw === null ? [] : (JSON.parse(raw) as Step[]);
  return s.map((x) => ({
    name: x.name,
    status: x.status,
    conclusion: x.conclusion ?? null,
    number: x.number,
    started_at: x.startedAt ?? null,
    completed_at: x.completedAt ?? null,
  }));
}

export function job(b: Base, j: CheckRow) {
  const url = `${b.api}/actions/jobs/${j.id}`;
  return {
    id: j.id,
    run_id: j.run_id,
    run_url: `${b.api}/actions/runs/${j.run_id}`,
    run_attempt: j.attempt,
    node_id: ciNode(b, "CheckRun", j.id),
    head_sha: j.head_sha,
    head_branch: j.head_branch,
    url,
    html_url: `${b.html}/actions/runs/${j.run_id}/job/${j.id}`,
    status: j.status,
    conclusion: j.conclusion,
    created_at: iso(j.created_at),
    started_at: iso(j.started_at ?? j.created_at),
    completed_at: iso(j.completed_at),
    name: j.name,
    steps: steps(j.steps),
    check_run_url: `${b.api}/check-runs/${j.id}`,
    labels: ["githost"],
    runner_id: null,
    runner_name: null,
    runner_group_id: null,
    runner_group_name: null,
    workflow_name: j.workflow_name,
    // Ours: where the log is, and whether it is whole yet (else read the live parts).
    logs_url: `${url}/logs`,
    // `expired_at`: when the log was deleted, its retention past (docs/selfhost/retention.md); null while kept.
    log: {
      complete: j.log_stored === 1,
      parts: j.log_parts,
      live_url: `${url}/logs/live`,
      expired_at: iso(j.expired_at),
    },
    // Ours: the job's key in the workflow, and the keys it waits for (the run's job graph).
    key: j.job_key,
    needs: j.needs === null ? [] : (JSON.parse(j.needs) as string[]),
    // Ours: when it was archived, past 90 days (docs/selfhost/retention.md). Steps over 8 KB moved then: a list
    // shows `steps: []` for those; GET the job for them (one R2 read). Null until then.
    archived_at: iso(j.archived_at),
    // Ours: the job's step summary (markdown), or null if it wrote none.
    summary_url: j.summary_bytes === null ? null : `${url}/summary`,
  };
}

export function checkRun(b: Base, c: CheckRow) {
  const out =
    c.output === null
      ? {}
      : (JSON.parse(c.output) as {
          title?: string | undefined;
          summary?: string | undefined;
          text?: string | null | undefined;
        });
  const isJob = c.kind === "job";
  return {
    id: c.id,
    head_sha: c.head_sha,
    node_id: ciNode(b, "CheckRun", c.id),
    external_id: c.external_id ?? (isJob ? String(c.id) : ""),
    url: `${b.api}/check-runs/${c.id}`,
    html_url: isJob
      ? `${b.html}/actions/runs/${c.run_id}/job/${c.id}`
      : `${b.html}/runs/${c.id}`,
    details_url:
      c.details_url ??
      (isJob ? `${b.html}/actions/runs/${c.run_id}/job/${c.id}` : null),
    status: c.status,
    conclusion: c.conclusion,
    started_at: iso(c.started_at ?? c.created_at),
    completed_at: iso(c.completed_at),
    output: {
      title: out.title ?? null,
      summary: out.summary ?? null,
      text: out.text ?? null,
      // Every annotation reported, including those past the per-check-run cap (counted, not stored).
      annotations_count: c.ann_stored + c.ann_dropped,
      annotations_url: `${b.api}/check-runs/${c.id}/annotations`,
      // Ours: how many of them weren't stored (GET annotations_url lists the rest).
      annotations_dropped: c.ann_dropped,
      // Ours: when the annotations expired with the log (docs/selfhost/retention.md); annotations_count still
      // says how many there were. Null while they're kept.
      annotations_expired_at: iso(c.expired_at),
    },
    name: c.name,
    // Ours: when output.text moved to the archive, past 90 days (docs/selfhost/retention.md). A list then shows
    // `output.text: null`; GET the check run for it (one R2 read). Null while it's in the row.
    archived_at: iso(c.archived_at),
    check_suite: { id: c.suite_id },
    app: isJob
      ? ACTIONS_APP
      : {
          id: 0,
          slug: c.creator,
          name: c.creator,
          owner: user(c.creator, c.creator_type),
        },
    pull_requests: [],
    // Ours: who posted it (agents post their own check runs), and for jobs, the workflow run.
    creator: creator(
      c.creator,
      c.creator_type,
      c.creator_owner,
      c.creator_owner_type,
    ),
    workflow_run_id: c.run_id,
    // Ours, for jobs: the workflow's name and the run's event (GraphQL's checkSuite.workflowRun).
    ...(isJob ? { workflow_name: c.workflow_name, event: c.run_event } : {}),
  };
}

export function checkSuite(b: Base, s: SuiteRow) {
  const isRun = s.run_id !== null;
  return {
    id: s.id,
    node_id: ciNode(b, "CheckSuite", s.id),
    head_branch: s.head_branch === null ? null : branchOf(s.head_branch),
    head_sha: s.head_sha,
    status: s.status,
    conclusion: s.conclusion,
    url: `${b.api}/check-suites/${s.id}`,
    before: null,
    after: s.head_sha,
    pull_requests: [],
    app: isRun
      ? ACTIONS_APP
      : {
          id: 0,
          slug: s.creator,
          name: s.creator,
          owner: user(s.creator, s.creator_type),
        },
    created_at: iso(s.created_at),
    updated_at: iso(s.updated_at),
    rerequestable: isRun,
    runs_rerequestable: isRun,
    latest_check_runs_count: s.checks,
    check_runs_url: `${b.api}/check-suites/${s.id}/check-runs`,
    repository: repository(b),
    // Ours: the workflow run this suite is, if any.
    workflow_run_id: s.run_id,
  };
}

export function status(b: Base, s: StatusRow) {
  return {
    url: `${b.api}/statuses/${s.sha}`,
    avatar_url: null,
    id: s.id,
    node_id: ciNode(b, "StatusContext", s.id),
    state: s.state,
    description: s.description,
    target_url: s.target_url,
    context: s.context,
    created_at: iso(s.created_at),
    updated_at: iso(s.updated_at),
    creator: creator(
      s.creator,
      s.creator_type,
      s.creator_owner,
      s.creator_owner_type,
    ),
  };
}
