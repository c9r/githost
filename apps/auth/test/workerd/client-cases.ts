// Generated from the fixtures: each one's client call. A fixture without a case here, or one whose
// body its route's client doesn't take, is a compile error.

import { CALLS } from "./client-calls.ts";
import type { AnyFixture, Sent } from "./client-replay.ts";
import { ACCOUNT_FIXTURES as AccountF } from "../fixtures/account.ts";
import { CREDENTIAL_FIXTURES as CredentialF } from "../fixtures/credential.ts";
import { RATELIMIT_FIXTURES as RatelimitF } from "../fixtures/ratelimit.ts";
import { CAPS_FIXTURES as CapsF } from "../fixtures/caps.ts";
import { SERVICE_FIXTURES as ServiceF } from "../fixtures/service.ts";
import { AGENTS_FIXTURES as AgentsF } from "../fixtures/agents.ts";
import { RUNNER_FIXTURES as RunnerF } from "../fixtures/runner.ts";
import { CLAUDE_FIXTURES as ClaudeF } from "../fixtures/claude.ts";
import { CODESPACES_FIXTURES as CodespacesF } from "../fixtures/codespaces.ts";
import { SESSION_FIXTURES as SessionF } from "../fixtures/session.ts";

interface Case {
  readonly f: AnyFixture;
  readonly call: (sent: Sent[]) => Promise<unknown>;
}

const ACCOUNT_CASES: Readonly<Record<keyof typeof AccountF, Case>> = {
  authAsksWhetherAnAccountIsASiteAdministrator: {
    f: AccountF.authAsksWhetherAnAccountIsASiteAdministrator,
    call: (sent) =>
      CALLS["GET /site-admin"](
        AccountF.authAsksWhetherAnAccountIsASiteAdministrator,
        sent,
      ),
  },
  aRecoveryWorkerdCanTMakeIsRefused: {
    f: AccountF.aRecoveryWorkerdCanTMakeIsRefused,
    call: (sent) =>
      CALLS["POST /pitr"](AccountF.aRecoveryWorkerdCanTMakeIsRefused, sent),
  },
  aRecoveryIsApisAdministratorsAlone: {
    f: AccountF.aRecoveryIsApisAdministratorsAlone,
    call: (sent) =>
      CALLS["POST /pitr"](AccountF.aRecoveryIsApisAdministratorsAlone, sent),
  },
  anAgentAsksWhoItIsItsAccountSessionAndBudget: {
    f: AccountF.anAgentAsksWhoItIsItsAccountSessionAndBudget,
    call: (sent) =>
      CALLS["GET /whoami"](
        AccountF.anAgentAsksWhoItIsItsAccountSessionAndBudget,
        sent,
      ),
  },
  aPersonAsksWhoTheyAreNoSessionNoBudget: {
    f: AccountF.aPersonAsksWhoTheyAreNoSessionNoBudget,
    call: (sent) =>
      CALLS["GET /whoami"](
        AccountF.aPersonAsksWhoTheyAreNoSessionNoBudget,
        sent,
      ),
  },
  whoamiIsTheAccountItselfOnly: {
    f: AccountF.whoamiIsTheAccountItselfOnly,
    call: (sent) =>
      CALLS["GET /whoami"](AccountF.whoamiIsTheAccountItselfOnly, sent),
  },
  constructAPerson: {
    f: AccountF.constructAPerson,
    call: (sent) => CALLS["POST /"](AccountF.constructAPerson, sent),
  },
  constructAnAgentWithItsOwner: {
    f: AccountF.constructAnAgentWithItsOwner,
    call: (sent) =>
      CALLS["POST /"](AccountF.constructAnAgentWithItsOwner, sent),
  },
  constructAnOrganizationWithItsFirstOwner: {
    f: AccountF.constructAnOrganizationWithItsFirstOwner,
    call: (sent) =>
      CALLS["POST /"](AccountF.constructAnOrganizationWithItsFirstOwner, sent),
  },
  aSecondConstructionIsRefused: {
    f: AccountF.aSecondConstructionIsRefused,
    call: (sent) =>
      CALLS["POST /"](AccountF.aSecondConstructionIsRefused, sent),
  },
  constructionFromAFrontIsRefused: {
    f: AccountF.constructionFromAFrontIsRefused,
    call: (sent) =>
      CALLS["POST /"](AccountF.constructionFromAFrontIsRefused, sent),
  },
  anyoneSeesThePublicProfile: {
    f: AccountF.anyoneSeesThePublicProfile,
    call: (sent) => CALLS["GET /"](AccountF.anyoneSeesThePublicProfile, sent),
  },
  theAccountItselfSeesEverything: {
    f: AccountF.theAccountItselfSeesEverything,
    call: (sent) =>
      CALLS["GET /"](AccountF.theAccountItselfSeesEverything, sent),
  },
  aNeverMadeAccountIs404TheSameForEveryone: {
    f: AccountF.aNeverMadeAccountIs404TheSameForEveryone,
    call: (sent) =>
      CALLS["GET /"](AccountF.aNeverMadeAccountIs404TheSameForEveryone, sent),
  },
  theAccountChangesItsOwnProfile: {
    f: AccountF.theAccountChangesItsOwnProfile,
    call: (sent) =>
      CALLS["PATCH /"](AccountF.theAccountChangesItsOwnProfile, sent),
  },
  aStrangerCanTChangeIt: {
    f: AccountF.aStrangerCanTChangeIt,
    call: (sent) => CALLS["PATCH /"](AccountF.aStrangerCanTChangeIt, sent),
  },
  anAdministratorMakesAnother: {
    f: AccountF.anAdministratorMakesAnother,
    call: (sent) =>
      CALLS["PUT /site-admin"](AccountF.anAdministratorMakesAnother, sent),
  },
  anAdministratorOnAFineGrainedTokenCanT: {
    f: AccountF.anAdministratorOnAFineGrainedTokenCanT,
    call: (sent) =>
      CALLS["PUT /site-admin"](
        AccountF.anAdministratorOnAFineGrainedTokenCanT,
        sent,
      ),
  },
};

