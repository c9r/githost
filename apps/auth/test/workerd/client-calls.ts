// Generated with the clients: each route's client call, as the replay makes it from a fixture.
// A route with a body takes the fixture typed by it, so a fixture whose body isn't the client's
// parameter fails to compile where its case is written (client.test.ts).

import type * as Account from "../../src/account/account.ts";
import * as AccountClient from "../../src/account/account-client.ts";
import type * as Agents from "../../src/agents/agents.ts";
import type * as Inbound from "@githost/lib/inbound";
import * as AgentsClient from "../../src/agents/agents-client.ts";
import * as NoticeClient from "../../src/notice/notice-client.ts";
import type * as Budget from "../../src/budget/budget.ts";
import * as BudgetClient from "../../src/budget/budget-client.ts";
import type * as Connector from "../../src/connector/connector.ts";
import * as ConnectorClient from "../../src/connector/connector-client.ts";
import type * as Credential from "../../src/credential/credential.ts";
import * as DeviceClient from "../../src/device/device-client.ts";
import * as CredentialClient from "../../src/credential/credential-client.ts";
import * as PageClient from "../../src/page/page-client.ts";
import type * as Plan from "../../src/plan/plan.ts";
import * as PlanClient from "../../src/plan/plan-client.ts";
import type { PitrTarget } from "@githost/lib/pitr";
import type * as Rate from "@githost/lib/ratelimit";
import * as RateClient from "../../src/ratelimit/ratelimit-client.ts";
import * as CapsClient from "../../src/caps/caps-client.ts";
import type * as Caps from "../../src/caps/caps.ts";
import type * as Runner from "../../src/runner/runner.ts";
import type * as Claude from "../../src/claude/claude.ts";
import * as ClaudeClient from "../../src/claude/claude-client.ts";
import * as RunnerClient from "../../src/runner/runner-client.ts";
import type * as Service from "../../src/service/service.ts";
import * as ServiceClient from "../../src/service/service-client.ts";
import type * as Session from "../../src/session/session.ts";
import type * as Goal from "../../src/goal/goal.ts";
import * as GoalClient from "../../src/goal/goal-client.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import type * as Machine from "../../src/machine/machine.ts";
import * as MachineClient from "../../src/machine/machine-client.ts";
import {
  account,
  arg,
  num,
  num1,
  machineAccount,
  paramsOf,
  refOf,
  service,
  str,
  str1,
  type AnyFixture,
  type Sent,
} from "./client-replay.ts";
import type { Fixture } from "../fixtures/fixture.ts";
import * as CodespacesClient from "../../src/codespaces/codespaces-client.ts";
import type * as CodespacesOps from "../../src/codespaces/codespaces.ts";

