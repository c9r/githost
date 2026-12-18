// The ci aspect's contract fixtures for workflows, runs and jobs. The world is collab.ts's: personRepo
// (`r501`), public and person's. No route makes a run yet, so CI_RUNS_WORLD says what the replay
// seeds (with CiRunsSql, as the trigger will) before these run, after ci.ts's fixtures: the agent's
// check run there is check 1 and suite 1, so the run's suite is 2 and its jobs are checks 2 and 3.
import type * as Ci from "../../src/ci/ci.ts";
import type * as Repo from "../../src/repo/repo.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const HEAD = "e".repeat(40);
const AT = 1_765_000_000_000;

const agent: Repo.Actor = {
  accountId: ACCOUNTS.agent,
  ownerId: ACCOUNTS.person,
};

const ci: Ci.WorkflowVal = {
  repoId: REPOS.personRepo,
  workflowId: 1,
  path: ".githost/workflows/ci.yml",
  name: "CI",
  state: "active",
  canStart: true,
  unsupportedEvents: [],
  createdAt: AT,
  updatedAt: AT,
};

const run: Ci.RunVal = {
  repoId: REPOS.personRepo,
  runId: 1,
  version: "1",
  workflowId: 1,
  workflowPath: ci.path,
  workflowName: ci.name,
  workflowState: "active",
  runNumber: 1,
  attempt: 1,
  title: "Wrap the header",
  event: "pull_request",
  headOid: HEAD,
  headBranch: "wrap-header",
  actor: agent,
  triggeringActor: agent,
  status: "queued",
  conclusion: null,
  suiteId: 2,
  cancelRequested: false,
  canceled: null,
  approved: null,
  noSecrets: null,
  dispatch: null,
  pulls: [1],
  createdAt: AT,
  updatedAt: AT,
  startedAt: AT,
};

const job = (checkId: number, key: string, needs: string[]): Ci.CheckVal => ({
  repoId: REPOS.personRepo,
  checkId,
  version: "1",
  kind: "job",
  runId: 1,
  attempt: 1,
  suiteId: 2,
  key,
  needs,
  headOid: HEAD,
  headBranch: "wrap-header",
  name: key,
  status: "queued",
  conclusion: null,
  steps: [],
  startedAt: null,
  completedAt: null,
  creator: agent,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  },
  log: "none",
  annotationsExpiredAt: null,
  logExpiresAt: null,
  logParts: 0,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  createdAt: AT,
  updatedAt: AT,
});

const build = job(2, "build", []);
const test = job(3, "test", ["build"]);

/** What the replay seeds before CI_RUN_FIXTURES: one workflow, one run, its two jobs. */
const CI_RUNS_WORLD = { workflow: ci, run, jobs: [build, test] } as const;

const CI_RUN_FIXTURES = {
  anyoneListsWorkflows: {
    name: "anyone lists a public repository's workflows",
    method: "GET",
    route: "/ci/workflows",
    path: "/ci/workflows",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [ci], next: null },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.WorkflowVal>>,
  anyoneListsRunsByBranchAndEvent: {
    name: "anyone lists a repository's workflow runs, filtered by branch and event",
    method: "GET",
    route: "/ci/runs",
    path: "/ci/runs?branch=wrap-header&event=pull_request&limit=30",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [run], next: null },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.RunVal>>,
  anyoneListsAWorkflowsRuns: {
    name: "anyone lists one workflow's runs",
    method: "GET",
    route: "/ci/workflows/:id(\\d+)/runs",
    path: "/ci/workflows/1/runs?status=queued",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [run], next: null },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.RunVal>>,
  aSignedInPersonReadsARun: {
    name: "a signed-in person reads a workflow run",
    method: "GET",
    route: "/ci/runs/:id(\\d+)",
    path: "/ci/runs/1",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: run,
    match: [
      "runId",
      "workflowName",
      "runNumber",
      "attempt",
      "event",
      "headBranch",
      "status",
      "pulls",
      "actor",
    ],
  } satisfies Fixture<null, Ci.RunVal>,
  anyoneListsARunsJobs: {
    name: "anyone lists a run's jobs at its latest attempt, in the order they were made",
    method: "GET",
    route: "/ci/runs/:id(\\d+)/jobs",
    path: "/ci/runs/1/jobs",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [build, test], next: null },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.CheckVal>>,
  anyoneListsAnAttemptsJobs: {
    name: "anyone lists the jobs of one attempt of a run, paged",
    method: "GET",
    route: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/jobs",
    path: "/ci/runs/1/attempts/1/jobs?limit=1",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [build], next: "2" },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.CheckVal>>,
  anyoneReadsAJob: {
    name: "anyone reads a workflow job: its run, attempt, key and needs",
    method: "GET",
    route: "/ci/jobs/:id(\\d+)",
    path: "/ci/jobs/3",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: test,
    match: [
      "kind",
      "runId",
      "attempt",
      "key",
      "needs",
      "workflowName",
      "runEvent",
    ],
  } satisfies Fixture<null, Ci.CheckVal>,
  aCheckRunIsNotAJob: {
    name: "an app's check run isn't a workflow job",
    method: "GET",
    route: "/ci/jobs/:id(\\d+)",
    path: "/ci/jobs/1",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "job 1 not found" },
    match: ["type", "message"],
  } satisfies Fixture<null, unknown>,
  aJobsLogBeforeItsStored: {
    name: "a job's log reads 404 until its runner stores it",
    method: "GET",
    route: "/ci/jobs/:id(\\d+)/log",
    path: "/ci/jobs/3/log",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "the log of job 3 not found" },
    match: ["type", "message"],
  } satisfies Fixture<null, unknown>,
};

export { CI_RUN_FIXTURES, CI_RUNS_WORLD };