const CREDENTIAL_CASES: Readonly<Record<keyof typeof CredentialF, Case>> = {
  theTokensALeavingMemberMadeEnd: {
    f: CredentialF.theTokensALeavingMemberMadeEnd,
    call: (sent) =>
      CALLS["POST /tokens/made-by"](
        CredentialF.theTokensALeavingMemberMadeEnd,
        sent,
      ),
  },
  aLeakedHashThatNamesNothingIsCounted: {
    f: CredentialF.aLeakedHashThatNamesNothingIsCounted,
    call: (sent) =>
      CALLS["POST /credential/leaked"](
        CredentialF.aLeakedHashThatNamesNothingIsCounted,
        sent,
      ),
  },
  repoEndsLeakedCredentialsThroughAuthService: {
    f: CredentialF.repoEndsLeakedCredentialsThroughAuthService,
    call: (sent) =>
      CALLS["POST /service/credential/leaked"](
        CredentialF.repoEndsLeakedCredentialsThroughAuthService,
        sent,
      ),
  },
  gitVerifiesAPersonalTokenThroughAuthService: {
    f: CredentialF.gitVerifiesAPersonalTokenThroughAuthService,
    call: (sent) =>
      CALLS["POST /service/credentials/verify"](
        CredentialF.gitVerifiesAPersonalTokenThroughAuthService,
        sent,
      ),
  },
  aRevokedTokenThroughAuthServiceIsBadCredentials: {
    f: CredentialF.aRevokedTokenThroughAuthServiceIsBadCredentials,
    call: (sent) =>
      CALLS["POST /service/credentials/verify"](
        CredentialF.aRevokedTokenThroughAuthServiceIsBadCredentials,
        sent,
      ),
  },
  verifyAPersonalTokenASealForTheNamedObjectsCharged: {
    f: CredentialF.verifyAPersonalTokenASealForTheNamedObjectsCharged,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.verifyAPersonalTokenASealForTheNamedObjectsCharged,
        sent,
      ),
  },
  verifyASessionNoTokenLimits: {
    f: CredentialF.verifyASessionNoTokenLimits,
    call: (sent) =>
      CALLS["POST /verify"](CredentialF.verifyASessionNoTokenLimits, sent),
  },
  anAdministratorSWebSessionTheViewerHintShowsItForDisplayOnly: {
    f: CredentialF.anAdministratorSWebSessionTheViewerHintShowsItForDisplayOnly,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.anAdministratorSWebSessionTheViewerHintShowsItForDisplayOnly,
        sent,
      ),
  },
  anAgentWhoseGrantHasExpiredIsRefusedAtVerifyNeverSealedWithoutOne: {
    f: CredentialF.anAgentWhoseGrantHasExpiredIsRefusedAtVerifyNeverSealedWithoutOne,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.anAgentWhoseGrantHasExpiredIsRefusedAtVerifyNeverSealedWithoutOne,
        sent,
      ),
  },
  gitVerifiesATokenForRepoTheSealNamesTheWorkerNotAnObject: {
    f: CredentialF.gitVerifiesATokenForRepoTheSealNamesTheWorkerNotAnObject,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.gitVerifiesATokenForRepoTheSealNamesTheWorkerNotAnObject,
        sent,
      ),
  },
  aTokenWhoseTailWasChangedToAnotherAccountSIdIsRefusedThere: {
    f: CredentialF.aTokenWhoseTailWasChangedToAnotherAccountSIdIsRefusedThere,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.aTokenWhoseTailWasChangedToAnotherAccountSIdIsRefusedThere,
        sent,
      ),
  },
  aRevokedTokenIsTheOne401: {
    f: CredentialF.aRevokedTokenIsTheOne401,
    call: (sent) =>
      CALLS["POST /verify"](CredentialF.aRevokedTokenIsTheOne401, sent),
  },
  aSealAsTheBearerIsRefusedVerifyTakesRawTokensOnly: {
    f: CredentialF.aSealAsTheBearerIsRefusedVerifyTakesRawTokensOnly,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.aSealAsTheBearerIsRefusedVerifyTakesRawTokensOnly,
        sent,
      ),
  },
  anAudThatIsnT1To5WorkersIsTheCallerSError: {
    f: CredentialF.anAudThatIsnT1To5WorkersIsTheCallerSError,
    call: (sent) =>
      CALLS["POST /verify"](
        CredentialF.anAudThatIsnT1To5WorkersIsTheCallerSError,
        sent,
      ),
  },
  signInWithAFullPersonalToken: {
    f: CredentialF.signInWithAFullPersonalToken,
    call: (sent) =>
      CALLS["POST /sessions"](CredentialF.signInWithAFullPersonalToken, sent),
  },
  aFineGrainedTokenCanTSignIn: {
    f: CredentialF.aFineGrainedTokenCanTSignIn,
    call: (sent) =>
      CALLS["POST /sessions"](CredentialF.aFineGrainedTokenCanTSignIn, sent),
  },
  authSSignInOpensASessionForTheAccountItResolved: {
    f: CredentialF.authSSignInOpensASessionForTheAccountItResolved,
    call: (sent) =>
      CALLS["POST /sessions/oidc"](
        CredentialF.authSSignInOpensASessionForTheAccountItResolved,
        sent,
      ),
  },
  signOutWithTheSessionSOwnToken: {
    f: CredentialF.signOutWithTheSessionSOwnToken,
    call: (sent) =>
      CALLS["DELETE /sessions/current"](
        CredentialF.signOutWithTheSessionSOwnToken,
        sent,
      ),
  },
  theAccountListsItsTokens: {
    f: CredentialF.theAccountListsItsTokens,
    call: (sent) =>
      CALLS["GET /tokens"](CredentialF.theAccountListsItsTokens, sent),
  },
  aStrangerCanTListThem: {
    f: CredentialF.aStrangerCanTListThem,
    call: (sent) =>
      CALLS["GET /tokens"](CredentialF.aStrangerCanTListThem, sent),
  },
  makeAFineGrainedToken: {
    f: CredentialF.makeAFineGrainedToken,
    call: (sent) =>
      CALLS["POST /tokens"](CredentialF.makeAFineGrainedToken, sent),
  },
  makeAFullTokenFromASession: {
    f: CredentialF.makeAFullTokenFromASession,
    call: (sent) =>
      CALLS["POST /tokens/full"](CredentialF.makeAFullTokenFromASession, sent),
  },
  aFullTokenMakesNoFullToken: {
    f: CredentialF.aFullTokenMakesNoFullToken,
    call: (sent) =>
      CALLS["POST /tokens/full"](CredentialF.aFullTokenMakesNoFullToken, sent),
  },
  noSuchApp: {
    f: CredentialF.noSuchApp,
    call: (sent) => CALLS["GET /apps/:appId"](CredentialF.noSuchApp, sent),
  },
  noSuchDeviceCode: {
    f: CredentialF.noSuchDeviceCode,
    call: (sent) =>
      CALLS["POST /device/look"](CredentialF.noSuchDeviceCode, sent),
  },
  approveNoSuchDeviceCode: {
    f: CredentialF.approveNoSuchDeviceCode,
    call: (sent) =>
      CALLS["POST /device/approve"](CredentialF.approveNoSuchDeviceCode, sent),
  },
  denyNoSuchDeviceCode: {
    f: CredentialF.denyNoSuchDeviceCode,
    call: (sent) =>
      CALLS["POST /device/deny"](CredentialF.denyNoSuchDeviceCode, sent),
  },
  theAgentsWhoseTokensEnd: {
    f: CredentialF.theAgentsWhoseTokensEnd,
    call: (sent) =>
      CALLS["GET /tokens/ending"](CredentialF.theAgentsWhoseTokensEnd, sent),
  },
  aPersonForgetsAnAgentsEnd: {
    f: CredentialF.aPersonForgetsAnAgentsEnd,
    call: (sent) =>
      CALLS["DELETE /tokens/ending/:id"](
        CredentialF.aPersonForgetsAnAgentsEnd,
        sent,
      ),
  },
  aPersonCarriesAgentsOn: {
    f: CredentialF.aPersonCarriesAgentsOn,
    call: (sent) =>
      CALLS["PUT /tokens/ending"](CredentialF.aPersonCarriesAgentsOn, sent),
  },
  anAgentWithATokenThatNeverEndsIsntCarriedOn: {
    f: CredentialF.anAgentWithATokenThatNeverEndsIsntCarriedOn,
    call: (sent) =>
      CALLS["PUT /tokens/end"](
        CredentialF.anAgentWithATokenThatNeverEndsIsntCarriedOn,
        sent,
      ),
  },
  anAgentTellsItsPersonItsTokensEnd: {
    f: CredentialF.anAgentTellsItsPersonItsTokensEnd,
    call: (sent) =>
      CALLS["POST /tokens/ending"](
        CredentialF.anAgentTellsItsPersonItsTokensEnd,
        sent,
      ),
  },
  theAgentsATokenMade: {
    f: CredentialF.theAgentsATokenMade,
    call: (sent) =>
      CALLS["GET /tokens/:tokenId/agents"](
        CredentialF.theAgentsATokenMade,
        sent,
      ),
  },
  authRecordsAnAgentUnderAToken: {
    f: CredentialF.authRecordsAnAgentUnderAToken,
    call: (sent) =>
      CALLS["POST /tokens/:tokenId/agents"](
        CredentialF.authRecordsAnAgentUnderAToken,
        sent,
      ),
  },
  theRunnersATokenRegistered: {
    f: CredentialF.theRunnersATokenRegistered,
    call: (sent) =>
      CALLS["GET /tokens/:tokenId/runners"](
        CredentialF.theRunnersATokenRegistered,
        sent,
      ),
  },
  authRecordsARunnerUnderAToken: {
    f: CredentialF.authRecordsARunnerUnderAToken,
    call: (sent) =>
      CALLS["POST /tokens/:tokenId/runners"](
        CredentialF.authRecordsARunnerUnderAToken,
        sent,
      ),
  },
  anAgentSPersonOwnerRevokesTheAgentSToken: {
    f: CredentialF.anAgentSPersonOwnerRevokesTheAgentSToken,
    call: (sent) =>
      CALLS["DELETE /tokens/:tokenId"](
        CredentialF.anAgentSPersonOwnerRevokesTheAgentSToken,
        sent,
      ),
  },
  aPersonSignsOutEverywhere: {
    f: CredentialF.aPersonSignsOutEverywhere,
    call: (sent) =>
      CALLS["DELETE /credentials"](CredentialF.aPersonSignsOutEverywhere, sent),
  },
};

