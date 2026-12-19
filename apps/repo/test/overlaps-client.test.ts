// The overlaps client against its contract fixtures (as watches-client.test.ts): each call sends
// exactly the fixture's request and decodes its answer, or throws its error.
import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import * as OverlapsClient from "../src/overlaps/overlaps-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";
import { OVERLAPS_FIXTURES as F } from "./fixtures/overlaps.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: Readonly<Partial<Record<keyof typeof F, Case>>> = {
  aReaderAsksWhoElseChangesAPath: {
    f: F.aReaderAsksWhoElseChangesAPath,
    call: (a) => OverlapsClient.overlapsOnPath(a, R, "src/geo.ts"),
  },
  anAgentAsksAboutItsBranch: {
    f: F.anAgentAsksAboutItsBranch,
    call: (a) => OverlapsClient.overlapsOfRef(a, R, "feature"),
  },
  thePullPageAsksForItsGroups: {
    f: F.thePullPageAsksForItsGroups,
    call: (a) => OverlapsClient.overlapsOfPull(a, R, 1),
  },
};

describe("the overlaps client", () => {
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
