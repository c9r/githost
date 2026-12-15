// The watches client against its contract fixtures (as commits-client.test.ts): each call sends
// exactly the fixture's request and decodes its answer, or throws its error.
import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import * as WatchesClient from "../src/watches/watches-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";
import { WATCHES_FIXTURES as F } from "./fixtures/watches.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  aReaderWatchesAgentsFiles: {
    f: F.aReaderWatchesAgentsFiles,
    call: (a) =>
      WatchesClient.putWatch(a, R, "agents", {
        ref: null,
        paths: ["**/AGENTS.md"],
      }),
  },
  aBadGlobIsRefused: {
    f: F.aBadGlobIsRefused,
    call: (a) =>
      WatchesClient.putWatch(a, R, "up", {
        ref: "main",
        paths: ["../secrets"],
      }),
  },
  aBadRefIsRefused: {
    f: F.aBadRefIsRefused,
    call: (a) =>
      WatchesClient.putWatch(a, R, "up", {
        ref: "refs/heads/../../x",
        paths: ["**/AGENTS.md"],
      }),
  },
  aCallerListsTheirWatches: {
    f: F.aCallerListsTheirWatches,
    call: (a) => WatchesClient.listWatches(a, R),
  },
  removingNoWatchIsNotFound: {
    f: F.removingNoWatchIsNotFound,
    call: (a) => WatchesClient.deleteWatch(a, R, "none"),
  },
  waitingOnNoSuchRunIsNotFound: {
    f: F.waitingOnNoSuchRunIsNotFound,
    call: (a) =>
      WatchesClient.putOnce(a, R, "build", {
        thing: "run/999999",
        why: "then I'll merge",
      }),
  },
  waitingOnACommitNothingBuildsIsDone: {
    f: F.waitingOnACommitNothingBuildsIsDone,
    call: (a) =>
      WatchesClient.putOnce(a, R, "quiet", {
        thing: `commit/${"9".repeat(40)}`,
        why: "then I'll merge",
      }),
  },
};

describe("the watches client", () => {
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