const RATELIMIT_CASES: Readonly<Record<keyof typeof RatelimitF, Case>> = {
  aFrontChargesARequestOnASealItHolds: {
    f: RatelimitF.aFrontChargesARequestOnASealItHolds,
    call: (sent) =>
      CALLS["POST /rate/charge"](
        RatelimitF.aFrontChargesARequestOnASealItHolds,
        sent,
      ),
  },
  aChargeOnARevokedCredentialIsRefused: {
    f: RatelimitF.aChargeOnARevokedCredentialIsRefused,
    call: (sent) =>
      CALLS["POST /rate/charge"](
        RatelimitF.aChargeOnARevokedCredentialIsRefused,
        sent,
      ),
  },
  aChargeOnAnotherAccountSSealIsRefused: {
    f: RatelimitF.aChargeOnAnotherAccountSSealIsRefused,
    call: (sent) =>
      CALLS["POST /rate/charge"](
        RatelimitF.aChargeOnAnotherAccountSSealIsRefused,
        sent,
      ),
  },
  gitChargesACachedSealThroughAuthService: {
    f: RatelimitF.gitChargesACachedSealThroughAuthService,
    call: (sent) =>
      CALLS["POST /service/rate/charge"](
        RatelimitF.gitChargesACachedSealThroughAuthService,
        sent,
      ),
  },
  gitSChargeOnARevokedCredentialIsRefused: {
    f: RatelimitF.gitSChargeOnARevokedCredentialIsRefused,
    call: (sent) =>
      CALLS["POST /service/rate/charge"](
        RatelimitF.gitSChargeOnARevokedCredentialIsRefused,
        sent,
      ),
  },
  aServiceChargeNotOnASealIsForbidden: {
    f: RatelimitF.aServiceChargeNotOnASealIsForbidden,
    call: (sent) =>
      CALLS["POST /service/rate/charge"](
        RatelimitF.aServiceChargeNotOnASealIsForbidden,
        sent,
      ),
  },
  aFrontChargesAConditionalRequestThatAnswered200: {
    f: RatelimitF.aFrontChargesAConditionalRequestThatAnswered200,
    call: (sent) =>
      CALLS["POST /rate/late"](
        RatelimitF.aFrontChargesAConditionalRequestThatAnswered200,
        sent,
      ),
  },
  aLateChargeForAnotherAccountIsRefused: {
    f: RatelimitF.aLateChargeForAnotherAccountIsRefused,
    call: (sent) =>
      CALLS["POST /rate/late"](
        RatelimitF.aLateChargeForAnotherAccountIsRefused,
        sent,
      ),
  },
  anAdministratorReadsTheBuckets: {
    f: RatelimitF.anAdministratorReadsTheBuckets,
    call: (sent) =>
      CALLS["GET /rate"](RatelimitF.anAdministratorReadsTheBuckets, sent),
  },
  anAgentSPersonOwnerCapsCore: {
    f: RatelimitF.anAgentSPersonOwnerCapsCore,
    call: (sent) =>
      CALLS["PUT /rate"](RatelimitF.anAgentSPersonOwnerCapsCore, sent),
  },
  anOwnerCanTSetTheSecondaryLimit: {
    f: RatelimitF.anOwnerCanTSetTheSecondaryLimit,
    call: (sent) =>
      CALLS["PUT /rate"](RatelimitF.anOwnerCanTSetTheSecondaryLimit, sent),
  },
  anAgentLeasesFromItsOwnerSSharedBucket: {
    f: RatelimitF.anAgentLeasesFromItsOwnerSSharedBucket,
    call: (sent) =>
      CALLS["POST /rate/lease"](
        RatelimitF.anAgentLeasesFromItsOwnerSSharedBucket,
        sent,
      ),
  },
  aStrangerCanTLeaseFromIt: {
    f: RatelimitF.aStrangerCanTLeaseFromIt,
    call: (sent) =>
      CALLS["POST /rate/lease"](RatelimitF.aStrangerCanTLeaseFromIt, sent),
  },
  aFrontResolvesOwnerNameAtTheOwner: {
    f: RatelimitF.aFrontResolvesOwnerNameAtTheOwner,
    call: (sent) =>
      CALLS["GET /agents/:name"](
        RatelimitF.aFrontResolvesOwnerNameAtTheOwner,
        sent,
      ),
  },
  aMadeUpNameIsTheSame404AsAHiddenOne: {
    f: RatelimitF.aMadeUpNameIsTheSame404AsAHiddenOne,
    call: (sent) =>
      CALLS["GET /agents/:name"](
        RatelimitF.aMadeUpNameIsTheSame404AsAHiddenOne,
        sent,
      ),
  },
};

