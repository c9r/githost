import assert from "node:assert/strict";
import type { CommitFacts } from "../src/push.ts";
import type { Shaping } from "../src/people.ts";
import { describe, it } from "node:test";
import {
  annotationShape,
  checkRunList,
  checkRunPayload,
  checkRunShape,
  checkSuiteList,
  checkSuiteShape,
  combinedStatusShape,
  jobList,
  RUNNER_APP_ID,
  runList,
  runShape,
  statusPayload,
  statusShape,
  workflowJobPayload,
  workflowList,
  workflowRunPayload,
  type CheckRunFacts,
  type CheckSuiteFacts,
  type CiConclusion,
  type JobFacts,
  type RunFacts,
  type StatusFacts,
  type WorkflowFacts,
} from "../src/ci.ts";
import { parseNodeId } from "../src/ids.ts";
import type { Account } from "../src/users.ts";

// Repo's fixtures (apps/repo/test/fixtures/repo-values.ts), as literals.
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER = { accountId: 11, ownerId: null };
const AGENT = { accountId: 44, ownerId: 11 };
const OID_B = "b".repeat(40);

const PEOPLE = new Map<number, Account>([
  [11, { id: 11, login: "rita", type: "User" }],
  [22, { id: 22, login: "sam", type: "User" }],
  [
    44,
    {
      id: 44,
      login: "rita/fixer",
      type: "Bot",
      owner: { login: "rita", type: "User" },
    },
  ],
]);
const s: Shaping = {
  origin: "https://githost.test",
  repo: { id: 1001, owner: "rita", name: "web" },
  people: (id) => {
    const a = PEOPLE.get(id);
    if (a === undefined) throw new Error("no account " + id);
    return a;
  },
};
/** The list's i-th item, which the test expects to be there. */
function at<T>(xs: readonly T[], i: number): T {
  const x = xs[i];
  assert.ok(x !== undefined, "no item " + i);
  return x;
}

const API = "https://githost.test/api/v3/repos/rita/web";
const HTML = "https://githost.test/rita/web";

const run: RunFacts = {
  runId: 1,
  workflowId: 1,
  workflowPath: ".githost/workflows/ci.yml",
  workflowName: "CI",
  runNumber: 12,
  attempt: 1,
  title: "Wrap the header",
  event: "pull_request",
  headOid: OID_B,
  headBranch: "wrap-header",
  actor: AGENT,
  triggeringActor: AGENT,
  status: "completed",
  conclusion: "failure",
  suiteId: 1,
  cancelRequested: false,
  approved: null,
  noSecrets: null,
  dispatch: null,
  createdAt: T0,
  updatedAt: T0 + 60_000,
  startedAt: T0 + 1000,
};

const job = (
  checkId: number,
  name: string,
  conclusion: CiConclusion,
): CheckRunFacts & JobFacts => ({
  checkId,
  kind: "job",
  runId: 1,
  attempt: 1,
  suiteId: 1,
  headOid: OID_B,
  headBranch: "wrap-header",
  name,
  key: name,
  needs: name === "test" ? ["lint"] : [],
  status: "completed",
  conclusion,
  steps: [
    {
      number: 1,
      name: "Set up job",
      status: "completed",
      conclusion: "success",
      startedAt: T0 + 1000,
      completedAt: T0 + 2000,
    },
    {
      number: 2,
      name: "Run tests",
      status: "completed",
      conclusion,
      startedAt: T0 + 2000,
      completedAt: T0 + 50_000,
    },
  ],
  startedAt: T0 + 1000,
  completedAt: T0 + 50_000,
  creator: AGENT,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: conclusion === "failure" ? 2 : 0,
    annotationsDropped: 0,
  },
  log: "stored",
  logParts: 3,
  annotationsExpiredAt: null,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
  cause: null,
  createdAt: T0,
});
const runJobs = [job(1, "lint", "success"), job(2, "test", "failure")];

const workflow: WorkflowFacts = {
  workflowId: 1,
  path: ".githost/workflows/ci.yml",
  name: "CI",
  state: "active",
  canStart: true,
  unsupportedEvents: [],
  createdAt: T0,
  updatedAt: T0,
};

const suite: CheckSuiteFacts = {
  suiteId: 1,
  headOid: OID_B,
  headBranch: "refs/heads/wrap-header",
  creator: AGENT,
  runId: 1,
  status: "completed",
  conclusion: "failure",
  checks: 2,
  createdAt: T0,
  updatedAt: T0 + 60_000,
};

const status: StatusFacts = {
  statusId: 1,
  oid: OID_B,
  context: "deploy/preview",
  state: "success",
  description: "Preview ready",
  targetUrl: "https://preview.example/2",
  creator: AGENT,
  createdAt: T0,
  updatedAt: T0,
};

