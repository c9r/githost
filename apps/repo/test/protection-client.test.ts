// The protection client against its contract fixtures (as ci-client.test.ts): each call sends
// exactly the fixture's request and decodes its answer, or throws its error.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { CollabAccess } from "../src/issues/issues-client.ts";
import * as ProtectionClient from "../src/protection/protection-client.ts";
import { replay } from "./client-replay.ts";
import { REPOS, type Fixture } from "./fixtures/fixture.ts";
import { PROTECTION_FIXTURES as F } from "./fixtures/protection.ts";

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: (access: CollabAccess) => Promise<unknown>;
}

const R = REPOS.personRepo;

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  aStrangerCantReadTheRules: {
    f: F.aStrangerCantReadTheRules,
    call: (a) => ProtectionClient.listRules(a, R),
  },
  aStrangerCantProtectABranch: {
    f: F.aStrangerCantProtectABranch,
    call: (a) =>
      ProtectionClient.putRule(
        a,
        R,
        "main",
        F.aStrangerCantProtectABranch.body,
      ),
  },
  theOwnerProtectsReleaseBranches: {
    f: F.theOwnerProtectsReleaseBranches,
    call: (a) =>
      ProtectionClient.putRule(
        a,
        R,
        "release/*",
        F.theOwnerProtectsReleaseBranches.body,
      ),
  },
  theOwnerReadsARule: {
    f: F.theOwnerReadsARule,
    call: (a) => ProtectionClient.getRule(a, R, "release/*"),
  },
  theOwnerReadsABranchsRule: {
    f: F.theOwnerReadsABranchsRule,
    call: (a) => ProtectionClient.getRule(a, R, "release/1.0"),
  },
  theOwnerListsTheRules: {
    f: F.theOwnerListsTheRules,
    call: (a) => ProtectionClient.listRules(a, R),
  },
  aStrangerReadsTheRulesAsRulesets: {
    f: F.aStrangerReadsTheRulesAsRulesets,
    call: (a) => ProtectionClient.readRules(a, R, true),
  },
  theOwnerReadsTheRulesWithActors: {
    f: F.theOwnerReadsTheRulesWithActors,
    call: (a) => ProtectionClient.readRules(a, R, true),
  },
  unprotectingWhatIsntProtectedIsRefused: {
    f: F.unprotectingWhatIsntProtectedIsRefused,
    call: (a) => ProtectionClient.deleteRule(a, R, "nowhere"),
  },
  theOwnerUnprotectsReleaseBranches: {
    f: F.theOwnerUnprotectsReleaseBranches,
    call: (a) => ProtectionClient.deleteRule(a, R, "release/*"),
  },
};

describe("the protection client", () => {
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