const SERVICE_CASES: Readonly<Record<keyof typeof ServiceF, Case>> = {
  acceptanceAgent: {
    f: ServiceF.acceptanceAgent,
    call: (sent) =>
      CALLS["POST /service/acceptance/agents"](ServiceF.acceptanceAgent, sent),
  },
  acceptanceAgentBadName: {
    f: ServiceF.acceptanceAgentBadName,
    call: (sent) =>
      CALLS["POST /service/acceptance/agents"](
        ServiceF.acceptanceAgentBadName,
        sent,
      ),
  },
  info: {
    f: ServiceF.info,
    call: (sent) => CALLS["GET /service/signin/info"](ServiceF.info, sent),
  },
  settings: {
    f: ServiceF.settings,
    call: (sent) =>
      CALLS["GET /service/signin/settings"](ServiceF.settings, sent),
  },
  settingsRefused: {
    f: ServiceF.settingsRefused,
    call: (sent) =>
      CALLS["GET /service/signin/settings"](ServiceF.settingsRefused, sent),
  },
  policy: {
    f: ServiceF.policy,
    call: (sent) =>
      CALLS["PUT /service/signin/settings"](ServiceF.policy, sent),
  },
  policyKeepingVerified: {
    f: ServiceF.policyKeepingVerified,
    call: (sent) =>
      CALLS["PUT /service/signin/settings"](
        ServiceF.policyKeepingVerified,
        sent,
      ),
  },
  instance: {
    f: ServiceF.instance,
    call: (sent) =>
      CALLS["PUT /service/signin/instance"](ServiceF.instance, sent),
  },
  invite: {
    f: ServiceF.invite,
    call: (sent) =>
      CALLS["POST /service/signin/invites"](ServiceF.invite, sent),
  },
  uninvite: {
    f: ServiceF.uninvite,
    call: (sent) =>
      CALLS["DELETE /service/signin/invites/:email"](ServiceF.uninvite, sent),
  },
  signInLink: {
    f: ServiceF.signInLink,
    call: (sent) =>
      CALLS["POST /service/signin/links"](ServiceF.signInLink, sent),
  },
  signInLinkRevoke: {
    f: ServiceF.signInLinkRevoke,
    call: (sent) =>
      CALLS["DELETE /service/signin/links/:login"](
        ServiceF.signInLinkRevoke,
        sent,
      ),
  },
  siteAdmin: {
    f: ServiceF.siteAdmin,
    call: (sent) => CALLS["GET /service/site-admin"](ServiceF.siteAdmin, sent),
  },
  siteAdminRefused: {
    f: ServiceF.siteAdminRefused,
    call: (sent) =>
      CALLS["GET /service/site-admin"](ServiceF.siteAdminRefused, sent),
  },
  identityRestore: {
    f: ServiceF.identityRestore,
    call: (sent) =>
      CALLS["POST /service/signin/accounts/:login/identities"](
        ServiceF.identityRestore,
        sent,
      ),
  },
  identities: {
    f: ServiceF.identities,
    call: (sent) =>
      CALLS["GET /service/signin/identities"](ServiceF.identities, sent),
  },
  unlinkLast: {
    f: ServiceF.unlinkLast,
    call: (sent) =>
      CALLS["DELETE /service/signin/identities/:provider/:subject"](
        ServiceF.unlinkLast,
        sent,
      ),
  },
  createOrg: {
    f: ServiceF.createOrg,
    call: (sent) => CALLS["POST /service/accounts"](ServiceF.createOrg, sent),
  },
  createTaken: {
    f: ServiceF.createTaken,
    call: (sent) => CALLS["POST /service/accounts"](ServiceF.createTaken, sent),
  },
  createPersonRefused: {
    f: ServiceF.createPersonRefused,
    call: (sent) =>
      CALLS["POST /service/accounts"](ServiceF.createPersonRefused, sent),
  },
  consent: {
    f: ServiceF.consent,
    call: (sent) =>
      CALLS["POST /service/oauth/consent"](ServiceF.consent, sent),
  },
  connections: {
    f: ServiceF.connections,
    call: (sent) =>
      CALLS["GET /service/connections"](ServiceF.connections, sent),
  },
  disconnect: {
    f: ServiceF.disconnect,
    call: (sent) =>
      CALLS["DELETE /service/connections/:id"](ServiceF.disconnect, sent),
  },
};

