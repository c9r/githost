// The merged reads' client against its contract fixtures (as tenant-client.test.ts), over a fake
// service binding.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Reads from "../src/reads/reads.ts";
import * as ReadsClient from "../src/reads/reads-client.ts";
import { replay } from "./client-replay.ts";
import type { Fixture } from "./fixtures/fixture.ts";
import { READS_FIXTURES as F } from "./fixtures/reads.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: Reads.Access) => Promise<unknown>;
}

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  webReadsAMembersRepositories: {
    f: F.webReadsAMembersRepositories,
    call: (a) => ReadsClient.repos(a, { cursor: null, limit: 30 }),
  },
  webAsksWhoCanBeAssigned: {
    f: F.webAsksWhoCanBeAssigned,
    call: (a) =>
      ReadsClient.assignable(a, {
        owner: "kiosk-co",
        name: "ledger",
        q: "",
        limit: 30,
      }),
  },
  webSearchesAMembersRepositories: {
    f: F.webSearchesAMembersRepositories,
    call: (a) => ReadsClient.search(a, { q: "edg", cursor: null, limit: 30 }),
  },
  aCursorOutsideTheWindow: {
    f: F.aCursorOutsideTheWindow,
    call: (a) =>
      ReadsClient.events(a, {
        cursor: "c0",
        limit: 30,
        after: null,
        wait: 0,
        repoId: null,
        actorId: null,
      }),
  },
  theRootAsksItsChildForPages: {
    f: F.theRootAsksItsChildForPages,
    call: (a) => ReadsClient.sources(a, F.theRootAsksItsChildForPages.body),
  },
};

describe("the reads client", () => {
  for (const c of Object.values(CASES)) {
    it(c.f.name, () =>
      replay(
        c.f,
        (namespace: { getByName(name: string): DomainStub }, token: string) =>
          c.call({ RepoService: namespace.getByName(""), token }),
      ),
    );
  }
});