const CALLS = {
  "POST /": (f: Fixture<Account.CreateBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.createAccount(access, ref, f.body);
  },
  "GET /": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.getAccount(access, ref);
  },
  "PATCH /": (f: Fixture<Account.ProfileChange, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.updateProfile(access, ref, f.body);
  },
  "GET /whoami": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.whoAmI(access, ref);
  },
  "GET /site-admin": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.getSiteAdmin(access, ref);
  },
  "PUT /site-admin": (
    f: Fixture<{ readonly siteAdmin: boolean }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.setSiteAdmin(access, ref, f.body);
  },
  "POST /pitr": (f: Fixture<PitrTarget, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.pitrAccount(access, ref, f.body);
  },
  "POST /pitr/restart": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.restartAccount(access, ref);
  },
  "POST /verify": (
    f: Fixture<Credential.VerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.verifyCredential(access, ref, f.body);
  },
  "POST /verify/front": (
    f: Fixture<Credential.FrontVerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.verifyForFront(access, ref, f.body);
  },
  "POST /sessions": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openSession(access, ref);
  },
  "POST /sessions/oidc": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openOidcSession(access, ref);
  },
  "POST /browser/code": (
    f: Fixture<Credential.BrowserCodeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.browserCode(access, ref, f.body);
  },
  "POST /browser/sessions": (
    f: Fixture<Credential.BrowserSignInBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openBrowser(access, ref, f.body);
  },
  "DELETE /sessions/current": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.endSession(access, ref);
  },
  "GET /apps/:appId": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.getApp(access, ref, 4242);
  },
  "GET /tokens": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokens(access, ref);
  },
  "POST /tokens": (
    f: Fixture<Credential.TokenCreateBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.createToken(access, ref, f.body);
  },
  "POST /tokens/full": (
    f: Fixture<Credential.FullTokenBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.createFullToken(access, ref, f.body);
  },
  "POST /device/look": (f: Fixture<{ code: string }, unknown>, sent: Sent[]) =>
    DeviceClient.lookDevice(account(f, sent), refOf(f), f.body.code),
  "POST /device/approve": (
    f: Fixture<{ code: string; repositories: "all" }, unknown>,
    sent: Sent[],
  ) =>
    DeviceClient.approveDevice(
      account(f, sent),
      refOf(f),
      f.body.code,
      f.body.repositories,
    ),
  "POST /device/deny": (f: Fixture<{ code: string }, unknown>, sent: Sent[]) =>
    DeviceClient.denyDevice(account(f, sent), refOf(f), f.body.code),
  "GET /tokens/ending": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listEnding(access, ref);
  },
  "DELETE /tokens/ending/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.forgetEnding(access, ref, Number(arg(f, 0)));
  },
  "PUT /tokens/ending": (
    f: Fixture<Credential.CarryBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.carryListed(access, ref, f.body);
  },
  "PUT /tokens/end": (
    f: Fixture<Credential.EndBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.carryOn(access, ref, f.body);
  },
  "POST /tokens/ending": (
    f: Fixture<Credential.EndingBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.tellEnding(access, ref, f.body);
  },
  "GET /tokens/:tokenId/agents": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokenAgents(access, ref, arg(f, 0), {
      after: null,
      limit: 30,
    });
  },
  "POST /tokens/:tokenId/agents": (
    f: Fixture<Credential.TokenAgentBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.addTokenAgent(access, ref, arg(f, 0), f.body);
  },
  "GET /tokens/:tokenId/runners": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokenRunners(access, ref, arg(f, 0), {
      after: null,
      limit: 30,
    });
  },
  "POST /tokens/:tokenId/runners": (
    f: Fixture<Credential.TokenRunnerBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.addTokenRunner(access, ref, arg(f, 0), f.body);
  },
  "POST /tokens/replace": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.replaceAgentTokens(access, ref);
  },
  "DELETE /credentials": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.endCredentials(access, ref);
  },
  "DELETE /tokens/:tokenId": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeToken(access, ref, arg(f, 0));
  },
  "POST /tokens/:tokenId/exported": (
    f: Fixture<Credential.ExportedByToken, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.recordTokenExport(access, ref, arg(f, 0), f.body);
  },
  "POST /credential/leaked": (
    f: Fixture<Credential.LeakedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.postLeaked(access, ref, f.body);
  },
  "POST /tokens/made-by": (
    f: Fixture<{ readonly memberId: number }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeTokensMadeBy(access, ref, f.body.memberId);
  },
  "POST /notices/usage": (
    f: Fixture<Inbound.UsageNoticeMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return NoticeClient.usageNotice(access, ref, f.body);
  },
  "POST /agents/member-left": (
    f: Fixture<Agents.MemberLeftBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.memberLeft(access, ref, f.body);
  },
  "POST /tokens/:tokenId/rotate": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.rotateToken(access, ref, arg(f, 0));
  },
  "POST /connector/codes": (
    f: Fixture<Connector.CodeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.createConnectorCode(access, ref, f.body);
  },
  "POST /connector/token": (
    f: Fixture<Connector.TokenBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.exchangeConnectorToken(access, ref, f.body);
  },
  "POST /connector/revoke": (
    f: Fixture<Connector.RevokeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.revokeConnectorToken(access, ref, f.body);
  },
  "GET /connector/grants": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.listConnectorGrants(access, ref);
  },
  "DELETE /connector/grants/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.revokeConnectorGrant(access, ref, arg(f, 0));
  },
  "POST /rate/charge": (
    f: Fixture<
      { readonly meter: Rate.Meter; readonly credential: string },
      unknown
    >,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.chargeRate(access, ref, f.body.meter, f.body.credential);
  },
  "POST /rate/late": (f: Fixture<Rate.LateCharge, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.chargeLate(access, ref, f.body);
  },
  "POST /rate/lease": (
    f: Fixture<{ resource: "core" | "graphql"; want: number }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.leaseRate(access, ref, f.body);
  },
  "GET /rate": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.getRate(access, ref);
  },
  "PUT /rate": (f: Fixture<Rate.CapsChange, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.setRateCaps(access, ref, f.body);
  },
  "GET /caps": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CapsClient.getCaps(access, ref);
  },
  "PUT /caps": (f: Fixture<Caps.Set, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CapsClient.setCaps(access, ref, f.body);
  },
  "GET /agents/:name": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.resolveAgent(access, ref, arg(f, 0));
  },
  "GET /tree": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.getTree(access, ref);
  },
  "GET /grant": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.getGrant(access, ref);
  },
  "PUT /grant": (f: Fixture<Agents.GrantBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.setGrant(access, ref, f.body);
  },
  "POST /agents": (f: Fixture<Agents.CreateBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.createAgent(access, ref, f.body);
  },
  "POST /agents/placeholders": (
    f: Fixture<Agents.PlaceholderBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.makePlaceholder(access, ref, f.body);
  },
  "POST /agents/restore": (
    f: Fixture<Agents.RebuildBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.restoreOwnedAgent(access, ref, f.body);
  },
  "POST /acceptance/agents": (
    f: Fixture<{ readonly name: string }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.createAcceptanceAgent(access, ref, f.body);
  },
  "GET /agents": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    // ?tree is the same route's tree of them.
    if (params.has("tree"))
      return AgentsClient.agentTree(access, ref, {
        under: num(params, "under"),
        depth: num(params, "depth"),
        after: str(params, "after"),
        limit: num(params, "limit"),
      });
    return AgentsClient.listAgents(access, ref, {
      after: str(params, "after"),
      limit: num(params, "limit"),
      creator: num(params, "creator"),
    });
  },
  "POST /revoke": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.revokeAccount(access, ref);
  },
  "POST /restore": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.restoreAgent(access, ref);
  },
  "POST /retire": (f: Fixture<Agents.RetireBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.retireAgent(access, ref, f.body);
  },
  "PUT /creator": (f: Fixture<Agents.CreatorBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.setCreator(access, ref, f.body);
  },
  "PUT /agents/listed": (
    f: Fixture<Agents.ListedMark, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.markAgentListed(access, ref, f.body);
  },
  "POST /tree/children": (
    f: Fixture<Agents.ChildBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.addChild(access, ref, f.body);
  },
  "POST /tree/making": (
    f: Fixture<Agents.MakingBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.startMaking(access, ref, f.body);
  },
  "POST /tree/narrow": (
    f: Fixture<Agents.NarrowBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.narrowAgent(access, ref, f.body);
  },
  "DELETE /tree/making/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.cancelMaking(access, ref, arg(f, 0));
  },
  "POST /tree/rechain": (
    f: Fixture<Agents.RechainBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.rechainAgent(access, ref, f.body);
  },
  "POST /tree/children/:id/reassign": (
    f: Fixture<Agents.ReassignBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.reassignAgent(access, ref, Number(arg(f, 0)), f.body);
  },
  "DELETE /tree/children/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.dropChild(access, ref, arg(f, 0));
  },
  "POST /runners": (f: Fixture<Runner.CreateBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.registerRunner(access, ref, f.body);
  },
  "GET /runners": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.listRunners(access, ref);
  },
  "GET /runners/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.getRunner(access, ref, arg(f, 0));
  },
  "PUT /runners/:id/capacity": (
    f: Fixture<Runner.Capacity, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.setRunnerCapacity(access, ref, arg(f, 0), f.body);
  },
  "GET /runners/:id/allowed": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.listAllowed(account(f, sent), refOf(f), arg(f, 0)),
  "PUT /runners/:id/allowed/:accountId": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.changeAllowed(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      Number(arg(f, 1)),
      "added",
    ),
  "DELETE /runners/:id/allowed/:accountId": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.changeAllowed(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      Number(arg(f, 1)),
      "removed",
    ),
  "DELETE /runners/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.removeRunner(access, ref, arg(f, 0));
  },
  "POST /runner/verify": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.verifyRunner(access, ref);
  },
  "POST /runner/leave": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.leaveRunner(account(f, sent), refOf(f)),
  "POST /runner/container": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.verifyContainer(account(f, sent), refOf(f)),
  "POST /codespaces/claim": (
    f: Fixture<CodespacesOps.ClaimBody, unknown>,
    sent: Sent[],
  ) => CodespacesClient.claim(account(f, sent), refOf(f), f.body),
  "POST /runner/start-secrets": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.startSecrets(account(f, sent), refOf(f)),
  "PUT /claude-key": (f: Fixture<Claude.KeyBody, unknown>, sent: Sent[]) =>
    ClaudeClient.putKey(account(f, sent), refOf(f), f.body),
  "GET /claude-key": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.getKey(account(f, sent), refOf(f)),
  "DELETE /claude-key": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.removeKey(account(f, sent), refOf(f)),
  "GET /claude-login": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.loginHolding(account(f, sent), refOf(f)),
  "POST /claude-login/standing": (
    f: Fixture<Claude.LoginStandingAsk, unknown>,
    sent: Sent[],
  ) => ClaudeClient.loginStanding(account(f, sent), refOf(f), f.body),
  "DELETE /claude-login/old": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.forgetOldLogin(account(f, sent), refOf(f)),
  "GET /claude": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.here(account(f, sent), refOf(f)),
  "POST /claude/spend": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.spend(account(f, sent), refOf(f)),
  "POST /runners/pick": (
    f: Fixture<Runner.PickBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.pickRunner(access, ref, f.body);
  },
  "POST /session": (f: Fixture<Session.StartBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startSession(access, ref, f.body);
  },
  "PUT /stop": (
    f: Fixture<{ readonly why: string | null }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.stopAgent(access, ref, f.body);
  },
  "DELETE /stop": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.liftStop(access, ref);
  },
  "DELETE /session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.stopSession(access, ref);
  },
  "GET /goal": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.getGoal(account(f, sent), refOf(f)),
  "PUT /goal": (f: Fixture<Goal.SetBody, unknown>, sent: Sent[]) =>
    GoalClient.setGoal(account(f, sent), refOf(f), f.body),
  "GET /goal/history": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.goalHistory(account(f, sent), refOf(f), {
      before: null,
      limit: null,
    }),
  "POST /goal/claim": (f: Fixture<Goal.ClaimBody, unknown>, sent: Sent[]) =>
    GoalClient.claimGoal(account(f, sent), refOf(f), f.body),
  "POST /goal/turn": (f: Fixture<Goal.TurnBody, unknown>, sent: Sent[]) =>
    GoalClient.endTurn(account(f, sent), refOf(f), f.body),
  "POST /goal/rest": (f: Fixture<Goal.RestBody, unknown>, sent: Sent[]) =>
    GoalClient.restOnGoal(account(f, sent), refOf(f), f.body),
  "POST /goal/calls": (f: Fixture<Goal.CallBody, unknown>, sent: Sent[]) =>
    GoalClient.callGoal(account(f, sent), refOf(f), f.body),
  "PUT /session/goal": (
    f: Fixture<Session.GoalBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionGoal(access, ref, f.body);
  },
  "PUT /session/model": (
    f: Fixture<Session.ModelBody, unknown>,
    sent: Sent[],
  ) => SessionClient.setSessionModel(account(f, sent), refOf(f), f.body),
  "GET /session/model": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getSessionModel(account(f, sent), refOf(f)),
  "GET /session/runs-on": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getRunsOn(account(f, sent), refOf(f)),
  "PUT /session/role": (
    f: Fixture<Session.RoleBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionRole(access, ref, f.body);
  },
  // A machine call passes its Request on as it came, and its answer back as it is (a WebSocket's too).
  "GET /machine/:op": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.machine(
      machineAccount(f, sent),
      refOf(f),
      arg(f, 0),
      new Request("https://web" + f.path),
    ),
  "PUT /machine/file": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.machine(
      machineAccount(f, sent),
      refOf(f),
      "file",
      new Request("https://web" + f.path, { method: "PUT", body: "x" }),
    ),
  "POST /machine/wake": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.wakeMachine(account(f, sent), refOf(f)),
  "GET /codespace": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getCodespace(account(f, sent), refOf(f)),
  "GET /codespace/relay": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceRelay(machineAccount(f, sent), refOf(f), "ght1.x.y"),
  "POST /codespace/tunnel": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceTunnel(account(f, sent), refOf(f), "ght1.x.y"),
  "POST /codespace/start": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceAct(account(f, sent), refOf(f), "start"),
  "POST /codespace/stop": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceAct(account(f, sent), refOf(f), "stop"),
  "POST /session/wake": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeSession(access, ref);
  },
  "POST /session/undo": (
    f: Fixture<Session.UndoBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.undoSessionStart(access, ref, f.body);
  },
  "GET /session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getSession(access, ref);
  },
  "POST /session/machine": (
    f: Fixture<Machine.BeginBody, unknown>,
    sent: Sent[],
  ) => MachineClient.beginOnMachine(account(f, sent), refOf(f), f.body),
  "POST /session/machine/end": (
    f: Fixture<Machine.EndBody, unknown>,
    sent: Sent[],
  ) => MachineClient.endOnMachine(account(f, sent), refOf(f), f.body),
  "POST /machines/ask": (f: Fixture<Machine.AskBody, unknown>, sent: Sent[]) =>
    MachineClient.askMachine(account(f, sent), refOf(f), f.body),
  "GET /machine-choices": (f: AnyFixture, sent: Sent[]) =>
    MachineClient.listChoices(account(f, sent), refOf(f)),
  "PUT /machine-choices/:id": (
    f: Fixture<Machine.ChoiceBody, unknown>,
    sent: Sent[],
  ) =>
    MachineClient.setChoice(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machine-choices/".length)),
      f.body,
    ),
  "GET /machines": (f: AnyFixture, sent: Sent[]) =>
    MachineClient.listMachines(account(f, sent), refOf(f)),
  "PUT /machines/:id": (
    f: Fixture<Machine.AnswerBody, unknown>,
    sent: Sent[],
  ) =>
    MachineClient.answerMachine(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machines/".length)),
      f.body,
    ),
  "GET /session/reach": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getReach(access, ref);
  },
  "GET /session/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getSessionById(
      access,
      ref,
      decodeURIComponent(f.path.slice("/session/".length)),
    );
  },
  "GET /session/list": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.listSessions(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /session/token": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getSessionToken(access, ref, {
      session: str1(params, "session"),
    });
  },
  "GET /session/ends": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getEnds(account(f, sent), refOf(f)),
  "GET /session/start-of": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getStartOf(account(f, sent), refOf(f)),
  "POST /session/moved": (
    f: Fixture<Session.MovedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionMoved(access, ref, f.body);
  },
  "POST /session/removed": (
    f: Fixture<Inbound.RunnerRemovedMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerRemoved(account(f, sent), refOf(f), f.body),
  "POST /remove": (
    f: Fixture<{ readonly path: string }, unknown>,
    sent: Sent[],
  ) => SessionClient.removeFolder(account(f, sent), refOf(f), f.body),
  "POST /session/disk": (
    f: Fixture<Inbound.RunnerDiskMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerDisk(account(f, sent), refOf(f), f.body),
  "POST /session/codespace": (
    f: Fixture<Inbound.RunnerMachineMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerMachine(account(f, sent), refOf(f), f.body),
  "POST /session/wake-check": (
    f: Fixture<Session.WakeCheckBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeCheck(access, ref, f.body);
  },
  "POST /session/mod": (
    f: Fixture<Inbound.ModStartMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startByMod(access, ref, f.body);
  },
  "POST /session/covered": (f: Fixture<null, unknown>, sent: Sent[]) =>
    SessionClient.covered(account(f, sent), refOf(f)),
  "POST /session/heard": (
    f: Fixture<Session.HeardBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionHeard(access, ref, f.body);
  },
  "PUT /session/listed": (
    f: Fixture<Session.ListedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.putSessionListed(access, ref, f.body);
  },
  "POST /session/retell": (f: Fixture<null, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.retell(access, ref);
  },
  "POST /session/usage": (
    f: Fixture<Session.UsageBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.reportUsage(access, ref, f.body);
  },
  "POST /usage/claude": (
    f: Fixture<Readonly<Record<string, unknown>>, unknown>,
    sent: Sent[],
  ) => SessionClient.claudeUsed(account(f, sent), refOf(f), f.body),
  "GET /usage/goals": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getUsageGoals(access, ref, {
      limit: num(params, "limit"),
    });
  },
  "GET /usage/days": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getUsageDays(access, ref, {
      days: num(paramsOf(f), "days"),
    });
  },
  "GET /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getTranscript(access, ref, arg(f, 0), {
      from: num1(params, "from"),
    });
  },
  "GET /transcripts/:session/whole": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getWholeTranscript(access, ref, arg(f, 0));
  },
  "DELETE /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.deleteTranscript(access, ref, arg(f, 0));
  },
  "PUT /transcripts/:session": (
    f: Fixture<Session.TranscriptCheckBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.checkTranscript(access, ref, arg(f, 0), f.body);
  },
  "POST /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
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
  "GET /budget": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return BudgetClient.getBudget(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /budget/reader": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getReader(account(f, sent), refOf(f)),
  "GET /budget/readers": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getReaders(
      account(f, sent),
      refOf(f),
      (paramsOf(f).get("ids") ?? "").split(",").map(Number),
    ),
  "GET /budget/spare": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getSpare(account(f, sent), refOf(f)),
  "PUT /budget/children/:id": (
    f: Fixture<Budget.AllotBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.allotBudget(access, ref, arg(f, 0), f.body);
  },
  "POST /budget/fund": (f: Fixture<Budget.FundBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.fundBudget(access, ref, f.body);
  },
  "POST /budget/ask": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.ask(account(f, sent), refOf(f)),
  "POST /budget/below/ask": (
    f: Fixture<Budget.BelowBody, Budget.BelowAnswer>,
    sent: Sent[],
  ) => BudgetClient.askBelow(account(f, sent), refOf(f), f.body),
  "POST /budget/below/spend": (
    f: Fixture<Budget.BelowSpendBody, Budget.BelowAnswer>,
    sent: Sent[],
  ) => BudgetClient.spendBelow(account(f, sent), refOf(f), f.body),
  "GET /budget/used": (f: AnyFixture, sent: Sent[]) => {
    const params = paramsOf(f);
    return BudgetClient.getUsed(account(f, sent), refOf(f), {
      agentId: num1(params, "agentId"),
      by: "day",
      since: params.get("since"),
      sessions: params.get("sessions"),
    });
  },
  "POST /budget/fundable": (
    f: Fixture<Budget.FundableBody, Budget.Fundable>,
    sent: Sent[],
  ) => BudgetClient.fundable(account(f, sent), refOf(f), f.body),
  "POST /budget/give": (
    f: Fixture<Budget.GiveBody, Budget.Given>,
    sent: Sent[],
  ) => BudgetClient.give(account(f, sent), refOf(f), f.body),
  "POST /budget/land": (
    f: Fixture<Budget.LandBody, Budget.Landed>,
    sent: Sent[],
  ) => BudgetClient.land(account(f, sent), refOf(f), f.body),
  "PUT /budget": (
    f: Fixture<Budget.SetBody, Budget.SetAnswer>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.setBudget(access, ref, f.body);
  },
  "POST /budget/above": (f: Fixture<Budget.AboveBody, null>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.raisedAbove(access, ref, f.body);
  },
  "GET /plan/usage": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getPlanUsage(access, ref);
  },
  "PUT /plan": (f: Fixture<Plan.Change, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.setPlan(access, ref, f.body);
  },
  "GET /billing": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getBilling(access, ref);
  },
  "POST /billing/checkout": (
    f: Fixture<Plan.BillingCheckoutBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.startCheckout(access, ref, f.body);
  },
  "POST /billing/portal": (
    f: Fixture<Plan.BillingPortalBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.openBillingPortal(access, ref, f.body);
  },
  "POST /billing/stripe": (
    f: Fixture<Plan.BillingEventPointer, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.acceptStripeEvent(access, ref, f.body);
  },
  "GET /page": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return PageClient.getPage(access, ref, {
      sessions: num1(params, "sessions"),
      ledger: num1(params, "ledger"),
      tokens: params.get("tokens") === "1",
    });
  },
  "GET /notice": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getNotice(access, ref);
  },
  "GET /notices": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return PlanClient.listNotices(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "POST /service/rate/charge": (
    f: Fixture<
      { readonly meter: Rate.Meter; readonly credential: string },
      unknown
    >,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.chargeSeal(access, f.body);
  },
  "POST /service/credential/leaked": (
    f: Fixture<Credential.LeakedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.endLeaked(access, f.body);
  },
  "POST /service/credentials/verify": (
    f: Fixture<Credential.ServiceVerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.verifyCredential(access, f.body);
  },
  "POST /service/acceptance/agents": (
    f: Fixture<Service.AcceptanceAgentBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createAcceptanceAgent(access, f.body);
  },
  "GET /service/signin/info": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.getSignInInfo(access);
  },
  "GET /service/signin/settings": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.getSignInSettings(access);
  },
  "PUT /service/signin/settings": (
    f: Fixture<Service.SignInPolicyChange, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.setSignInPolicy(access, f.body);
  },
  "PUT /service/signin/instance": (
    f: Fixture<Service.InstanceName, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.setInstanceName(access, f.body);
  },
  "POST /service/signin/invites": (
    f: Fixture<Service.InviteBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createInvite(access, f.body);
  },
  "DELETE /service/signin/invites/:email": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.deleteInvite(access, arg(f, 0));
  },
  "POST /service/signin/links": (
    f: Fixture<Service.SignInLinkBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createSignInLink(access, f.body);
  },
  "DELETE /service/signin/links/:login": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.deleteSignInLink(access, arg(f, 0));
  },
  "GET /service/site-admin": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.checkSiteAdmin(access);
  },
  "GET /service/signin/accounts/:login/identities": (
    f: AnyFixture,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.listIdentitiesOf(access, arg(f, 0));
  },
  "POST /service/signin/accounts/:login/identities": (
    f: Fixture<Service.IdentityRestoreBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.restoreIdentity(access, arg(f, 0), f.body);
  },
  "GET /service/signin/identities": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.listIdentities(access);
  },
  "DELETE /service/signin/identities/:provider/:subject": (
    f: AnyFixture,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.unlinkIdentity(access, arg(f, 0), arg(f, 1));
  },
  "POST /service/accounts": (
    f: Fixture<Service.AccountCreateBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.registerAccount(access, f.body);
  },
  "GET /service/oauth/request": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    const params = paramsOf(f);
    return ServiceClient.getOAuthRequest(access, { req: str1(params, "req") });
  },
  "POST /service/oauth/consent": (
    f: Fixture<Service.OAuthConsent, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.consentOAuth(access, f.body);
  },
  "GET /service/connections": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.listConnections(access);
  },
  "DELETE /service/connections/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.disconnect(access, arg(f, 0));
  },
} satisfies Readonly<
  Record<string, (f: never, sent: Sent[]) => Promise<unknown>>
>;

export { CALLS };
