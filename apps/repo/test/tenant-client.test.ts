// The Tenant client against its contract fixtures: each fixture's request is what the client
// sends, and its answer is what the client returns or throws. Every fixture has a case here (the
// Record below is checked at compile time), or says why the client can't send it.

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Tenant from "../src/tenant/tenant.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";
import { replay } from "./client-replay.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixtures/fixture.ts";
import { TENANT_FIXTURES as F } from "./fixtures/tenant.ts";

type Call = (access: Tenant.DomainAccess) => Promise<unknown>;

/** A fixture and the client call that sends it, or why only a hand-made call can. */
type Case =
  | { readonly f: Fixture<unknown, unknown>; readonly call: Call }
  | { readonly f: Fixture<unknown, unknown>; readonly callee: string };

const person: Tenant.Ref = { tenantId: ACCOUNTS.person };
const org: Tenant.Ref = { tenantId: ACCOUNTS.org };
const stranger: Tenant.Ref = { tenantId: ACCOUNTS.stranger };

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  accountConstructsAPersonsTenant: {
    f: F.accountConstructsAPersonsTenant,
    call: (a) => TenantClient.create(a, F.accountConstructsAPersonsTenant.body),
  },
  accountConstructsAnOrgsTenant: {
    f: F.accountConstructsAnOrgsTenant,
    call: (a) => TenantClient.create(a, F.accountConstructsAnOrgsTenant.body),
  },
  anOrgWithoutAFirstOwnerIs: {
    f: F.anOrgWithoutAFirstOwnerIs,
    call: (a) => TenantClient.create(a, F.anOrgWithoutAFirstOwnerIs.body),
  },
  aSecondConstructionIsRefused: {
    f: F.aSecondConstructionIsRefused,
    call: (a) => TenantClient.create(a, F.aSecondConstructionIsRefused.body),
  },
  aBodyNamingAnotherTenantIs: {
    f: F.aBodyNamingAnotherTenantIs,
    callee:
      "the client addresses the Tenant its body names, so only a hand-made call sends this",
  },
  accountDeletesATenantTwice: {
    f: F.accountDeletesATenantTwice,
    call: (a) => TenantClient.delete(a, stranger),
  },
  accountDeliversItsPlanAcked: {
    f: F.accountDeliversItsPlanAcked,
    call: (a) =>
      TenantClient.deliver(a, person, F.accountDeliversItsPlanAcked.body),
  },
  aBatchThatSkipsAheadIs: {
    f: F.aBatchThatSkipsAheadIs,
    call: (a) => TenantClient.deliver(a, person, F.aBatchThatSkipsAheadIs.body),
  },
  accountListsATenantsRepositories: {
    f: F.accountListsATenantsRepositories,
    call: (a) =>
      TenantClient.listRepos(a, person, {
        ownerId: ACCOUNTS.person,
        sort: "name",
        direction: null,
        cursor: null,
        limit: 100,
      }),
  },
  anInboxAsksWhoCanDoWhat: {
    f: F.anInboxAsksWhoCanDoWhat,
    call: (a) => TenantClient.roles(a, org, F.anInboxAsksWhoCanDoWhat.body),
  },
  apiReachSeesWhatItsViewerMay: {
    f: F.apiReachSeesWhatItsViewerMay,
    call: (a) =>
      TenantClient.roles(a, org, F.apiReachSeesWhatItsViewerMay.body),
  },
  apiReachLearnsNothingForAStranger: {
    f: F.apiReachLearnsNothingForAStranger,
    call: (a) =>
      TenantClient.roles(a, org, F.apiReachLearnsNothingForAStranger.body),
  },
  aCommentBoxAsksOfAnAgent: {
    f: F.aCommentBoxAsksOfAnAgent,
    call: (a) =>
      TenantClient.mentioned(a, org, {
        repoId: REPOS.orgRepo,
        agentId: ACCOUNTS.agent,
        chain: [ACCOUNTS.person],
      }),
  },
  acceptanceGrantsWritersAndReaders: {
    f: F.acceptanceGrantsWritersAndReaders,
    call: (a) =>
      TenantClient.bulkAccess(
        a,
        org,
        REPOS.orgRepo,
        F.acceptanceGrantsWritersAndReaders.body,
      ),
  },
  aMemberReadsTheOrgsFeed: {
    f: F.aMemberReadsTheOrgsFeed,
    call: (a) =>
      TenantClient.feedEvents(a, org, {
        cursor: null,
        limit: 10,
        actorId: null,
        repoId: null,
      }),
  },
  repoAsksWhoAdministersARepository: {
    f: F.repoAsksWhoAdministersARepository,
    call: (a) => TenantClient.approvers(a, org, REPOS.orgRepo, null),
  },
  aMemberAsksWhoCanBeAssigned: {
    f: F.aMemberAsksWhoCanBeAssigned,
    call: (a) => TenantClient.assignable(a, org, REPOS.orgRepo),
  },
  aMemberListsARepositorysPeople: {
    f: F.aMemberListsARepositorysPeople,
    call: (a) =>
      TenantClient.people(a, org, {
        repoId: REPOS.orgRepo,
        affiliation: "all",
        after: null,
        limit: 100,
      }),
  },
  theOwnerListsTheOrgsUsers: {
    f: F.theOwnerListsTheOrgsUsers,
    call: (a) => TenantClient.users(a, org, { after: null, limit: 100 }),
  },
  aMemberPullsTheOrgsRepositories: {
    f: F.aMemberPullsTheOrgsRepositories,
    call: (a) =>
      TenantClient.pull(a, org, {
        kind: "repos",
        cursor: null,
        limit: 30,
        filter: null,
        state: null,
        after: null,
        q: null,
        reviewKind: null,
        repoId: null,
        actorId: null,
        narrow: null,
      }),
  },
  theMergeReadsTheHead: {
    f: F.theMergeReadsTheHead,
    call: (a) => TenantClient.head(a, org),
  },
  theOwnerReadsItsAgentsActivity: {
    f: F.theOwnerReadsItsAgentsActivity,
    call: (a) => TenantClient.feedAgents(a, person),
  },
  aMemberReadsOpenReviews: {
    f: F.aMemberReadsOpenReviews,
    call: (a) =>
      TenantClient.reviews(a, org, {
        filter: "all",
        state: "open",
        repoId: null,
        kind: null,
        q: null,
        cursor: null,
        limit: 10,
      }),
  },
  repoResolvesTeamSlugs: {
    f: F.repoResolvesTeamSlugs,
    call: (a) => TenantClient.teamsWhich(a, org, F.repoResolvesTeamSlugs.body),
  },
  notifyExpandsMentionedTeams: {
    f: F.notifyExpandsMentionedTeams,
    call: (a) =>
      TenantClient.expandTeams(a, org, F.notifyExpandsMentionedTeams.body),
  },
  anOrgTellsAHomeOfASource: {
    f: F.anOrgTellsAHomeOfASource,
    call: (a) =>
      TenantClient.receiveViews(a, person, F.anOrgTellsAHomeOfASource.body),
  },
  theMergeReadsAHomesSources: {
    f: F.theMergeReadsAHomesSources,
    call: (a) => TenantClient.viewSources(a, person),
  },
  aPersonListsTheirAgentsRepositories: {
    f: F.aPersonListsTheirAgentsRepositories,
    call: (a) =>
      TenantClient.agentRepos(a, person, {
        accountId: ACCOUNTS.agent,
        after: null,
        limit: 100,
      }),
  },
  aPersonReadsTheirAgentsActivity: {
    f: F.aPersonReadsTheirAgentsActivity,
    call: (a) =>
      TenantClient.agentActivity(a, person, {
        accountId: ACCOUNTS.agent,
        kinds: [],
        cursor: null,
        limit: 100,
      }),
  },
  theMergeSignsASourceItDoesntHold: {
    f: F.theMergeSignsASourceItDoesntHold,
    call: (a) =>
      TenantClient.putViewSource(
        a,
        person,
        ACCOUNTS.newOrg,
        F.theMergeSignsASourceItDoesntHold.body,
      ),
  },
  authWakeAsksItsAgentsRole: {
    f: F.authWakeAsksItsAgentsRole,
    call: (a) =>
      TenantClient.role(a, org, {
        repoId: REPOS.orgRepo,
        accountId: ACCOUNTS.member,
        chain: [],
        homeId: null,
      }),
  },
  authWakeIsRefusedAnothersRole: {
    f: F.authWakeIsRefusedAnothersRole,
    call: (a) =>
      TenantClient.role(a, org, {
        repoId: REPOS.orgRepo,
        accountId: ACCOUNTS.member,
        chain: [],
        homeId: null,
      }),
  },
  repoAsksAMembersRoleOn: {
    f: F.repoAsksAMembersRoleOn,
    call: (a) =>
      TenantClient.role(a, org, {
        repoId: REPOS.orgRepo,
        accountId: ACCOUNTS.member,
        chain: [],
        homeId: null,
      }),
  },
  aStrangerReachesNothingPrivate: {
    f: F.aStrangerReachesNothingPrivate,
    call: (a) =>
      TenantClient.role(a, org, {
        repoId: REPOS.orgRepo,
        accountId: ACCOUNTS.stranger,
        chain: [],
        homeId: null,
      }),
  },
  anAgentsRoleIsCappedBy: {
    f: F.anAgentsRoleIsCappedBy,
    call: (a) =>
      TenantClient.role(a, org, {
        repoId: REPOS.orgRepo,
        accountId: ACCOUNTS.agent,
        chain: [ACCOUNTS.member],
        homeId: ACCOUNTS.person,
      }),
  },
  aWorkingAgentLeftNothing: {
    f: F.aWorkingAgentLeftNothing,
    call: (a) => TenantClient.stopLeft(a, person, ACCOUNTS.agent),
  },
  repoReadsAnAgentsGrant: {
    f: F.repoReadsAnAgentsGrant,
    call: (a) => TenantClient.grant(a, person, ACCOUNTS.agent),
  },
  accountAsksWhichAccountsAreThe: {
    f: F.accountAsksWhichAccountsAreThe,
    call: (a) =>
      TenantClient.membersWhich(a, org, F.accountAsksWhichAccountsAreThe.body),
  },
  accountPagesTheOrgsOwners: {
    f: F.accountPagesTheOrgsOwners,
    call: (a) =>
      TenantClient.members(a, org, { after: 0, limit: 8, role: "owner" }),
  },
  moreIdsThanAPageIs: {
    f: F.moreIdsThanAPageIs,
    call: (a) => TenantClient.membersWhich(a, org, F.moreIdsThanAPageIs.body),
  },
  theOrgsOwnerAddsAMember: {
    f: F.theOrgsOwnerAddsAMember,
    call: (a) =>
      TenantClient.putMember(
        a,
        org,
        ACCOUNTS.stranger,
        F.theOrgsOwnerAddsAMember.body,
      ),
  },
  theLastOwnerCantBeRemoved: {
    f: F.theLastOwnerCantBeRemoved,
    call: (a) => TenantClient.deleteMember(a, org, ACCOUNTS.person),
  },
  anAgentCantOwnAnOrg: {
    f: F.anAgentCantOwnAnOrg,
    call: (a) =>
      TenantClient.putMember(
        a,
        org,
        ACCOUNTS.orgAgent,
        F.anAgentCantOwnAnOrg.body,
      ),
  },
  aStrangerCantAddMembers: {
    f: F.aStrangerCantAddMembers,
    call: (a) =>
      TenantClient.putMember(
        a,
        org,
        ACCOUNTS.stranger,
        F.aStrangerCantAddMembers.body,
      ),
  },
  theOrgsOwnerInvitesSomeone: {
    f: F.theOrgsOwnerInvitesSomeone,
    call: (a) =>
      TenantClient.createInvitation(a, org, F.theOrgsOwnerInvitesSomeone.body),
  },
  onlyTheInviteeAccepts: {
    f: F.onlyTheInviteeAccepts,
    call: (a) => TenantClient.acceptInvitation(a, org, 1),
  },
  theInviteeAcceptsAndIsA: {
    f: F.theInviteeAcceptsAndIsA,
    call: (a) => TenantClient.acceptInvitation(a, org, 1),
  },
  repoReservesRoomForAPush: {
    f: F.repoReservesRoomForAPush,
    call: (a) =>
      TenantClient.reserve(a, person, F.repoReservesRoomForAPush.body),
  },
  aPushPastTheLimitIs: {
    f: F.aPushPastTheLimitIs,
    call: (a) => TenantClient.reserve(a, person, F.aPushPastTheLimitIs.body),
  },
  repoReservesAnOwnersCreateInTheOrg: {
    f: F.repoReservesAnOwnersCreateInTheOrg,
    call: (a) =>
      TenantClient.reserve(a, org, F.repoReservesAnOwnersCreateInTheOrg.body),
  },
  aStrangersCreateInTheOrgIsRefused: {
    f: F.aStrangersCreateInTheOrgIsRefused,
    call: (a) =>
      TenantClient.reserve(a, org, F.aStrangersCreateInTheOrgIsRefused.body),
  },
  repoSettlesThePushTwiceCounted: {
    f: F.repoSettlesThePushTwiceCounted,
    call: (a) =>
      TenantClient.settle(a, person, F.repoSettlesThePushTwiceCounted.body),
  },
  accountReadsUsageForBilling: {
    f: F.accountReadsUsageForBilling,
    call: (a) => TenantClient.usage(a, person),
  },
  repoTakesPlacesForItsJobs: {
    f: F.repoTakesPlacesForItsJobs,
    call: (a) =>
      TenantClient.askPlaces(a, person, F.repoTakesPlacesForItsJobs.body),
  },
  apiRaisesAPayersJobs: {
    f: F.apiRaisesAPayersJobs,
    call: (a) => TenantClient.setPlaces(a, person, F.apiRaisesAPayersJobs.body),
  },
  aFrontReadsWhatWaits: {
    f: F.aFrontReadsWhatWaits,
    call: (a) => TenantClient.places(a, person),
  },
};

describe("the Tenant client", () => {
  for (const c of Object.values(CASES)) {
    if ("callee" in c) {
      it.skip(c.f.name + " (callee only: " + c.callee + ")");
      continue;
    }
    it(c.f.name, () =>
      replay(
        c.f,
        (
          TenantDomain: { getByName(name: string): DomainStub },
          token: string,
        ) => c.call({ TenantDomain, token }),
      ),
    );
  }
});