const AGENTS_CASES: Readonly<Record<keyof typeof AgentsF, Case>> = {
  adopt: {
    f: AgentsF.adopt,
    call: (sent) => CALLS["PUT /creator"](AgentsF.adopt, sent),
  },
  memberLeft: {
    f: AgentsF.memberLeft,
    call: (sent) => CALLS["POST /agents/member-left"](AgentsF.memberLeft, sent),
  },
  treeNear: {
    f: AgentsF.treeNear,
    call: (sent) => CALLS["GET /tree"](AgentsF.treeNear, sent),
  },
  treeFar: {
    f: AgentsF.treeFar,
    call: (sent) => CALLS["GET /tree"](AgentsF.treeFar, sent),
  },
  narrowGrant: {
    f: AgentsF.narrowGrant,
    call: (sent) => CALLS["PUT /grant"](AgentsF.narrowGrant, sent),
  },
  staleGrant: {
    f: AgentsF.staleGrant,
    call: (sent) => CALLS["PUT /grant"](AgentsF.staleGrant, sent),
  },
  create: {
    f: AgentsF.create,
    call: (sent) => CALLS["POST /agents"](AgentsF.create, sent),
  },
  createTaken: {
    f: AgentsF.createTaken,
    call: (sent) => CALLS["POST /agents"](AgentsF.createTaken, sent),
  },
  createElsewhere: {
    f: AgentsF.createElsewhere,
    call: (sent) => CALLS["POST /agents"](AgentsF.createElsewhere, sent),
  },
  rebuild: {
    f: AgentsF.rebuild,
    call: (sent) => CALLS["POST /agents/restore"](AgentsF.rebuild, sent),
  },
  placeholder: {
    f: AgentsF.placeholder,
    call: (sent) =>
      CALLS["POST /agents/placeholders"](AgentsF.placeholder, sent),
  },
  list: {
    f: AgentsF.list,
    call: (sent) => CALLS["GET /agents"](AgentsF.list, sent),
  },
  tree: {
    f: AgentsF.tree,
    call: (sent) => CALLS["GET /agents"](AgentsF.tree, sent),
  },
  retire: {
    f: AgentsF.retire,
    call: (sent) => CALLS["POST /retire"](AgentsF.retire, sent),
  },
  replaceTokens: {
    f: AgentsF.replaceTokens,
    call: (sent) => CALLS["POST /tokens/replace"](AgentsF.replaceTokens, sent),
  },
  child: {
    f: AgentsF.child,
    call: (sent) => CALLS["POST /tree/children"](AgentsF.child, sent),
  },
  narrow: {
    f: AgentsF.narrow,
    call: (sent) => CALLS["POST /tree/narrow"](AgentsF.narrow, sent),
  },
  making: {
    f: AgentsF.making,
    call: (sent) => CALLS["POST /tree/making"](AgentsF.making, sent),
  },
  rechain: {
    f: AgentsF.rechain,
    call: (sent) => CALLS["POST /tree/rechain"](AgentsF.rechain, sent),
  },
  markListed: {
    f: AgentsF.markListed,
    call: (sent) => CALLS["PUT /agents/listed"](AgentsF.markListed, sent),
  },
  code: {
    f: AgentsF.code,
    call: (sent) => CALLS["POST /connector/codes"](AgentsF.code, sent),
  },
};

