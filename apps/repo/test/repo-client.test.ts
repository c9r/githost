// The repo aspect's client against its contract fixture (as collab-client.test.ts): the call sends
// exactly the fixture's request and decodes its answer.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as RepoClient from "../src/repo/repo-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS } from "./fixtures/fixture.ts";
import { REPO_FIXTURES as F } from "./fixtures/repo.ts";

describe("the repo client", () => {
  it(F.anyoneReadsAPublicRepository.name, () =>
    replay(
      F.anyoneReadsAPublicRepository,
      (RepoDomain: { getByName(name: string): DomainStub }, token: string) =>
        RepoClient.get({ RepoDomain, token }, REPOS.personRepo),
    ),
  );
});
