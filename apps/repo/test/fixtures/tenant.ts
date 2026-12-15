// The Tenant Domain's contract fixtures: one or more per caller's route (Account in auth; Repo,
// another Tenant and the merge in repo; the fronts with a principal seal). The world: person's and
// org's Tenants constructed, person owns org (its first owner), member is its member (invited and
// accepted), personRepo is public in person's Tenant and orgRepo private in org's, the org's base
// role is read, person's plan is delivered, person's agent is at grant version 3 with AGENT_GRANT, org's
// agent is unrestricted at version 0, and stranger holds invitation 1 to org. test/tenant-domain.test.ts builds it through the routes.

import type * as Directory from "../../src/tenant/directory/directory.ts";
import type * as Ingest from "../../src/tenant/ingest/ingest.ts";
import type * as Reach from "../../src/tenant/reach/reach.ts";
import type * as Tenant from "../../src/tenant/tenant.ts";
import type * as Usage from "../../src/tenant/usage/usage.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const tenant = (as: keyof typeof ACCOUNTS) => ({
  class: "TenantDomain",
  name: "t" + String(ACCOUNTS[as]),
});

const personRepoEntry: Directory.RepoEntry = {
  repoId: REPOS.personRepo,
  name: "kiosk",
  ownerId: ACCOUNTS.person,
  ownerLogin: "mona",
  visibility: "public",
  createdAt: 0,
  role: null,
};

const limits: Usage.Limits = {
  unlimited: false,
  plan: "free",
  grace: 1.1,
  storageBytes: 1_000_000_000,
  repoCount: 100,
  ciSeconds: 120_000,
};

/** Person's agent's grant in the world: what its owner let it do. */
const AGENT_GRANT: Reach.AgentGrant = {
  scopes: { contents: "write", issues: "read" },
  repos: "all",
  refs: ["refs/heads/agent/*"],
  paths: null,
  expiresAt: null,
};