const RUNNER_CASES: Readonly<Record<keyof typeof RunnerF, Case>> = {
  register: {
    f: RunnerF.register,
    call: (sent) => CALLS["POST /runners"](RunnerF.register, sent),
  },
  registerOrg: {
    f: RunnerF.registerOrg,
    call: (sent) => CALLS["POST /runners"](RunnerF.registerOrg, sent),
  },
  registerElsewhere: {
    f: RunnerF.registerElsewhere,
    call: (sent) => CALLS["POST /runners"](RunnerF.registerElsewhere, sent),
  },
  list: {
    f: RunnerF.list,
    call: (sent) => CALLS["GET /runners"](RunnerF.list, sent),
  },
  get: {
    f: RunnerF.get,
    call: (sent) => CALLS["GET /runners/:id"](RunnerF.get, sent),
  },
  getMissing: {
    f: RunnerF.getMissing,
    call: (sent) => CALLS["GET /runners/:id"](RunnerF.getMissing, sent),
  },
  resize: {
    f: RunnerF.resize,
    call: (sent) => CALLS["PUT /runners/:id/capacity"](RunnerF.resize, sent),
  },
  capacity: {
    f: RunnerF.capacity,
    call: (sent) => CALLS["PUT /runners/:id/capacity"](RunnerF.capacity, sent),
  },
  allowAgent: {
    f: RunnerF.allowAgent,
    call: (sent) =>
      CALLS["PUT /runners/:id/allowed/:accountId"](RunnerF.allowAgent, sent),
  },
  allowedList: {
    f: RunnerF.allowedList,
    call: (sent) =>
      CALLS["GET /runners/:id/allowed"](RunnerF.allowedList, sent),
  },
  disallow: {
    f: RunnerF.disallow,
    call: (sent) =>
      CALLS["DELETE /runners/:id/allowed/:accountId"](RunnerF.disallow, sent),
  },
  remove: {
    f: RunnerF.remove,
    call: (sent) => CALLS["DELETE /runners/:id"](RunnerF.remove, sent),
  },
  verifyRunner: {
    f: RunnerF.verifyRunner,
    call: (sent) => CALLS["POST /runner/verify"](RunnerF.verifyRunner, sent),
  },
  verifyOrgRunner: {
    f: RunnerF.verifyOrgRunner,
    call: (sent) => CALLS["POST /runner/verify"](RunnerF.verifyOrgRunner, sent),
  },
  verifyRemoved: {
    f: RunnerF.verifyRemoved,
    call: (sent) => CALLS["POST /runner/verify"](RunnerF.verifyRemoved, sent),
  },
  verifyPersonal: {
    f: RunnerF.verifyPersonal,
    call: (sent) => CALLS["POST /runner/verify"](RunnerF.verifyPersonal, sent),
  },
  leave: {
    f: RunnerF.leave,
    call: (sent) => CALLS["POST /runner/leave"](RunnerF.leave, sent),
  },
  leaveRemoved: {
    f: RunnerF.leaveRemoved,
    call: (sent) => CALLS["POST /runner/leave"](RunnerF.leaveRemoved, sent),
  },
  verifyNoContainer: {
    f: RunnerF.verifyNoContainer,
    call: (sent) =>
      CALLS["POST /runner/container"](RunnerF.verifyNoContainer, sent),
  },
  pick: {
    f: RunnerF.pick,
    call: (sent) => CALLS["POST /runners/pick"](RunnerF.pick, sent),
  },
  picked: {
    f: RunnerF.picked,
    call: (sent) => CALLS["POST /runners/pick"](RunnerF.picked, sent),
  },
  pickNotOwned: {
    f: RunnerF.pickNotOwned,
    call: (sent) => CALLS["POST /runners/pick"](RunnerF.pickNotOwned, sent),
  },
};

