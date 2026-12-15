// The ci client against its contract fixtures (as collab-client.test.ts): each call sends exactly
// the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as CiClient from "../src/ci/ci-client.ts";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import { replay } from "./client-replay.ts";
import { CI_FIXTURES as F } from "./fixtures/ci.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;
const HEAD = "d".repeat(40);

const CASES: Readonly<Record<keyof typeof F, Case>> = {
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