const TENANT_FIXTURES = {
  accountConstructsAPersonsTenant: {
    name: "Account constructs a person's Tenant",
    method: "POST",
    route: "/",
    path: "/",
    object: tenant("stranger"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { tenantId: ACCOUNTS.stranger, kind: "User", firstOwner: null },
    status: 201,
    answer: { tenantId: ACCOUNTS.stranger, kind: "User", createdAt: 0 },
    match: ["tenantId", "kind"],
  } satisfies Fixture<Tenant.Construct, Tenant.Val>,
  accountConstructsAnOrgsTenant: {
    name: "Account constructs an org's Tenant, with its first owner",
    method: "POST",
    route: "/",
    path: "/",
    object: tenant("newOrg"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: {
      tenantId: ACCOUNTS.newOrg,
      kind: "Organization",
      firstOwner: ACCOUNTS.person,
    },
    status: 201,
    answer: { tenantId: ACCOUNTS.newOrg, kind: "Organization", createdAt: 0 },
    match: ["tenantId", "kind"],
  } satisfies Fixture<Tenant.Construct, Tenant.Val>,
  anOrgWithoutAFirstOwnerIs: {
    name: "an org without a first owner is refused",
    method: "POST",
    route: "/",
    path: "/",
    object: tenant("newOrg"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { tenantId: ACCOUNTS.newOrg, kind: "Organization", firstOwner: null },
    status: 422,
    answer: {
      type: "first-owner",
      message:
        "An organization is created with its first owner, and only an organization.",
    },
    match: ["type"],
  } satisfies Fixture<Tenant.Construct, Tenant.Val>,
  aSecondConstructionIsRefused: {
    name: "a second construction is refused",
    method: "POST",
    route: "/",
    path: "/",
    object: tenant("person"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { tenantId: ACCOUNTS.person, kind: "User", firstOwner: null },
    status: 409,
    answer: {
      type: "constructed",
      message: "This tenant is already constructed.",
    },
    match: ["type"],
  } satisfies Fixture<Tenant.Construct, Tenant.Val>,
  aBodyNamingAnotherTenantIs: {
    name: "a body naming another tenant is refused",
    method: "POST",
    route: "/",
    path: "/",
    object: tenant("stranger"),
    caller: { kind: "service", iss: "auth", purpose: "construct", for: null },
    body: { tenantId: ACCOUNTS.person, kind: "User", firstOwner: null },
    status: 400,
    answer: { type: "wrong-tenant", message: "The body names another tenant." },
    match: ["type"],
  } satisfies Fixture<Tenant.Construct, Tenant.Val>,
  accountDeletesATenantTwice: {
    name: "Account deletes a Tenant, twice",
    method: "DELETE",
    route: "/",
    path: "/",
    object: tenant("stranger"),
    caller: { kind: "service", iss: "auth", purpose: "delete", for: null },
    body: null,
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<null, null>,
  accountDeliversItsPlanAcked: {
    name: "Account delivers its plan, acked",
    method: "POST",
    route: "/replication/deliver",
    path: "/replication/deliver",
    object: tenant("person"),
    caller: { kind: "service", iss: "auth", purpose: "replication", for: null },
    body: {
      stream: { kind: "account", id: ACCOUNTS.person },
      events: [
        {
          type: "account/plan",
          seq: 3,
          at: 0,
          accountId: ACCOUNTS.person,
          limits,
        },
      ],
    },
    status: 200,
    answer: { acked: 3, refused: [] },
    match: ["acked", "refused"],
  } satisfies Fixture<Ingest.DeliverBody, Ingest.DeliverAnswer>,
  aBatchThatSkipsAheadIs: {
    name: "a batch that skips ahead is answered with where to resend from",
    method: "POST",
    route: "/replication/deliver",
    path: "/replication/deliver",
    object: tenant("person"),
    caller: { kind: "service", iss: "repo", purpose: "replication", for: null },
    body: {
      stream: { kind: "repo", id: REPOS.personRepo },
      events: [
        {
          type: "repo/renamed",
          seq: 9,
          at: 0,
          repoId: REPOS.personRepo,
          name: "kiosk-2",
        },
      ],
    },
    status: 200,
    answer: { resendFrom: 2 },
    match: ["resendFrom"],
  } satisfies Fixture<Ingest.DeliverBody, Ingest.DeliverAnswer>,
  accountListsATenantsRepositories: {
    name: "Account lists a Tenant's repositories",
    method: "GET",
    route: "/directory/repos",
    path:
      "/directory/repos?sort=name&ownerId=" +
      String(ACCOUNTS.person) +
      "&limit=100",
    object: tenant("person"),
    caller: { kind: "service", iss: "auth", purpose: "list", for: null },
    body: null,
    status: 200,
    answer: { repos: [personRepoEntry], next: null },
    match: ["repos", "next"],
  } satisfies Fixture<null, Directory.ListReposAnswer>,
  anInboxAsksWhoCanDoWhat: {
    name: "an Inbox's settle asks each actor's role on the org's repositories",
    method: "POST",
    route: "/reach/roles",
    path: "/reach/roles",
    object: tenant("org"),
    caller: { kind: "service", iss: "repo", purpose: "authorize", for: null },
    body: {
      repos: [REPOS.orgRepo],
      accounts: [ACCOUNTS.member, ACCOUNTS.stranger],
    },
    status: 200,
    answer: {
      roles: [
        { repoId: REPOS.orgRepo, accountId: ACCOUNTS.member, role: "read" },
      ],
    },
    match: ["roles"],
  } satisfies Fixture<Reach.RolesBody, Reach.RolesAnswer>,
  acceptanceGrantsWritersAndReaders: {
    name: "acceptance grants a repository's writers and readers at once",
    method: "POST",
    route: "/reach/access/:repoId",
    path: "/reach/access/" + String(REPOS.orgRepo),
    object: tenant("org"),
    caller: { kind: "service", iss: "api", purpose: "acceptance", for: null },
    body: {
      grants: [
        { id: ACCOUNTS.orgAgent, role: "write" },
        { id: ACCOUNTS.stranger, role: "read" },
      ],
    },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<Reach.BulkAccessBody, null>,
  repoResolvesTeamSlugs: {
    name: "Repo resolves code owners' team slugs to ids, leaving out what the org hasn't",
    method: "POST",
    route: "/reach/teams/which",
    path: "/reach/teams/which",
    object: tenant("org"),
    caller: { kind: "service", iss: "repo", purpose: "teams", for: null },
    body: { slugs: ["no-such-team"] },
    status: 200,
    answer: { teams: [] },
    match: ["teams"],
  } satisfies Fixture<Reach.TeamsWhichBody, Reach.TeamsWhichAnswer>,
  repoAsksAMembersRoleOn: {
    name: "Repo asks a member's role on the org's private repository",
    method: "GET",
    route: "/reach/role",
    path:
      "/reach/role?repoId=" +
      String(REPOS.orgRepo) +
      "&accountId=" +
      String(ACCOUNTS.member) +
      "&chain=",
    object: tenant("org"),
    caller: {
      kind: "service",
      iss: "repo",
      purpose: "authorize",
      for: "member",
    },
    body: null,
    status: 200,
    answer: {
      role: "read",
      epoch: 1,
      refs: [],
      paths: [],
      grantVersion: null,
      grant: null,
      teams: [],
    },
    match: ["role"],
  } satisfies Fixture<null, Reach.RoleAnswer>,
  aStrangerReachesNothingPrivate: {
    name: "a stranger reaches nothing private",
    method: "GET",
    route: "/reach/role",
    path:
      "/reach/role?repoId=" +
      String(REPOS.orgRepo) +
      "&accountId=" +
      String(ACCOUNTS.stranger) +
      "&chain=",
    object: tenant("org"),
    caller: {
      kind: "service",
      iss: "repo",
      purpose: "authorize",
      for: "stranger",
    },
    body: null,
    status: 200,
    answer: {
      role: null,
      epoch: 1,
      refs: [],
      paths: [],
      grantVersion: null,
      grant: null,
      teams: [],
    },
    match: ["role"],
  } satisfies Fixture<null, Reach.RoleAnswer>,
  anAgentsRoleIsCappedBy: {
    name: "an agent's role is capped by its chain",
    method: "GET",
    route: "/reach/role",
    path:
      "/reach/role?repoId=" +
      String(REPOS.orgRepo) +
      "&accountId=" +
      String(ACCOUNTS.agent) +
      "&chain=" +
      String(ACCOUNTS.member) +
      "&homeId=" +
      String(ACCOUNTS.person),
    object: tenant("org"),
    caller: {
      kind: "service",
      iss: "repo",
      purpose: "authorize",
      for: "agent",
    },
    body: null,
    status: 200,
    answer: {
      role: null,
      epoch: 1,
      refs: [],
      paths: [],
      grantVersion: 3,
      grant: { ...AGENT_GRANT, version: 3 },
      teams: [],
    },
    match: ["role", "grantVersion", "grant"],
  } satisfies Fixture<null, Reach.RoleAnswer>,
  repoReadsAnAgentsGrant: {
    name: "Repo reads an agent's grant at its home",
    method: "GET",
    route: "/reach/grants/:accountId",
    path: "/reach/grants/" + String(ACCOUNTS.agent),
    object: tenant("person"),
    caller: {
      kind: "service",
      iss: "repo",
      purpose: "authorize",
      for: "agent",
    },
    body: null,
    status: 200,
    answer: { accountId: ACCOUNTS.agent, version: 3, grant: AGENT_GRANT },
    match: ["accountId", "version", "grant"],
  } satisfies Fixture<null, Reach.GrantAnswer>,
  accountAsksWhichAccountsAreThe: {
    name: "Account asks which accounts are the org's members",
    method: "POST",
    route: "/reach/members/which",
    path: "/reach/members/which",
    object: tenant("org"),
    caller: { kind: "service", iss: "auth", purpose: "members", for: null },
    body: { ids: [ACCOUNTS.person, ACCOUNTS.member, ACCOUNTS.stranger] },
    status: 200,
    answer: {
      members: [ACCOUNTS.person, ACCOUNTS.member],
      owners: [ACCOUNTS.person],
    },
    match: ["members", "owners"],
  } satisfies Fixture<Reach.WhichBody, Reach.WhichAnswer>,
  moreIdsThanAPageIs: {
    name: "more ids than a page is refused, not cut",
    method: "POST",
    route: "/reach/members/which",
    path: "/reach/members/which",
    object: tenant("org"),
    caller: { kind: "service", iss: "auth", purpose: "members", for: null },
    body: { ids: Array.from({ length: 101 }, (_, i) => i + 1) },
    status: 422,
    answer: { type: "too-many-ids", message: "At most 100 ids." },
    match: ["type"],
  } satisfies Fixture<Reach.WhichBody, Reach.WhichAnswer>,
  theOrgsOwnerAddsAMember: {
    name: "the org's owner adds a member, pending until they accept",
    method: "PUT",
    route: "/reach/members/:accountId",
    path: "/reach/members/" + String(ACCOUNTS.stranger),
    object: tenant("org"),
    caller: { kind: "seal", as: "person" },
    body: { role: "member" },
    status: 200,
    answer: { accountId: ACCOUNTS.stranger, role: "member", state: "pending" },
    match: ["accountId", "role", "state"],
  } satisfies Fixture<Reach.MemberPut, Reach.Member>,
  theLastOwnerCantBeRemoved: {
    name: "the last owner can't be removed",
    method: "DELETE",
    route: "/reach/members/:accountId",
    path: "/reach/members/" + String(ACCOUNTS.person),
    object: tenant("org"),
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 409,
    answer: {
      type: "last-owner",
      message: "An organization keeps at least one owner.",
    },
    match: ["type"],
  } satisfies Fixture<null, null>,
  anAgentCantBeAMember: {
    name: "an agent can't be a member",
    method: "PUT",
    route: "/reach/members/:accountId",
    path: "/reach/members/" + String(ACCOUNTS.orgAgent),
    object: tenant("org"),
    caller: { kind: "seal", as: "person" },
    body: { role: "member" },
    status: 422,
    answer: {
      type: "not-a-user",
      message: "Only people are members of an organization.",
    },
    match: ["type"],
  } satisfies Fixture<Reach.MemberPut, Reach.Member>,
  aStrangerCantAddMembers: {
    name: "a stranger can't add members",
    method: "PUT",
    route: "/reach/members/:accountId",
    path: "/reach/members/" + String(ACCOUNTS.stranger),
    object: tenant("org"),
    caller: { kind: "seal", as: "stranger" },
    body: { role: "member" },
    status: 404,
    answer: { type: "not-found", message: "Not found." },
    match: ["type"],
  } satisfies Fixture<Reach.MemberPut, Reach.Member>,
  theOrgsOwnerInvitesSomeone: {
    name: "the org's owner invites someone",
    method: "POST",
    route: "/reach/invitations",
    path: "/reach/invitations",
    object: tenant("org"),
    caller: { kind: "seal", as: "person" },
    body: {
      kind: "org",
      repoId: null,
      inviteeId: ACCOUNTS.stranger,
      role: "member",
    },
    status: 201,
    answer: {
      inviteId: 1,
      kind: "org",
      repoId: null,
      inviteeId: ACCOUNTS.stranger,
      role: "member",
      invitedBy: ACCOUNTS.person,
      createdAt: 0,
      expiresAt: 0,
    },
    match: ["kind", "repoId", "inviteeId", "role", "invitedBy"],
  } satisfies Fixture<Reach.InvitationCreate, Reach.Invitation>,
  onlyTheInviteeAccepts: {
    name: "only the invitee accepts",
    method: "POST",
    route: "/reach/invitations/:inviteId/accept",
    path: "/reach/invitations/1/accept",
    object: tenant("org"),
    caller: { kind: "seal", as: "member" },
    body: null,
    status: 403,
    answer: {
      type: "not-the-invitee",
      message: "This invitation is someone else's.",
    },
    match: ["type"],
  } satisfies Fixture<null, Reach.Member>,
  theInviteeAcceptsAndIsA: {
    name: "the invitee accepts, and is a member in the same transaction",
    method: "POST",
    route: "/reach/invitations/:inviteId/accept",
    path: "/reach/invitations/1/accept",
    object: tenant("org"),
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 200,
    answer: { accountId: ACCOUNTS.stranger, role: "member", state: "active" },
    match: ["accountId", "role", "state"],
  } satisfies Fixture<null, Reach.Member>,
  repoReservesRoomForAPush: {
    name: "Repo reserves room for a push",
    method: "POST",
    route: "/usage/reserve",
    path: "/usage/reserve",
    object: tenant("person"),
    caller: { kind: "service", iss: "repo", purpose: "admit", for: "person" },
    body: { repoId: REPOS.personRepo, bytes: 1_000_000, use: "push" },
    status: 200,
    answer: { reservationId: "r1", warnings: [] },
    match: ["warnings"],
  } satisfies Fixture<Usage.ReserveBody, Usage.ReserveAnswer>,
  aPushPastTheLimitIs: {
    name: "a push past the limit is refused, readably",
    method: "POST",
    route: "/usage/reserve",
    path: "/usage/reserve",
    object: tenant("person"),
    caller: { kind: "service", iss: "repo", purpose: "admit", for: "person" },
    body: { repoId: REPOS.personRepo, bytes: 2_000_000_000, use: "push" },
    status: 403,
    answer: {
      type: "over-limit",
      message:
        "This push would pass mona's storage limit. Delete repositories you no longer need (largest: mona/kiosk 1 MB).",
    },
    match: ["type"],
  } satisfies Fixture<Usage.ReserveBody, Usage.ReserveAnswer>,
  repoSettlesThePushTwiceCounted: {
    name: "Repo settles the push, twice, counted once",
    method: "POST",
    route: "/usage/settle",
    path: "/usage/settle",
    object: tenant("person"),
    caller: { kind: "service", iss: "repo", purpose: "usage", for: null },
    body: {
      repoId: REPOS.personRepo,
      id: "push-1",
      reservationId: "r1",
      bytes: 900_000,
    },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<Usage.SettleBody, null>,
  accountReadsUsageForBilling: {
    name: "Account reads usage for billing",
    method: "GET",
    route: "/usage",
    path: "/usage",
    object: tenant("person"),
    caller: { kind: "service", iss: "auth", purpose: "usage", for: null },
    body: null,
    status: 200,
    answer: {
      limits,
      usage: {
        storageBytes: 900_000,
        reservedBytes: 0,
        repoCount: 1,
        ciSeconds: 0,
        period: "2026-12",
        engineSeconds: 0,
      },
      warnings: [],
    },
    match: ["limits", "warnings"],
  } satisfies Fixture<null, Usage.UsageAnswer>,
};

export { AGENT_GRANT, TENANT_FIXTURES };
