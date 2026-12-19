// The forks clients against their contract fixtures (as overlap-client.test.ts): each call sends
// exactly the fixture's request and decodes its answer.
import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import * as ForksClient from "../src/forks/forks-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS } from "./fixtures/fixture.ts";
import {
  FORKS_FIXTURES as F,
  FORKS_SERVICE_FIXTURES as S,
} from "./fixtures/forks.ts";

type Namespace = { getByName(name: string): DomainStub };

describe("the forks clients", () => {
  it(F.aReaderListsTheForksOfARepositoryWithNone.name, () =>
    replay(
      F.aReaderListsTheForksOfARepositoryWithNone,
      (RepoDomain: Namespace, token) =>
        ForksClient.listForks({ RepoDomain, token }, REPOS.personRepo, {
          perPage: 30,
          cursor: null,
        }),
    ),
  );
  it(F.aReaderAsksHowARepositoryThatIsNoForkStands.name, () =>
    replay(
      F.aReaderAsksHowARepositoryThatIsNoForkStands,
      (RepoDomain: Namespace, token) =>
        ForksClient.upstreamStanding(
          { RepoDomain, token },
          REPOS.personRepo,
          "main",
        ),
    ),
  );
  it(F.theOwnerSyncsARepositoryThatIsNoFork.name, () =>
    replay(
      F.theOwnerSyncsARepositoryThatIsNoFork,
      (RepoDomain: Namespace, token) =>
        ForksClient.mergeUpstream(
          { RepoDomain, token },
          REPOS.personRepo,
          "main",
        ),
    ),
  );
  it(S.aPersonForksARepository.name, () =>
    replay(S.aPersonForksARepository, (ns: Namespace, token) =>
      ForksClient.createFork(
        { RepoService: ns.getByName(""), token },
        S.aPersonForksARepository.body,
      ),
    ),
  );
});
