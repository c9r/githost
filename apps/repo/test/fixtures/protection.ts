// The protection aspect's contract fixtures. The world is collab.ts's: personRepo (`r501`) public and
// owned by person (admin; person's agent holds admin from its owner). A pattern travels as one
// path segment.
import type * as Protection from "../../src/protection/protection.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const AT = 1_765_000_000_000;

/** Release branches: a pull request with two approvals, build from githost's runner, no deletions. */
const releaseWrite: Protection.RuleWrite = {
  reviews: {
    count: 2,
    dismissStale: true,
    lastPush: false,
    codeOwners: false,
  },
  checks: { strict: true, contexts: ["build"], runner: ["build"] },
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  lock: false,
  conversationResolution: true,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

const release: Protection.Val = {
  pattern: "refs/heads/release/*",
  number: 1,
  rule: { ...releaseWrite, blockCreations: false, bypassTeams: [] },
  migrated: false,
  updatedBy: ACCOUNTS.person,
  updatedAt: AT,
};

const PROTECTION_FIXTURES = {
  aStrangerCantReadTheRules: {
    name: "a stranger can read a public repository but not its protection rules",
    method: "GET",
    route: "/protection",
    path: "/protection",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 403,
    answer: {
      type: "forbidden",
      message:
        "changing branch protection or rulesets needs the admin role (you have read) (open a pull request or ask an admin for write access)",
    },
    match: ["type"],
  } satisfies Fixture<null, Protection.Val[]>,
  aStrangerCantProtectABranch: {
    name: "a stranger can't protect a branch: that's an admin's",
    method: "PUT",
    route: "/protection/:pattern",
    path: "/protection/main",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: releaseWrite,
    status: 403,
    answer: {
      type: "forbidden",
      message:
        "changing branch protection or rulesets needs the admin role (you have read) (open a pull request or ask an admin for write access)",
    },
    match: ["type"],
  } satisfies Fixture<Protection.RuleWrite, Protection.Val>,
  theOwnerProtectsReleaseBranches: {
    name: "the owner protects release/*: two approvals and the runner's build",
    method: "PUT",
    route: "/protection/:pattern",
    path: "/protection/release%2F*",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: releaseWrite,
    status: 200,
    answer: release,
    match: ["pattern", "rule", "migrated", "updatedBy"],
  } satisfies Fixture<Protection.RuleWrite, Protection.Val>,
  theOwnerReadsARule: {
    name: "the owner reads release/*'s rule",
    method: "GET",
    route: "/protection/:pattern",
    path: "/protection/release%2F*",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: release,
    match: ["pattern", "rule"],
  } satisfies Fixture<null, Protection.Val>,
  theOwnerReadsABranchsRule: {
    name: "the owner reads release/1.0's protection: release/*'s, the rule that applies to it",
    method: "GET",
    route: "/protection/:pattern",
    path: "/protection/release%2F1.0",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: release,
    match: ["pattern", "rule"],
  } satisfies Fixture<null, Protection.Val>,
  theOwnerListsTheRules: {
    name: "the owner lists every protected pattern with its rule",
    method: "GET",
    route: "/protection",
    path: "/protection",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: [release],
    match: [],
  } satisfies Fixture<null, Protection.Val[]>,
  aStrangerReadsTheRulesAsRulesets: {
    name: "a stranger reads the rules of a public repository, as GitHub's rulesets show them, but not who may bypass them",
    method: "GET",
    route: "/rules",
    path: "/rules?actors=1",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { rules: [release], actors: false },
    match: ["actors"],
  } satisfies Fixture<null, Protection.Rules>,
  theOwnerReadsTheRulesWithActors: {
    name: "the owner reads the rules, and may change them",
    method: "GET",
    route: "/rules",
    path: "/rules?actors=1",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: { rules: [release], actors: true },
    match: ["actors"],
  } satisfies Fixture<null, Protection.Rules>,
  unprotectingWhatIsntProtectedIsRefused: {
    name: "unprotecting a pattern that isn't protected is 404",
    method: "DELETE",
    route: "/protection/:pattern",
    path: "/protection/nowhere",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 404,
    answer: {
      type: "not-found",
      message: "refs/heads/nowhere isn't protected",
    },
    match: ["type", "message"],
  } satisfies Fixture<null, null>,
  theOwnerUnprotectsReleaseBranches: {
    name: "the owner unprotects release/*",
    method: "DELETE",
    route: "/protection/:pattern",
    path: "/protection/release%2F*",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<null, null>,
};

export { PROTECTION_FIXTURES };
