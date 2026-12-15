// The commits client against its contract fixtures (as ci-client.test.ts): each call sends exactly
// the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as CommitsClient from "../src/commits/commits-client.ts";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import { replay } from "./client-replay.ts";
import { COMMITS_FIXTURES as F } from "./fixtures/commits.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  aStrangerCantCommit: {
    f: F.aStrangerCantCommit,
    call: (a) =>
      CommitsClient.commitFiles(a, R, {
        branch: "main",
        edits: [{ path: "README.md", content: "hello\n", base: null }],
      }),
  },
  aCommitWithNoEditsIsRefused: {
    f: F.aCommitWithNoEditsIsRefused,
    call: (a) => CommitsClient.commitFiles(a, R, { branch: "main", edits: [] }),
  },
  aCommitToAMissingBranchIsRefused: {
    f: F.aCommitToAMissingBranchIsRefused,
    call: (a) =>
      CommitsClient.commitFiles(a, R, {
        branch: "nowhere",
        expect: "a".repeat(40),
        edits: [{ path: "README.md", content: "hello\n" }],
      }),
  },
};

describe("the commits client", () => {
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
