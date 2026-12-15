// The releases client against its contract fixtures (as protection-client.test.ts): each call sends
// exactly the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import * as ReleasesClient from "../src/releases/releases-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";
import { RELEASES_FIXTURES as F } from "./fixtures/releases.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  aStrangerCantCreateARelease: {
    f: F.aStrangerCantCreateARelease,
    call: (a) =>
      ReleasesClient.createRelease(a, R, F.aStrangerCantCreateARelease.body),
  },
  theOwnerPublishesARelease: {
    f: F.theOwnerPublishesARelease,
    call: (a) =>
      ReleasesClient.createRelease(a, R, F.theOwnerPublishesARelease.body),
  },
  theOwnerDraftsARelease: {
    f: F.theOwnerDraftsARelease,
    call: (a) =>
      ReleasesClient.createRelease(a, R, F.theOwnerDraftsARelease.body),
  },
  aTagWithAReleaseIsRefused: {
    f: F.aTagWithAReleaseIsRefused,
    call: (a) =>
      ReleasesClient.createRelease(a, R, F.aTagWithAReleaseIsRefused.body),
  },
  aTargetThatIsntABranchIsRefused: {
    f: F.aTargetThatIsntABranchIsRefused,
    call: (a) =>
      ReleasesClient.createRelease(
        a,
        R,
        F.aTargetThatIsntABranchIsRefused.body,
      ),
  },
  aStrangerCantSeeADraft: {
    f: F.aStrangerCantSeeADraft,
    call: (a) => ReleasesClient.getRelease(a, R, { kind: "id", releaseId: 2 }),
  },
  aStrangerReadsTheLatest: {
    f: F.aStrangerReadsTheLatest,
    call: (a) => ReleasesClient.getRelease(a, R, { kind: "latest" }),
  },
  aStrangerReadsAReleaseByTag: {
    f: F.aStrangerReadsAReleaseByTag,
    call: (a) =>
      ReleasesClient.getRelease(a, R, { kind: "tag", tag: "v1.0.0" }),
  },
  aStrangerListsWithoutTheDraft: {
    f: F.aStrangerListsWithoutTheDraft,
    call: (a) => ReleasesClient.listReleases(a, R, { limit: 10 }),
  },
  theOwnerPublishesTheDraft: {
    f: F.theOwnerPublishesTheDraft,
    call: (a) =>
      ReleasesClient.updateRelease(a, R, 2, F.theOwnerPublishesTheDraft.body),
  },
  theOwnerDeletesARelease: {
    f: F.theOwnerDeletesARelease,
    call: (a) => ReleasesClient.deleteRelease(a, R, 1),
  },
  aMissingAssetIsNotFound: {
    f: F.aMissingAssetIsNotFound,
    call: (a) => ReleasesClient.getAsset(a, R, 99),
  },
};

describe("the releases client", () => {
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
