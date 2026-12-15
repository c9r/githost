// Generated with the clients: each route's client call, as the replay makes it from a fixture.

import * as AccountClient from "../src/account/account-client.ts";
import * as AgentsClient from "../src/agents/agents-client.ts";
import * as BudgetClient from "../src/budget/budget-client.ts";
import * as ConnectorClient from "../src/connector/connector-client.ts";
import * as CredentialClient from "../src/credential/credential-client.ts";
import * as PlanClient from "../src/plan/plan-client.ts";
import * as RateClient from "../src/ratelimit/ratelimit-client.ts";
import * as RunnerClient from "../src/runner/runner-client.ts";
import * as ServiceClient from "../src/service/service-client.ts";
import * as SessionClient from "../src/session/session-client.ts";
import {
  account,
  arg,
  body,
  num,
  num1,
  paramsOf,
  refOf,
  service,
  str,
  str1,
  type Call,
} from "./client-replay.ts";

const CALLS: Readonly<Record<string, Call>> = {
  "POST /": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.createAccount(access, ref, body(f));
  },
  "GET /": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.getAccount(access, ref);
  },
  "PATCH /": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.updateProfile(access, ref, body(f));
  },
  "PUT /site-admin": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.setSiteAdmin(access, ref, body(f));
  },
  "POST /verify": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.verifyCredential(access, ref, body(f));
  },
  "POST /sessions": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openSession(access, ref);
  },
  "POST /sessions/oidc": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openOidcSession(access, ref);
  },
  "DELETE /sessions/current": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.endSession(access, ref);
  },
  "GET /tokens": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokens(access, ref);
  },
  "POST /tokens": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.createToken(access, ref, body(f));
  },
  "DELETE /tokens/:tokenId": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeToken(access, ref, arg(f, 0));
  },
  "POST /tokens/:tokenId/rotate": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.rotateToken(access, ref, arg(f, 0));
  },
  "POST /connector/codes": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.createConnectorCode(access, ref, body(f));
  },
  "POST /connector/token": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.exchangeConnectorToken(access, ref, body(f));
  },
  "GET /connector/grants": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.listConnectorGrants(access, ref);
  },
  "DELETE /connector/grants/:id": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.revokeConnectorGrant(access, ref, arg(f, 0));
  },
  "POST /rate/late": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.chargeLate(access, ref, body(f));
  },
  "GET /rate": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.getRate(access, ref);
  },
  "PUT /rate": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.setRateCaps(access, ref, body(f));
  },
  "GET /agents/:name": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.resolveAgent(access, ref, arg(f, 0));
  },
  "GET /grant": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.getGrant(access, ref);
  },
  "PUT /grant": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.setGrant(access, ref, body(f));
  },
  "POST /agents": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.createAgent(access, ref, body(f));
  },
  "GET /agents": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return AgentsClient.listAgents(access, ref, {
      after: str(params, "after"),
      limit: num(params, "limit"),
      creator: num(params, "creator"),
    });
  },
  "POST /revoke": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.revokeAccount(access, ref);
  },
  "POST /restore": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.restoreAgent(access, ref);
  },
  "POST /retire": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.retireAgent(access, ref, body(f));
  },
  "PUT /creator": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.setCreator(access, ref, body(f));
  },
  "POST /tree/children": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.addChild(access, ref, body(f));
  },
  "DELETE /tree/children/:id": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.dropChild(access, ref, arg(f, 0));
  },
  "POST /runners": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.registerRunner(access, ref, body(f));
  },
  "GET /runners": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.listRunners(access, ref);
  },
  "GET /runners/:id": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.getRunner(access, ref, arg(f, 0));
  },
  "PUT /runners/:id/capacity": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.setRunnerCapacity(access, ref, arg(f, 0), body(f));
  },
  "DELETE /runners/:id": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.removeRunner(access, ref, arg(f, 0));
  },
  "POST /runner/verify": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.verifyRunner(access, ref);
  },
  "POST /runners/pick": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.pickRunner(access, ref, body(f));
  },
  "POST /session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startSession(access, ref, body(f));
  },
  "DELETE /session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.stopSession(access, ref);
  },
  "PUT /session/goal": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionGoal(access, ref, body(f));
  },
  "PUT /session/role": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionRole(access, ref, body(f));
  },
  "POST /session/wake": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeSession(access, ref);
  },
  "POST /session/undo": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.undoSessionStart(access, ref, body(f));
  },
  "GET /session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getSession(access, ref);
  },
  "GET /session/list": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.listSessions(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /session/token": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getSessionToken(access, ref, {
      session: str1(params, "session"),
    });
  },
  "POST /session/moved": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionMoved(access, ref, body(f));
  },
  "POST /session/wake-check": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeCheck(access, ref, body(f));
  },
  "POST /session/heard": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionHeard(access, ref, body(f));
  },
  "POST /session/usage": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.reportUsage(access, ref, body(f));
  },
  "GET /transcripts/:session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getTranscript(access, ref, arg(f, 0), {
      from: num1(params, "from"),
    });
  },
  "PUT /transcripts/:session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.checkTranscript(access, ref, arg(f, 0), body(f));
  },
  "POST /transcripts/:session": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.appendTranscript(
      access,
      ref,
      arg(f, 0),
      new Uint8Array(),
      { start: num1(params, "start"), final: params.get("final") === "true" },
    );
  },
  "GET /budget": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return BudgetClient.getBudget(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "PUT /budget/children/:id": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.allotBudget(access, ref, arg(f, 0), body(f));
  },
  "POST /budget/fund": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.fundBudget(access, ref, body(f));
  },
  "GET /plan/usage": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getPlanUsage(access, ref);
  },
  "PUT /plan": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.setPlan(access, ref, body(f));
  },
  "GET /billing": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getBilling(access, ref);
  },
  "POST /billing/checkout": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.startCheckout(access, ref, body(f));
  },
  "POST /billing/portal": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.openBillingPortal(access, ref, body(f));
  },
  "POST /billing/stripe": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.acceptStripeEvent(access, ref, body(f));
  },
  "GET /notice": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getNotice(access, ref);
  },
  "GET /notices": (f, sent) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return PlanClient.listNotices(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /service/signin/info": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.getSignInInfo(access);
  },
  "GET /service/signin/settings": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.getSignInSettings(access);
  },
  "PUT /service/signin/settings": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.setSignInPolicy(access, body(f));
  },
  "PUT /service/signin/instance": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.setInstanceName(access, body(f));
  },
  "POST /service/signin/invites": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.createInvite(access, body(f));
  },
  "DELETE /service/signin/invites/:email": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.deleteInvite(access, arg(f, 0));
  },
  "GET /service/signin/identities": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.listIdentities(access);
  },
  "DELETE /service/signin/identities/:provider/:subject": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.unlinkIdentity(access, arg(f, 0), arg(f, 1));
  },
  "POST /service/accounts": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.registerAccount(access, body(f));
  },
  "GET /service/oauth/request": (f, sent) => {
    const access = service(f, sent);
    const params = paramsOf(f);
    return ServiceClient.getOAuthRequest(access, { req: str1(params, "req") });
  },
  "POST /service/oauth/consent": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.consentOAuth(access, body(f));
  },
  "GET /service/connections": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.listConnections(access);
  },
  "DELETE /service/connections/:id": (f, sent) => {
    const access = service(f, sent);
    return ServiceClient.disconnect(access, arg(f, 0));
  },
};

export { CALLS };