void describe("workflow runs", () => {
  void it("shapes the failed pull_request run with GitHub's URLs and nulls", () => {
    const r = runShape(s, run);
    assert.equal(r.id, 1);
    assert.equal(r.name, "CI");
    assert.equal(r.display_title, "Wrap the header");
    assert.equal(r.head_branch, "wrap-header");
    assert.equal(r.head_sha, OID_B);
    assert.equal(r.status, "completed");
    assert.equal(r.conclusion, "failure");
    assert.equal(r.url, API + "/actions/runs/1");
    assert.equal(r.html_url, HTML + "/actions/runs/1");
    assert.equal(r.jobs_url, API + "/actions/runs/1/jobs");
    assert.equal(r.check_suite_url, API + "/check-suites/1");
    assert.equal(r.workflow_url, API + "/actions/workflows/1");
    assert.equal(r.previous_attempt_url, null);
    assert.equal(r.run_started_at, "2026-12-14T12:00:01Z");
    assert.equal(r.actor.login, "rita/fixer");
    assert.deepEqual(r.actor.agent_owner, { login: "rita", type: "User" });
    assert.equal(r.approved_by, null);
    assert.equal(r.approved_at, null);
    assert.equal(r.waiting_for_runner, null);
    assert.equal(r.repository.full_name, "rita/web");
    assert.deepEqual(parseNodeId(r.node_id), {
      type: "WorkflowRun",
      repoId: 1001,
      owner: "rita",
      name: "web",
      key: "1",
    });
    assert.equal(parseNodeId(r.check_suite_node_id)?.type, "CheckSuite");
  });

  void it("names the workflow when the run has no title, and shows a waiting dispatch and a later attempt", () => {
    const r = runShape(s, {
      ...run,
      title: null,
      attempt: 2,
      approved: { by: OWNER, at: T0 },
      dispatch: {
        state: "pending",
        tries: 3,
        nextAt: T0 + 60_000,
        error: "runner down",
      },
    });
    assert.equal(r.display_title, "CI");
    assert.equal(r.previous_attempt_url, API + "/actions/runs/1/attempts/1");
    assert.deepEqual(r.approved_by, { login: "rita" });
    assert.deepEqual(r.waiting_for_runner, {
      tries: 3,
      next_try_at: "2026-12-14T12:01:00Z",
      last_error: "runner down",
    });
  });

  void it("lists runs and workflows in GitHub's envelopes", () => {
    const list = runList(s, 7, [run]);
    assert.equal(list.total_count, 7);
    assert.equal(list.workflow_runs.length, 1);
    const ws = workflowList(s, 1, [workflow]);
    assert.equal(ws.total_count, 1);
    assert.equal(
      at(ws.workflows, 0).html_url,
      HTML + "/actions/workflows/ci.yml",
    );
    assert.equal(
      at(ws.workflows, 0).badge_url,
      HTML + "/actions/workflows/ci.yml/badge.svg",
    );
    assert.equal(at(ws.workflows, 0).state, "active");
  });
});

void describe("jobs", () => {
  void it("shapes the run's passing and failing jobs with their steps", () => {
    const list = jobList(s, 2, runJobs);
    assert.equal(list.total_count, 2);
    const lint = at(list.jobs, 0);
    const test = at(list.jobs, 1);
    assert.equal(lint.conclusion, "success");
    assert.equal(test.conclusion, "failure");
    assert.equal(test.url, API + "/actions/jobs/2");
    assert.equal(test.run_url, API + "/actions/runs/1");
    assert.equal(test.html_url, HTML + "/actions/runs/1/job/2");
    assert.equal(test.check_run_url, API + "/check-runs/2");
    assert.equal(test.started_at, "2026-12-14T12:00:01Z");
    assert.equal(test.completed_at, "2026-12-14T12:00:50Z");
    assert.deepEqual(at(test.steps, 1), {
      name: "Run tests",
      status: "completed",
      conclusion: "failure",
      number: 2,
      started_at: "2026-12-14T12:00:02Z",
      completed_at: "2026-12-14T12:00:50Z",
    });
    assert.deepEqual(test.log, {
      complete: true,
      parts: 3,
      live_url: API + "/actions/jobs/2/logs/live",
      expired_at: null,
    });
    assert.equal(test.summary_url, null);
    assert.equal(test.runner_name, null);
    // The job's key in its workflow and the keys it waits for, as the workflow named them.
    assert.equal(test.key, "test");
    assert.deepEqual(test.needs, ["lint"]);
  });

  void it("wraps a job in its webhook payload", () => {
    const p = workflowJobPayload(s, job(2, "test", "failure"));
    assert.equal(p.workflow_job.id, 2);
    const r = workflowRunPayload(s, run, workflow, {
      commit: COMMIT,
      pulls: [
        {
          number: 3,
          head: { ref: "topic", oid: OID_B },
          base: { ref: "main", oid: OID_B },
        },
      ],
    });
    assert.equal(r.workflow_run.id, 1);
    assert.equal(r.workflow?.path, ".githost/workflows/ci.yml");
    assert.deepEqual(r.workflow_run.head_commit, {
      id: OID_B,
      tree_id: "d".repeat(40),
      message: "Fix the parser",
      timestamp: "2026-12-14T12:00:00Z",
      author: { name: "Rita", email: "rita@example.com" },
      committer: { name: "Rita", email: "rita@example.com" },
    });
    const [pull] = r.workflow_run.pull_requests;
    assert.equal(pull?.number, 3);
    assert.equal(pull.head.ref, "topic");
    assert.equal(pull.url, API + "/pulls/3");
  });
});

