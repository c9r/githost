// The ci aspect's contract fixtures for checks and statuses. The world is collab.ts's: personRepo
// (`r501`) public and owned by person, where agent writes. They run in order on one world: the
// agent's check run is check 1.
import type * as Ci from "../../src/ci/ci.ts";
import type * as Repo from "../../src/repo/repo.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const HEAD = "d".repeat(40);
const AT = 1_765_000_000_000;

const agent: Repo.Actor = {
  accountId: ACCOUNTS.agent,
  ownerId: ACCOUNTS.person,
};

const build: Ci.CheckVal = {
  repoId: REPOS.personRepo,
  checkId: 1,
  version: "1",
  kind: "check",
  runId: null,
  attempt: null,
  suiteId: 1,
  key: null,
  needs: [],
  headOid: HEAD,
  headBranch: null,
  name: "build",
  status: "in_progress",
  conclusion: null,
  steps: [],
  startedAt: AT,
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
  workflowName: null,
  runEvent: null,
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  createdAt: AT,
  updatedAt: AT,
};

const deploy: Ci.StatusVal = {
  repoId: REPOS.personRepo,
  statusId: 1,
  oid: HEAD,
  context: "deploy",
  state: "success",
  description: null,
  targetUrl: null,
  creator: agent,
  createdAt: AT,
  updatedAt: AT,
};

const CI_FIXTURES = {
  anAgentReportsACheckRun: {
    name: "an agent reports a check run at a pull's head",
    method: "POST",
    route: "/ci/checks",
    path: "/ci/checks",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { name: "build", headOid: HEAD, status: "in_progress" },
    status: 201,
    answer: build,
    match: ["kind", "name", "headOid", "status", "conclusion", "creator"],
  } satisfies Fixture<Ci.CheckWrite, Ci.CheckVal>,
  anAgentCompletesItsCheckRun: {
    name: "the agent completes its check run: a conclusion completes it",
    method: "PATCH",
    route: "/ci/checks/:id(\\d+)",
    path: "/ci/checks/1",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: {
      conclusion: "success",
      output: { title: "All 212 tests pass", summary: "212 passed in 41 s" },
    },
    status: 200,
    answer: {
      ...build,
      version: "2",
      status: "completed",
      conclusion: "success",
      completedAt: AT,
      output: {
        ...build.output,
        title: "All 212 tests pass",
        summary: "212 passed in 41 s",
      },
    },
    match: ["status", "conclusion", "version"],
  } satisfies Fixture<Ci.CheckWrite, Ci.CheckVal>,
  anyoneListsChecksAtACommit: {
    name: "anyone lists the check runs at a commit of a public repository",
    method: "GET",
    route: "/ci/commits/:oid/checks",
    path: "/ci/commits/" + HEAD + "/checks?limit=30",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [build], next: null },
    match: ["next"],
  } satisfies Fixture<null, Repo.Page<Ci.CheckVal>>,
  aStrangerCantPostAStatus: {
    name: "a stranger can read a public repository but not post its statuses, and is told why",
    method: "POST",
    route: "/ci/statuses/:oid",
    path: "/ci/statuses/" + HEAD,
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: { state: "success", context: "deploy" },
    status: 403,
    answer: {
      type: "forbidden",
      message:
        "reporting checks needs the write role (you have read) (open a pull request or ask an admin for write access)",
    },
    match: ["type"],
  } satisfies Fixture<Ci.StatusCreate, unknown>,
  anAgentPostsAStatus: {
    name: "an agent posts a commit status",
    method: "POST",
    route: "/ci/statuses/:oid",
    path: "/ci/statuses/" + HEAD,
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { state: "success", context: "deploy" },
    status: 201,
    answer: deploy,
    match: ["oid", "context", "state", "creator"],
  } satisfies Fixture<Ci.StatusCreate, Ci.StatusVal>,
  anyoneReadsTheCombinedStatus: {
    name: "anyone reads a commit's combined status",
    method: "GET",
    route: "/ci/commits/:oid/status",
    path: "/ci/commits/" + HEAD + "/status",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: {
      oid: HEAD,
      version: "1",
      state: "success",
      statuses: [deploy],
      totalCount: 1,
    },
    match: ["oid", "state", "totalCount"],
  } satisfies Fixture<null, Ci.CombinedStatus>,
  anyoneReadsCommitStates: {
    name: "anyone reads the rolled-up state of a page of commits",
    method: "GET",
    route: "/ci/states",
    path: "/ci/states?oids=" + HEAD,
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: [
      {
        oid: HEAD,
        state: "success",
        total: 1,
        failing: 0,
        canceled: 0,
        pending: 0,
      },
    ],
    match: [],
  } satisfies Fixture<null, Ci.CommitState[]>,
};

export { CI_FIXTURES };