const CODESPACES_CASES: Readonly<Record<keyof typeof CodespacesF, Case>> = {
  claim: {
    f: CodespacesF.claim,
    call: (sent) => CALLS["POST /codespaces/claim"](CodespacesF.claim, sent),
  },
  claimElsewhere: {
    f: CodespacesF.claimElsewhere,
    call: (sent) =>
      CALLS["POST /codespaces/claim"](CodespacesF.claimElsewhere, sent),
  },
};

const CLAUDE_CASES: Readonly<Record<keyof typeof ClaudeF, Case>> = {
  give: {
    f: ClaudeF.give,
    call: (sent) => CALLS["PUT /claude-key"](ClaudeF.give, sent),
  },
  giveElsewhere: {
    f: ClaudeF.giveElsewhere,
    call: (sent) => CALLS["PUT /claude-key"](ClaudeF.giveElsewhere, sent),
  },
  none: {
    f: ClaudeF.none,
    call: (sent) => CALLS["GET /claude-key"](ClaudeF.none, sent),
  },
  remove: {
    f: ClaudeF.remove,
    call: (sent) => CALLS["DELETE /claude-key"](ClaudeF.remove, sent),
  },
  here: {
    f: ClaudeF.here,
    call: (sent) => CALLS["GET /claude"](ClaudeF.here, sent),
  },
  hereElsewhere: {
    f: ClaudeF.hereElsewhere,
    call: (sent) => CALLS["GET /claude"](ClaudeF.hereElsewhere, sent),
  },
  loginHolding: {
    f: ClaudeF.loginHolding,
    call: (sent) => CALLS["GET /claude-login"](ClaudeF.loginHolding, sent),
  },
  loginStanding: {
    f: ClaudeF.loginStanding,
    call: (sent) =>
      CALLS["POST /claude-login/standing"](ClaudeF.loginStanding, sent),
  },
  loginForgetOld: {
    f: ClaudeF.loginForgetOld,
    call: (sent) =>
      CALLS["DELETE /claude-login/old"](ClaudeF.loginForgetOld, sent),
  },
  spend: {
    f: ClaudeF.spend,
    call: (sent) => CALLS["POST /claude/spend"](ClaudeF.spend, sent),
  },
};

