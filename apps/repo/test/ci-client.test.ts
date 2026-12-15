// The ci client against its contract fixtures (as collab-client.test.ts): each call sends exactly
// the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as CiClient from "../src/ci/ci-client.ts";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import { replay } from "./client-replay.ts";
import { CI_FIXTURES as F } from "./fixtures/ci.ts";
import { CI_RUN_FIXTURES as G } from "./fixtures/ci-runs.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;
const HEAD = "d".repeat(40);

const CASES: Readonly<Record<keyof typeof F | keyof typeof G, Case>> = {
  anAgentReportsACheckRun: {
    f: F.anAgentReportsACheckRun,
    call: (a) => CiClient.createCheck(a, R, F.anAgentReportsACheckRun.body),
  },
  anAgentCompletesItsCheckRun: {
    f: F.anAgentCompletesItsCheckRun,
    call: (a) =>
      CiClient.updateCheck(a, R, 1, F.anAgentCompletesItsCheckRun.body),
  },
  anyoneListsChecksAtACommit: {
    f: F.anyoneListsChecksAtACommit,
    call: (a) => CiClient.listChecks(a, R, HEAD, { limit: 30 }),
  },
  aStrangerCantPostAStatus: {
    f: F.aStrangerCantPostAStatus,
    call: (a) =>
      CiClient.createStatus(a, R, HEAD, F.aStrangerCantPostAStatus.body),
  },
  anAgentPostsAStatus: {
    f: F.anAgentPostsAStatus,
    call: (a) => CiClient.createStatus(a, R, HEAD, F.anAgentPostsAStatus.body),
  },
  anyoneReadsCommitStates: {
    f: F.anyoneReadsCommitStates,
    call: (a) => CiClient.commitStates(a, R, [HEAD]),
  },
  anyoneReadsTheCombinedStatus: {
    f: F.anyoneReadsTheCombinedStatus,
    call: (a) => CiClient.combinedStatus(a, R, HEAD),
  },
  anyoneListsWorkflows: {
    f: G.anyoneListsWorkflows,
    call: (a) => CiClient.listWorkflows(a, R, {}),
  },
  anyoneListsRunsByBranchAndEvent: {
    f: G.anyoneListsRunsByBranchAndEvent,
    call: (a) =>
      CiClient.listRuns(a, R, {
        branch: "wrap-header",
        event: "pull_request",
        limit: 30,
      }),
  },
  anyoneListsAWorkflowsRuns: {
    f: G.anyoneListsAWorkflowsRuns,
    call: (a) => CiClient.listRuns(a, R, { workflowId: 1, status: "queued" }),
  },
  aSignedInPersonReadsARun: {
    f: G.aSignedInPersonReadsARun,
    call: (a) => CiClient.getRun(a, R, 1),
  },
  anyoneListsARunsJobs: {
    f: G.anyoneListsARunsJobs,
    call: (a) => CiClient.listJobs(a, R, 1, {}),
  },
  anyoneListsAnAttemptsJobs: {
    f: G.anyoneListsAnAttemptsJobs,
    call: (a) => CiClient.listJobs(a, R, 1, { attempt: 1, limit: 1 }),
  },
  anyoneReadsAJob: {
    f: G.anyoneReadsAJob,
    call: (a) => CiClient.getJob(a, R, 3),
  },
  aCheckRunIsNotAJob: {
    f: G.aCheckRunIsNotAJob,
    call: (a) => CiClient.getJob(a, R, 1),
  },
  aJobsLogBeforeItsStored: {
    f: G.aJobsLogBeforeItsStored,
    call: (a) => CiClient.jobLog(a, R, 3),
  },
};

describe("the ci client", () => {
  for (const c of Object.values(CASES)) {
    it(c.f.name, () =>
      replay(
        c.f,
        (RepoDomain: { getByName(name: string): DomainStub }, token: string) =>
          c.call({ RepoDomain, token }),
      ),
    );
  }
});
