// The issues and pulls clients against their contract fixtures (as inbox-client.test.ts): each
// client call sends exactly the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as IssuesClient from "../src/issues/issues-client.ts";
import * as MergeClient from "../src/merge/merge-client.ts";
import * as PullsClient from "../src/pulls/pulls-client.ts";
import { replay } from "./client-replay.ts";
import { COLLAB_FIXTURES as F } from "./fixtures/collab.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";

type Call = (access: IssuesClient.CollabAccess) => Promise<unknown>;

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: Call;
}

const R = REPOS.personRepo;
const HEAD = "d".repeat(40);

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  anyoneListsOpenIssues: {
    f: F.anyoneListsOpenIssues,
    call: (a) => IssuesClient.list(a, R, { state: "open", limit: 30 }),
  },
  anyoneReadsAnIssuePage: {
    f: F.anyoneReadsAnIssuePage,
    call: (a) => IssuesClient.page(a, R, 1, { timelineFrom: 20 }),
  },
  anyoneAsksForLinkFacts: {
    f: F.anyoneAsksForLinkFacts,
    call: (a) => IssuesClient.linkFacts(a, R, [1, 2, 99]),
  },
  theOwnerListsBodyVersions: {
    f: F.theOwnerListsBodyVersions,
    call: (a) => IssuesClient.listVersions(a, R, "issue/1/body"),
  },
  aReaderCantReadAnothersCommentHistory: {
    f: F.aReaderCantReadAnothersCommentHistory,
    call: (a) => IssuesClient.listVersions(a, R, "comment/1"),
  },
  aPersonOpensAnIssue: {
    f: F.aPersonOpensAnIssue,
    call: (a) => IssuesClient.open(a, R, F.aPersonOpensAnIssue.body),
  },
  aStrangerCantLabel: {
    f: F.aStrangerCantLabel,
    call: (a) => IssuesClient.open(a, R, F.aStrangerCantLabel.body),
  },
  anAgentComments: {
    f: F.anAgentComments,
    call: (a) => IssuesClient.commentOn(a, R, 1, F.anAgentComments.body),
  },
  theOwnerRestoresABody: {
    f: F.theOwnerRestoresABody,
    call: (a) =>
      IssuesClient.restoreVersion(a, R, F.theOwnerRestoresABody.body),
  },
  anAgentOpensAPull: {
    f: F.anAgentOpensAPull,
    call: (a) => PullsClient.open(a, R, F.anAgentOpensAPull.body),
  },
  theOwnerApproves: {
    f: F.theOwnerApproves,
    call: (a) => PullsClient.submitReview(a, R, 2, F.theOwnerApproves.body),
  },
  theAuthorCantApprove: {
    f: F.theAuthorCantApprove,
    call: (a) => PullsClient.submitReview(a, R, 2, F.theAuthorCantApprove.body),
  },
  aCommitsPulls: {
    f: F.aCommitsPulls,
    call: (a) => PullsClient.commitPulls(a, R, HEAD),
  },
  anyoneReadsTheMergeBox: {
    f: F.anyoneReadsTheMergeBox,
    call: (a) => MergeClient.readMergeBox(a, R, 2),
  },
  autoMergeIsOffHere: {
    f: F.autoMergeIsOffHere,
    call: (a) => MergeClient.enableAutoMerge(a, R, 2, { method: "squash" }),
  },
  aStrangerCantMerge: {
    f: F.aStrangerCantMerge,
    call: (a) => MergeClient.mergePull(a, R, 2, F.aStrangerCantMerge.body),
  },
  aMergeOfAMovedHeadIsRefused: {
    f: F.aMergeOfAMovedHeadIsRefused,
    call: (a) =>
      MergeClient.mergePull(a, R, 2, F.aMergeOfAMovedHeadIsRefused.body),
  },
  theOwnerTurnsOffAutoMerge: {
    f: F.theOwnerTurnsOffAutoMerge,
    call: (a) => MergeClient.disableAutoMerge(a, R, 2),
  },
};

describe("the issues and pulls clients", () => {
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