const SESSION_CASES: Readonly<Record<keyof typeof SessionF, Case>> = {
  reach: {
    f: SessionF.reach,
    call: (sent) => CALLS["GET /session/reach"](SessionF.reach, sent),
  },
  reachStranger: {
    f: SessionF.reachStranger,
    call: (sent) => CALLS["GET /session/reach"](SessionF.reachStranger, sent),
  },
  start: {
    f: SessionF.start,
    call: (sent) => CALLS["POST /session"](SessionF.start, sent),
  },
  startStranger: {
    f: SessionF.startStranger,
    call: (sent) => CALLS["POST /session"](SessionF.startStranger, sent),
  },
  stop: {
    f: SessionF.stop,
    call: (sent) => CALLS["PUT /stop"](SessionF.stop, sent),
  },
  stopStranger: {
    f: SessionF.stopStranger,
    call: (sent) => CALLS["PUT /stop"](SessionF.stopStranger, sent),
  },
  liftStop: {
    f: SessionF.liftStop,
    call: (sent) => CALLS["DELETE /stop"](SessionF.liftStop, sent),
  },
  moved: {
    f: SessionF.moved,
    call: (sent) => CALLS["POST /session/moved"](SessionF.moved, sent),
  },
  removed: {
    f: SessionF.removed,
    call: (sent) => CALLS["POST /session/removed"](SessionF.removed, sent),
  },
  removeStranger: {
    f: SessionF.removeStranger,
    call: (sent) => CALLS["POST /remove"](SessionF.removeStranger, sent),
  },
  disk: {
    f: SessionF.disk,
    call: (sent) => CALLS["POST /session/disk"](SessionF.disk, sent),
  },
  machine: {
    f: SessionF.machine,
    call: (sent) => CALLS["POST /session/codespace"](SessionF.machine, sent),
  },
  wakeCheck: {
    f: SessionF.wakeCheck,
    call: (sent) => CALLS["POST /session/wake-check"](SessionF.wakeCheck, sent),
  },
  mod: {
    f: SessionF.mod,
    call: (sent) => CALLS["POST /session/mod"](SessionF.mod, sent),
  },
  listed: {
    f: SessionF.listed,
    call: (sent) => CALLS["PUT /session/listed"](SessionF.listed, sent),
  },
  retell: {
    f: SessionF.retell,
    call: (sent) => CALLS["POST /session/retell"](SessionF.retell, sent),
  },
  ends: {
    f: SessionF.ends,
    call: (sent) => CALLS["GET /session/ends"](SessionF.ends, sent),
  },
  sessionToken: {
    f: SessionF.sessionToken,
    call: (sent) => CALLS["GET /session/token"](SessionF.sessionToken, sent),
  },
  usage: {
    f: SessionF.usage,
    call: (sent) => CALLS["POST /session/usage"](SessionF.usage, sent),
  },
  claudeUsed: {
    f: SessionF.claudeUsed,
    call: (sent) => CALLS["POST /usage/claude"](SessionF.claudeUsed, sent),
  },
  usageGoals: {
    f: SessionF.usageGoals,
    call: (sent) => CALLS["GET /usage/goals"](SessionF.usageGoals, sent),
  },
  usageGoalsStranger: {
    f: SessionF.usageGoalsStranger,
    call: (sent) =>
      CALLS["GET /usage/goals"](SessionF.usageGoalsStranger, sent),
  },
  usageDays: {
    f: SessionF.usageDays,
    call: (sent) => CALLS["GET /usage/days"](SessionF.usageDays, sent),
  },
  transcriptCheck: {
    f: SessionF.transcriptCheck,
    call: (sent) =>
      CALLS["PUT /transcripts/:session"](SessionF.transcriptCheck, sent),
  },
  fund: {
    f: SessionF.fund,
    call: (sent) => CALLS["POST /budget/fund"](SessionF.fund, sent),
  },
  budgetView: {
    f: SessionF.budgetView,
    call: (sent) => CALLS["GET /budget"](SessionF.budgetView, sent),
  },
  budgetSpare: {
    f: SessionF.budgetSpare,
    call: (sent) => CALLS["GET /budget/spare"](SessionF.budgetSpare, sent),
  },
  allotShort: {
    f: SessionF.allotShort,
    call: (sent) =>
      CALLS["PUT /budget/children/:id"](SessionF.allotShort, sent),
  },
  give: {
    f: SessionF.give,
    call: (sent) => CALLS["POST /budget/give"](SessionF.give, sent),
  },
  land: {
    f: SessionF.land,
    call: (sent) => CALLS["POST /budget/land"](SessionF.land, sent),
  },
  ask: {
    f: SessionF.ask,
    call: (sent) => CALLS["POST /budget/ask"](SessionF.ask, sent),
  },
  belowAsk: {
    f: SessionF.belowAsk,
    call: (sent) => CALLS["POST /budget/below/ask"](SessionF.belowAsk, sent),
  },
  belowSpend: {
    f: SessionF.belowSpend,
    call: (sent) =>
      CALLS["POST /budget/below/spend"](SessionF.belowSpend, sent),
  },
  usedFrom: {
    f: SessionF.usedFrom,
    call: (sent) => CALLS["GET /budget/used"](SessionF.usedFrom, sent),
  },
  fundable: {
    f: SessionF.fundable,
    call: (sent) => CALLS["POST /budget/fundable"](SessionF.fundable, sent),
  },
  setBudget: {
    f: SessionF.setBudget,
    call: (sent) => CALLS["PUT /budget"](SessionF.setBudget, sent),
  },
  above: {
    f: SessionF.above,
    call: (sent) => CALLS["POST /budget/above"](SessionF.above, sent),
  },
  sessionById: {
    f: SessionF.sessionById,
    call: (sent) => CALLS["GET /session/:id"](SessionF.sessionById, sent),
  },
  setPlan: {
    f: SessionF.setPlan,
    call: (sent) => CALLS["PUT /plan"](SessionF.setPlan, sent),
  },
  setPlanRefused: {
    f: SessionF.setPlanRefused,
    call: (sent) => CALLS["PUT /plan"](SessionF.setPlanRefused, sent),
  },
  checkout: {
    f: SessionF.checkout,
    call: (sent) => CALLS["POST /billing/checkout"](SessionF.checkout, sent),
  },
  notice: {
    f: SessionF.notice,
    call: (sent) => CALLS["GET /notice"](SessionF.notice, sent),
  },
};

const CAPS_CASES: Readonly<Record<keyof typeof CapsF, Case>> = {
  anAdministratorReadsAPersonSCaps: {
    f: CapsF.anAdministratorReadsAPersonSCaps,
    call: (sent) =>
      CALLS["GET /caps"](CapsF.anAdministratorReadsAPersonSCaps, sent),
  },
  aPersonReadsTheirOwnCaps: {
    f: CapsF.aPersonReadsTheirOwnCaps,
    call: (sent) => CALLS["GET /caps"](CapsF.aPersonReadsTheirOwnCaps, sent),
  },
  aStrangerCanTReadThem: {
    f: CapsF.aStrangerCanTReadThem,
    call: (sent) => CALLS["GET /caps"](CapsF.aStrangerCanTReadThem, sent),
  },
  anAdministratorSTokenCanTRaiseOne: {
    f: CapsF.anAdministratorSTokenCanTRaiseOne,
    call: (sent) =>
      CALLS["PUT /caps"](CapsF.anAdministratorSTokenCanTRaiseOne, sent),
  },
  aPersonCanTRaiseTheirOwn: {
    f: CapsF.aPersonCanTRaiseTheirOwn,
    call: (sent) => CALLS["PUT /caps"](CapsF.aPersonCanTRaiseTheirOwn, sent),
  },
  anAgentHasNoCapsOfItsOwn: {
    f: CapsF.anAgentHasNoCapsOfItsOwn,
    call: (sent) => CALLS["PUT /caps"](CapsF.anAgentHasNoCapsOfItsOwn, sent),
  },
};

const CASES: readonly Case[] = [
  ...Object.values(ACCOUNT_CASES),
  ...Object.values(CREDENTIAL_CASES),
  ...Object.values(RATELIMIT_CASES),
  ...Object.values(CAPS_CASES),
  ...Object.values(SERVICE_CASES),
  ...Object.values(AGENTS_CASES),
  ...Object.values(RUNNER_CASES),
  ...Object.values(CLAUDE_CASES),
  ...Object.values(CODESPACES_CASES),
  ...Object.values(SESSION_CASES),
];

export type { Case };
export { CASES };