const COMMIT: CommitFacts = {
  oid: OID_B,
  tree: "d".repeat(40),
  parents: [],
  author: {
    name: "Rita",
    email: "rita@example.com",
    at: Date.UTC(2026, 11, 14, 12),
  },
  committer: {
    name: "Rita",
    email: "rita@example.com",
    at: Date.UTC(2026, 11, 14, 12),
  },
  message: "Fix the parser\n",
};

void describe("check runs and suites", () => {
  void it("shapes a job's check run as GitHub Actions'", () => {
    const c = checkRunShape(s, job(2, "test", "failure"));
    assert.equal(c.external_id, "2");
    assert.equal(c.details_url, HTML + "/actions/runs/1/job/2");
    assert.equal(c.app.id, RUNNER_APP_ID);
    assert.equal(c.output.annotations_count, 2);
    assert.equal(c.output.annotations_url, API + "/check-runs/2/annotations");
    assert.equal(c.output.title, null);
    assert.equal(c.workflow_name, "CI");
    assert.equal(c.event, "pull_request");
    assert.deepEqual(c.check_suite, { id: 1 });
    assert.equal(c.creator.login, "rita/fixer");
  });

  void it("shapes an agent's check run as its own app", () => {
    const c = checkRunShape(s, {
      ...job(3, "review", "neutral"),
      kind: "check",
      runId: null,
      detailsUrl: null,
      externalId: null,
    });
    assert.equal(c.external_id, "");
    assert.equal(c.details_url, null);
    assert.equal(c.html_url, HTML + "/runs/3");
    assert.equal(c.app.slug, "rita/fixer");
    assert.equal("workflow_name" in c, false);
    const p = checkRunPayload(s, job(2, "test", "failure"), null, []);
    assert.equal(p.check_run.id, 2);
    assert.deepEqual(p.check_run.check_suite, { id: 1 });
  });

  void it("lists check runs and suites with total_count", () => {
    const runs = checkRunList(s, 2, runJobs);
    assert.equal(runs.total_count, 2);
    assert.equal(runs.check_runs.length, 2);
    const suites = checkSuiteList(s, 1, [suite]);
    assert.equal(suites.total_count, 1);
    const x = at(suites.check_suites, 0);
    assert.equal(x.head_branch, "wrap-header");
    assert.equal(x.check_runs_url, API + "/check-suites/1/check-runs");
    assert.equal(x.latest_check_runs_count, 2);
    assert.equal(x.rerequestable, true);
    assert.equal(
      checkSuiteShape(s, { ...suite, runId: null }).app.slug,
      "rita/fixer",
    );
  });
});

void describe("check run annotations", () => {
  void it("shapes an annotation as GitHub's, its blob_href the file at the check run's commit", () => {
    const a = annotationShape(s, OID_B, {
      path: "src/a b/#x.ts",
      startLine: 3,
      endLine: 3,
      startColumn: 1,
      endColumn: 4,
      level: "warning",
      title: null,
      message: "m",
      rawDetails: null,
    });
    assert.deepEqual(a, {
      path: "src/a b/#x.ts",
      blob_href: HTML + "/blob/" + OID_B + "/src/a%20b/%23x.ts",
      start_line: 3,
      start_column: 1,
      end_line: 3,
      end_column: 4,
      annotation_level: "warning",
      title: null,
      message: "m",
      raw_details: null,
    });
  });
});

void describe("commit statuses", () => {
  void it("shapes a status and the commit's combined status", () => {
    const x = statusShape(s, status);
    assert.equal(x.url, API + "/statuses/" + OID_B);
    assert.equal(x.avatar_url, null);
    assert.equal(x.target_url, "https://preview.example/2");
    assert.equal(parseNodeId(x.node_id)?.type, "StatusContext");
    const c = combinedStatusShape(
      s,
      { oid: OID_B, state: "success", statuses: [status] },
      3,
    );
    assert.equal(c.total_count, 3);
    assert.equal(c.sha, OID_B);
    assert.equal(c.commit_url, API + "/commits/" + OID_B);
    assert.equal(c.url, API + "/commits/" + OID_B + "/status");
    assert.equal(c.statuses.length, 1);
    assert.equal(
      combinedStatusShape(s, { oid: OID_B, state: "pending", statuses: [] })
        .total_count,
      0,
    );
  });

  void it("puts the status at the top of its webhook payload", () => {
    const p = statusPayload(s, status, COMMIT, [
      { name: "refs/heads/main", protected: true },
    ]);
    assert.equal(p.commit?.commit.message, "Fix the parser");
    assert.deepEqual(p.branches, [
      {
        name: "main",
        commit: { sha: OID_B, url: API + "/commits/" + OID_B },
        protected: true,
      },
    ]);
    assert.equal(p.sha, OID_B);
    assert.equal(p.context, "deploy/preview");
    assert.equal(p.name, "rita/web");
  });
});
