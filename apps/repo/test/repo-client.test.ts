// The repo aspect's client against its contract fixture (as collab-client.test.ts): the call sends
// exactly the fixture's request and decodes its answer.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as RefsClient from "../src/refs/refs-client.ts";
import * as RepoClient from "../src/repo/repo-client.ts";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import { replay } from "./client-replay.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixtures/fixture.ts";
import { REPO_FIXTURES as F, WORLD_REPOS } from "./fixtures/repo.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: readonly Case[] = [
  {
    f: F.aReaderPagesTheHistory,
    call: (a) => RefsClient.logBefore(a, R, { limit: 1 }),
  },
  {
    f: F.webListsOneRefsKeptTips,
    call: (a) =>
      RefsClient.listKept(a, R, { ref: "refs/heads/topic", limit: 30 }),
  },
  {
    f: F.webListsDeletedBranches,
    call: (a) => RefsClient.listDeleted(a, R, { limit: 30 }),
  },
  {
    f: F.aWriterRestoresABranch,
    call: (a) => RefsClient.restoreKept(a, R, 3, {}),
  },
  {
    f: F.anyoneReadsAPublicRepository,
    call: (a) => RepoClient.get(a, R),
  },
  {
    f: F.theOwnersAgentEdits,
    call: (a) => RepoClient.edit(a, R, F.theOwnersAgentEdits.body),
  },
  {
    f: F.webEditsOnItsCallersSeal,
    call: (a) => RepoClient.edit(a, R, F.webEditsOnItsCallersSeal.body),
  },
  {
    f: F.aReaderMayNotEdit,
    call: (a) => RepoClient.edit(a, R, F.aReaderMayNotEdit.body),
  },
  {
    f: F.anAgentsHomeAsksWhatItHolds,
    call: (a) => RepoClient.agentWork(a, R, ACCOUNTS.agent),
  },
  {
    f: F.theOwnerDeletes,
    call: (a) => RepoClient.remove(a, WORLD_REPOS.deleted),
  },
  {
    f: F.anOwnerRestoresADeletedRepository,
    call: (a) => RepoClient.restore(a, R),
  },
  {
    f: F.aStrangerCannotRestore,
    call: (a) => RepoClient.restore(a, R),
  },
];

describe("the repo client", () => {
  for (const c of CASES) {
    it(c.f.name, () =>
      replay(
        c.f,
        (RepoDomain: { getByName(name: string): DomainStub }, token: string) =>
          c.call({ RepoDomain, token }),
      ),
    );
  }
});
