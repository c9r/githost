// The Account Domain's Durable Object (backend-domain): one object per account, `a<accountId>`,
// users, organizations and agents alike (design/account.md). Its routes are routes.ts's
// ACCOUNT_ROUTES, and that table drives the edge.
//
// The edge, in order: match the route; read the caller once (a raw credential on the exchange
// routes, else claims opened with lib, addressed to auth); check it against the row's `accepts`;
// an Account never constructed answers 404 to everything but `POST /`, and writes nothing, so a
// guessed or forged id allocates no state; dispatch by the row's aspect; errors become responses;
// an unread body is drained.
//
// Interleaving: a request's awaits are the claims' open, a seal's signing, a token's hash and its
// calls out (repo's Tenant and Inbox, another Account). After each, the route re-reads what it
// writes on (initContext reassigns the entity), and its writes run in the synchronous stretch that
// follows, so no write rests on a read from before an await.
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { importIssuerKeys } from "@githost/lib/claims";
import { postPitr, postPitrRestart } from "@githost/lib/pitr";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import { errorResponse } from "../error-response.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import type { Env } from "../cloudflare.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AgentsDomain from "../agents/agents-domain.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsRetellOps from "../agents/agents-retell-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BillingOps from "../billing/billing-ops.ts";
import * as BillingSql from "../billing/billing-sql.ts";
import * as BudgetDomain from "../budget/budget-domain.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as ClaudeDomain from "../claude/claude-domain.ts";
import * as CodespacesOps from "../codespaces/codespaces-ops.ts";
import * as ClaudeSql from "../claude/claude-sql.ts";
import * as ConnectorDomain from "../connector/connector-domain.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as DeviceDomain from "../device/device-domain.ts";
import * as CredentialDomain from "../credential/credential-domain.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as NoticeSql from "../notice/notice-sql.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as PlanSql from "../plan/plan-sql.ts";
import * as CapsDomain from "../caps/caps-domain.ts";
import * as CapsSql from "../caps/caps-sql.ts";
import * as RateLimitDomain from "../ratelimit/ratelimit-domain.ts";
import * as RateLimitMemory from "../ratelimit/ratelimit-memory.ts";
import * as RateLimitSql from "../ratelimit/ratelimit-sql.ts";
import * as RunnerDomain from "../runner/runner-domain.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionDomain from "../session/session-domain.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as GoalDomain from "../goal/goal-domain.ts";
import * as PageDomain from "../page/page-domain.ts";
import * as GoalSql from "../goal/goal-sql.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as MachineDomain from "../machine/machine-domain.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as TranscriptDomain from "../transcript/transcript-domain.ts";
import * as TranscriptSql from "../transcript/transcript-sql.ts";
import * as TreeDomain from "../tree/tree-domain.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as BudgetMoneyOps from "../budget/budget-money-ops.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as UsageDomain from "../usage/usage-domain.ts";
import { matchRoute, readCaller, requireAccepted } from "../route-guard.ts";
import { ACCOUNT_ROUTES, maxSubrequests, type Route } from "../routes.ts";
import * as Account from "./account.ts";
import * as AccountActor from "./account-actor.ts";
import * as AccountOps from "./account-ops.ts";
import * as AccountSql from "./account-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  // Before any aspect whose triggers write to it.
  ...AuditSql.migrations,
  ...AccountSql.migrations,
  ...CredentialSql.migrations,
  ...RateLimitSql.migrations,
  ...StreamSql.migrations,
  ...AgentsSql.migrations,
  ...LedgerSql.migrations,
  ...RunnerSql.migrations,
  ...ConnectorSql.migrations,
  ...SessionSql.migrations,
  ...SessionSql.causesMigrations,
  ...SessionSql.fromMigrations,
  ...StopSql.migrations,
  ...GoalSql.migrations,
  ...TranscriptSql.migrations,
  ...MachineSql.migrations,
  ...TreeSql.migrations,
  ...PlanSql.migrations,
  ...BillingSql.migrations,
  ...NoticeSql.migrations,
  ...ClaudeSql.migrations,
  ...CapsSql.migrations,
];

/**
 * What a person does that takes them, not a browser a token opened (AccountOps.refuseTokenOpened),
 * each said as the refusal's first sentence, with where to do it signed in.
 */
const OWN_PRESS = {
  access:
    "Changing what an agent may reach takes you, signed in to githost: do it on the agent's page.",
  budget:
    "Funding an agent or changing its budget takes you, signed in to githost: do it on the agent's page.",
  goal: "Setting an agent's goal takes you, signed in to githost: do it on the agent's page.",
  role: "Setting an agent's role takes you, signed in to githost: do it on the agent's page.",
  make: "Making an agent takes you, signed in to githost: do it on the Agents page.",
  computer:
    "Adding a computer takes you, signed in to githost: do it at Settings → Runners.",
  allow:
    "Letting someone else start agents on your computer takes you, signed in to githost: do it at Settings → Runners.",
} as const;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * The subrequests one alarm's drain may make: the larger of its routes' and its messages' fixed
 * costs, so its costliest message runs. A step of a whole transcript's assembly
 * (Transcript.WHOLE_COST) reads more parts than any request does (program#390). Fixed either way.
 */
function alarmSubrequests(): number {
  return Math.max(maxSubrequests(), QueueOps.maxCost(AccountActor.policies));
}

/** A route the port hasn't reached yet: its contract stands, its body comes. */
const notPorted = (route: Route): HttpError =>
  new HttpError({
    status: 501,
    type: "not-ported",
    message: route.method + " " + route.path + " isn't ported yet",
  });

class AccountDomain extends DurableObject<Env> {
  context: Account.Context | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Account", ctx.id);
    this.context = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      return errorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      if (this.context !== undefined)
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
    }
  }

  /** The actor queue's drain: one message at a time, each within what the invocation has left. */
  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    let left = alarmSubrequests();
    try {
      await QueueOps.drain<Account.Context, AccountActor.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "account:" + context.selfName,
        receive: async (access, message) => {
          left -= AccountActor.policies[message.type].cost;
          await AccountActor.receive(access, message);
        },
        policies: AccountActor.policies,
        budgetLeft: () => left,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }

  /**
   * The Context if constructed, else undefined. Reads the row afresh each time, so a route that
   * awaited sees what another request wrote meanwhile. A fresh object has no tables, and reading
   * none writes none. A constructed one is brought up to this code's schema once per wake, before
   * its row is first read: the row's columns are this code's (lib/migrate.ts Schema).
   */
  initContext(): Account.Context | undefined {
    const { sql } = this.ctx.storage;
    if (!this.schema.built()) return undefined;
    const entity = AccountSql.select(sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    this.context = {
      env: this.env,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      selfName: Account.objectName(entity),
      entity,
      activeStream: undefined,
      rate: RateLimitMemory.empty(),
    };
    // Once an instance wakes: what its migrations left pending is queued.
    AgentsRetellOps.resume(this.context);
    return this.context;
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rid = request.headers.get("X-Request-Id") ?? crypto.randomUUID();
    const { route, params } = matchRoute(
      ACCOUNT_ROUTES,
      request.method,
      url.pathname,
    );
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const caller = await readCaller(request, route, keys);
    requireAccepted(route, caller);
    const key = route.method + " " + route.path;
    if (key === "POST /") return await this.construct(request, rid);
    // Point-in-time recovery (S(api, admin)): before the object reads its own state, which may be
    // what went wrong.
    if (key === "POST /pitr") return await postPitr(this.ctx, request);
    if (key === "POST /pitr/restart") return postPitrRestart(this.ctx);
    const context = this.initContext();
    if (context === undefined) throw notFound();
    const access: Account.ContextAccess = { context, caller, rid };
    AgentsOps.requireFreshSeal(access);
    switch (key) {
      case "GET /":
        return await this.getAccount(access);
      case "PATCH /":
        return await this.patchAccount(access, request);
      case "POST /verify":
        return await CredentialDomain.postVerify(access, request);
      case "POST /verify/front":
        return await CredentialDomain.postVerifyFront(access, request);
      case "POST /sessions":
        return await CredentialDomain.postSessions(access);
      case "POST /sessions/oidc":
        return await CredentialDomain.postSessionsOidc(access);
      case "POST /browser/code":
        return await CredentialDomain.postBrowserCode(access, request);
      case "POST /browser/sessions":
        return await CredentialDomain.postBrowserSessions(access, request);
      case "DELETE /sessions/current":
        return await CredentialDomain.deleteSessionCurrent(access);
      case "DELETE /credentials":
        return await CredentialDomain.deleteCredentials(access);
      case "GET /tokens":
        return await CredentialDomain.getTokens(access);
      case "POST /tokens":
        return await CredentialDomain.postTokens(access, request);
      case "POST /tokens/full":
        return await CredentialDomain.postTokensFull(access, request);
      case "POST /device/look":
        return await DeviceDomain.postLook(access, request);
      case "POST /device/approve":
        return await DeviceDomain.postApprove(access, request);
      case "POST /device/deny":
        return await DeviceDomain.postDeny(access, request);
      case "DELETE /tokens/:tokenId":
        return await CredentialDomain.deleteToken(
          access,
          params["tokenId"] ?? "",
        );
      case "GET /apps/:appId":
        return CredentialDomain.getApp(access, params["appId"] ?? "");
      case "GET /tokens/:tokenId/agents":
        return CredentialDomain.getTokenAgents(
          access,
          params["tokenId"] ?? "",
          url.searchParams,
        );
      case "POST /tokens/:tokenId/agents":
        return await CredentialDomain.postTokenAgent(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "GET /tokens/:tokenId/runners":
        return CredentialDomain.getTokenRunners(
          access,
          params["tokenId"] ?? "",
          url.searchParams,
        );
      case "POST /tokens/:tokenId/runners":
        return await CredentialDomain.postTokenRunner(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "POST /tokens/replace":
        return await AgentsDomain.postTokensReplace(access);
      case "PUT /tokens/end":
        return await CredentialDomain.putTokensEnd(access, request);
      case "GET /tokens/ending":
        return CredentialDomain.getTokensEnding(access);
      case "DELETE /tokens/ending/:id":
        return CredentialDomain.deleteTokensEnding(access, params["id"] ?? "");
      case "PUT /tokens/ending":
        return await CredentialDomain.putTokensEnding(access, request);
      case "POST /tokens/ending":
        return await CredentialDomain.postTokensEnding(access, request);
      case "POST /credential/leaked":
        return await CredentialDomain.postLeaked(access, request);
      case "POST /tokens/made-by":
        return await CredentialDomain.postTokensMadeBy(access, request);
      case "POST /agents/member-left":
        return await AgentsDomain.postMemberLeft(access, request);
      case "POST /tokens/:tokenId/exported":
        return CredentialDomain.postTokenExported(
          access,
          params["tokenId"] ?? "",
          await AccountOps.readJson(request),
        );
      case "POST /tokens/:tokenId/rotate":
        return await CredentialDomain.postTokenRotate(
          access,
          params["tokenId"] ?? "",
        );
      case "POST /rate/charge":
        return await RateLimitDomain.postCharge(access, request);
      case "POST /rate/late":
        return await RateLimitDomain.postLate(access, request);
      case "POST /rate/lease":
        return await RateLimitDomain.postLease(access, request);
      case "GET /rate":
        return await RateLimitDomain.getRate(access);
      case "PUT /rate":
        return await RateLimitDomain.putRate(access, request);
      case "GET /caps":
        return await CapsDomain.getCaps(access);
      case "PUT /caps":
        return await CapsDomain.putCaps(access, request);
      case "POST /agents":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.make);
        return await AgentsDomain.postAgents(access, request);
      case "POST /agents/restore":
        return await AgentsDomain.postAgentRestore(access, request);
      case "POST /agents/placeholders":
        return await AgentsDomain.postPlaceholders(access, request);
      case "POST /acceptance/agents":
        return await AgentsDomain.postAcceptanceAgents(access, request);
      case "GET /agents":
        return await AgentsDomain.getAgents(access, url);
      case "GET /agents/:name":
        return AgentsDomain.getAgent(access, params["name"] ?? "");
      case "GET /page":
        return await PageDomain.getPage(access, url);
      case "GET /tree":
        return await AgentsDomain.getTree(access);
      case "POST /revoke":
        return await TreeDomain.postRevoke(access);
      case "POST /restore":
        return await TreeDomain.postRestore(access);
      case "POST /retire":
        return await TreeDomain.postRetire(access, request);
      case "PUT /creator":
        return await TreeDomain.putCreator(access, request);
      case "POST /tree/rechain":
        return await TreeDomain.postRechain(access, request);
      case "POST /tree/children":
        return await TreeDomain.postChild(access, request);
      case "POST /tree/children/:id/reassign":
        return await TreeDomain.postReassign(
          access,
          params["id"] ?? "",
          request,
        );
      case "DELETE /tree/children/:id":
        return TreeDomain.deleteChild(access, params["id"] ?? "");
      case "POST /tree/narrow":
        return await TreeDomain.postNarrow(access, request);
      case "POST /tree/making":
        return await TreeDomain.postMaking(access, request);
      case "DELETE /tree/making/:id":
        return TreeDomain.deleteMaking(access, params["id"] ?? "");
      case "PUT /agents/listed":
        return await AgentsDomain.putListed(access, request);
      case "GET /grant":
        return await AgentsDomain.getGrant(access);
      case "PUT /grant":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.access);
        return await AgentsDomain.putGrant(access, request);
      case "POST /runners":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.computer);
        return await RunnerDomain.postRunners(access, request);
      case "GET /runners":
        return await RunnerDomain.getRunners(access);
      case "GET /runners/:id":
        return await RunnerDomain.getRunner(access, params["id"] ?? "");
      case "PUT /runners/:id/capacity":
        return await RunnerDomain.putCapacity(
          access,
          params["id"] ?? "",
          request,
        );
      case "DELETE /runners/:id":
        return await RunnerDomain.deleteRunner(access, params["id"] ?? "");
      case "GET /runners/:id/allowed":
        return await RunnerDomain.getAllowed(access, params["id"] ?? "");
      case "PUT /runners/:id/allowed/:accountId":
        AccountOps.requireSignedInPerson(access, OWN_PRESS.allow);
        return await RunnerDomain.changeAllowed(
          access,
          params["id"] ?? "",
          params["accountId"] ?? "",
          "added",
        );
      case "DELETE /runners/:id/allowed/:accountId":
        return await RunnerDomain.changeAllowed(
          access,
          params["id"] ?? "",
          params["accountId"] ?? "",
          "removed",
        );
      case "POST /runner/verify":
        return await RunnerDomain.postVerify(access);
      case "POST /runner/leave":
        return await RunnerDomain.postLeave(access);
      case "POST /runner/container":
        return await RunnerDomain.postContainer(access);
      case "POST /codespaces/claim":
        return AccountOps.json(
          await CodespacesOps.claim(
            access,
            CodespacesOps.parseClaim(await AccountOps.readJson(request)),
          ),
        );
      case "POST /runner/start-secrets":
        return await RunnerDomain.postStartSecrets(access);
      case "PUT /claude-key":
        return await ClaudeDomain.putKey(access, request);
      case "GET /claude-key":
        return await ClaudeDomain.getKey(access);
      case "DELETE /claude-key":
        return await ClaudeDomain.deleteKey(access);
      case "GET /claude":
        return await ClaudeDomain.getHere(access, url.searchParams);
      case "POST /claude/spend":
        return await ClaudeDomain.postSpend(access, request);
      case "GET /claude-login":
        return await ClaudeDomain.getLogin(access);
      case "POST /claude-login/standing":
        return await ClaudeDomain.postLoginStanding(access, request);
      case "DELETE /claude-login/old":
        return await ClaudeDomain.deleteOldLogin(access);
      case "POST /runners/pick":
        return await RunnerDomain.postPick(access, request);
      case "POST /session":
        return await SessionDomain.postSession(access, request);
      case "DELETE /session":
        return await SessionDomain.deleteSession(access);
      case "PUT /stop":
        return await SessionDomain.putStop(access, request);
      case "DELETE /stop":
        return await SessionDomain.deleteStop(access);
      case "GET /goal":
        return await GoalDomain.getGoal(access);
      case "PUT /goal":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.goal);
        return await GoalDomain.putGoal(access, request);
      case "GET /goal/history":
        return await GoalDomain.getHistory(access, url);
      case "POST /goal/claim":
        return await GoalDomain.postClaim(access, request);
      case "POST /goal/turn":
        return await GoalDomain.postTurn(access, request);
      case "POST /goal/rest":
        return await GoalDomain.postRest(access, request);
      case "POST /goal/calls":
        return await GoalDomain.postCall(access, request);
      case "PUT /session/goal":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.goal);
        return await SessionDomain.putGoal(access, request);
      case "GET /session/model":
        return await SessionDomain.getModel(access);
      case "PUT /session/model":
        return await SessionDomain.putModel(access, request);
      case "GET /session/runs-on":
        return SessionDomain.getRunsOn(access);
      case "PUT /session/role":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.role);
        return await SessionDomain.putRole(access, request);
      case "GET /machine/:op":
        return await SessionDomain.machine(access, params["op"] ?? "", request);
      case "PUT /machine/file":
        return await SessionDomain.machine(access, "file", request);
      case "GET /codespace/relay":
        return await SessionDomain.codespaceRelay(access, request);
      case "POST /machine/wake":
        return await SessionDomain.postMachineWake(access);
      case "GET /codespace":
        return await SessionDomain.getCodespace(access, url);
      case "POST /codespace/tunnel":
        return await SessionDomain.postCodespaceTunnel(access, request);
      case "POST /codespace/start":
        return await SessionDomain.postCodespaceStart(access);
      case "POST /codespace/stop":
        return await SessionDomain.postCodespaceStop(access);
      case "POST /session/wake":
        return await SessionDomain.postWake(access);
      case "POST /session/undo":
        return await SessionDomain.postUndo(access, request);
      case "GET /session":
        return SessionDomain.getSession(access);
      case "GET /session/reach":
        return SessionDomain.getReach(access);
      case "GET /session/:id":
        return SessionDomain.getById(access, params["id"] ?? "");
      case "GET /session/list":
        return SessionDomain.getList(access, url);
      case "GET /session/token":
        return await SessionDomain.getToken(access, url);
      case "POST /session/mod":
        return await SessionDomain.postMod(access, request);
      case "GET /session/ends":
        return SessionDomain.getEnds(access);
      case "GET /session/start-of":
        return SessionDomain.getStartOf(access);
      case "POST /session/moved":
        return await SessionDomain.postMoved(access, request);
      case "POST /session/disk":
        return await SessionDomain.postDisk(access, request);
      case "POST /session/codespace":
        return await SessionDomain.postMachineState(access, request);
      case "POST /session/removed":
        return await SessionDomain.postRemoved(access, request);
      case "POST /remove":
        return await SessionDomain.postRemove(access, request);
      case "POST /session/wake-check":
        return await SessionDomain.postWakeCheck(access, request);
      case "POST /session/covered":
        return await SessionDomain.postCovered(access);
      case "POST /session/heard":
        return await SessionDomain.postHeard(access, request);
      case "PUT /session/listed":
        return await SessionDomain.putListed(access, request);
      case "POST /session/retell":
        SessionOps.retell(access);
        return new Response(null, { status: 204 });
      case "GET /transcripts/:session":
        return await TranscriptDomain.getTranscript(
          access,
          params["session"] ?? "",
          url,
        );
      case "GET /transcripts/:session/whole":
        return await TranscriptDomain.getWhole(access, params["session"] ?? "");
      case "DELETE /transcripts/:session":
        return await TranscriptDomain.deleteTranscript(
          access,
          params["session"] ?? "",
        );
      case "PUT /transcripts/:session":
        return await TranscriptDomain.putTranscript(
          access,
          params["session"] ?? "",
          request,
        );
      case "POST /transcripts/:session":
        return await TranscriptDomain.postTranscript(
          access,
          params["session"] ?? "",
          url,
          request,
        );
      case "POST /session/machine":
        return await MachineDomain.postBegin(access, request);
      case "POST /session/machine/end":
        return await MachineDomain.postEnd(access, request);
      case "POST /machines/ask":
        return await MachineDomain.postAsk(access, request);
      case "GET /machines":
        return MachineDomain.getMachines(access);
      case "GET /machine-choices":
        return await MachineDomain.getChoices(access);
      case "PUT /machine-choices/:id":
        return await MachineDomain.putChoice(
          access,
          params["id"] ?? "",
          request,
        );
      case "PUT /machines/:id":
        return await MachineDomain.putAnswer(
          access,
          params["id"] ?? "",
          request,
        );
      case "POST /session/usage":
        return await UsageDomain.postUsage(access, request);
      case "POST /usage/claude":
        return await UsageDomain.postClaude(access, request);
      case "GET /usage/goals":
        return UsageDomain.getGoals(access, url);
      case "GET /usage/days":
        return UsageDomain.getDays(access, url);
      case "GET /budget":
        return BudgetDomain.getBudget(access, url);
      case "GET /budget/reader":
        return await BudgetDomain.getReader(access);
      case "GET /budget/readers":
        return await BudgetDomain.getReaders(access, url);
      case "GET /budget/spare":
        return await BudgetDomain.getSpare(access);
      case "GET /budget/used":
        return BudgetDomain.getUsed(access, url);
      case "POST /budget/ask":
        return await BudgetDomain.postAsk(access);
      case "POST /budget/below/ask":
        return await BudgetDomain.postBelowAsk(access, request);
      case "POST /budget/below/spend":
        return await BudgetDomain.postBelowSpend(access, request);
      case "POST /budget/fundable":
        return await BudgetDomain.postFundable(access, request);
      case "POST /budget/give":
        return await BudgetDomain.postGive(access, request);
      case "POST /budget/land":
        return await BudgetDomain.postLand(access, request);
      case "PUT /budget/children/:id":
        return await BudgetDomain.putChild(access, params["id"] ?? "", request);
      case "POST /budget/fund":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.budget);
        return await BudgetDomain.postFund(access, request);
      case "POST /budget/above":
        return await BudgetDomain.postAbove(access, request);
      case "PUT /budget":
        AccountOps.refuseTokenOpened(access, OWN_PRESS.budget);
        return await BudgetDomain.putBudget(access, request);
      case "POST /connector/codes":
        return await ConnectorDomain.postCodes(access, request);
      case "POST /connector/token":
        return await ConnectorDomain.postToken(access, request);
      case "POST /connector/revoke":
        return await ConnectorDomain.postRevoke(access, request);
      case "GET /connector/grants":
        return ConnectorDomain.getGrants(access);
      case "DELETE /connector/grants/:id":
        return ConnectorDomain.deleteGrant(access, params["id"] ?? "");
      case "GET /site-admin":
        return AccountOps.json({ siteAdmin: context.entity.siteAdmin });
      case "PUT /site-admin":
        return AccountOps.json(
          await AccountOps.putSiteAdmin(
            access,
            AccountOps.parseSiteAdminBody(await AccountOps.readJson(request)),
            Date.now(),
          ),
        );
      case "GET /plan/usage":
        return AccountOps.json(await PlanOps.usageView(access));
      case "PUT /plan":
        return AccountOps.json(
          await PlanOps.setPlan(
            access,
            PlanOps.parseChange(await AccountOps.readJson(request), Date.now()),
          ),
        );
      case "GET /billing":
        return AccountOps.json(await BillingOps.view(access));
      case "POST /billing/checkout":
        return AccountOps.json(
          await BillingOps.startCheckout(
            access,
            BillingOps.parseCheckout(await AccountOps.readJson(request)),
          ),
          201,
        );
      case "POST /billing/portal":
        return AccountOps.json(
          await BillingOps.startPortal(
            access,
            BillingOps.parsePortal(await AccountOps.readJson(request)),
          ),
          201,
        );
      case "POST /billing/stripe":
        return AccountOps.json(
          BillingOps.acceptEvent(
            context,
            BillingOps.parsePointer(await AccountOps.readJson(request)),
          ),
        );
      case "GET /notice":
        return AccountOps.json(await NoticeOps.current(access));
      case "GET /notices":
        return AccountOps.json(await NoticeOps.list(access, url));
      case "POST /notices/usage": {
        // The payer's own crossing only: its Tenant's id is its account's.
        const body = await AccountOps.readJson(request);
        if (
          !Inbound.isUsageNoticeMessage(body) ||
          body.tenantId !== context.entity.accountId
        )
          throw new HttpError({
            status: 422,
            type: "invalid",
            message: "a usage notice of this account's own Tenant",
          });
        NoticeOps.usage(context, body, Date.now());
        return new Response(null, { status: 204 });
      }
      case "GET /whoami":
        return this.whoAmI(access);
      default:
        throw notPorted(route);
    }
  }

  /**
   * Construct the account (auth's create, after the directory claim): its Tenant and Inbox first,
   * then its row. The object's own name must be the body's id's, so a body can't construct one
   * account under another's name.
   */
  async construct(request: Request, rid: string): Promise<Response> {
    if (this.initContext() !== undefined) throw exists();
    const body = AccountOps.parseCreateBody(await AccountOps.readJson(request));
    if (!isNamed(this.env.AccountDomain, this.ctx.id, Account.objectName(body)))
      throw new HttpError({
        status: 400,
        type: "wrong-account",
        message: "accountId isn't this object's",
      });
    await AccountOps.constructExternal({ env: this.env }, body, rid);
    // After the awaits: a concurrent construction may have won.
    if (this.initContext() !== undefined) throw exists();
    this.schema.build();
    const now = Date.now();
    const entity = AccountSql.insert(
      this.ctx.storage.sql,
      AccountOps.newAccount(body, now),
    );
    const context = this.initContext();
    if (context === undefined)
      throw new HttpError({
        status: 500,
        message: "The row just written is gone",
      });
    // The row and its facts commit together; an agent's grant is made with it, at version 0.
    StreamOps.record(
      context,
      {
        type: "account/created",
        accountId: entity.accountId,
        login: entity.login,
        kind: entity.type,
        ownerId: entity.ownerId,
        name: entity.name,
      },
      now,
    );
    // A payer's limits follow, so its Tenant admits against them from the first push.
    PlanOps.recordLimits(context, now);
    if (body.type === "Bot") {
      // Made, with its first grant, in its audit log as its creator's (known here by id: their
      // object's call, the creator's own act). A placeholder's, as whoever made it, at the time it
      // really was: its `createdAt` is its identity's, shown only.
      const creator = body.creatorId;
      const placeholder = body.placeholder;
      AuditActs.act(
        context,
        {
          actor: {
            by: {
              kind: "account",
              id: placeholder?.by ?? creator,
              owner: null,
              chain: [],
            },
            through: null,
            login: null,
          },
          now,
        },
        () => {
          const agent = entity.accountId;
          AuditSql.entry(context.sql, {
            what: "agent",
            who: { kind: "account", id: agent },
            on: { kind: "agent", id: agent },
            before: null,
            after: {
              owner: entity.ownerId,
              creator,
              chain: body.chain,
              revokedAt: null,
              retiredAt: entity.retiredAt,
              ...(placeholder === undefined
                ? {}
                : { placeholder: true, shownCreatedAt: entity.createdAt }),
            },
          });
          AgentsOps.constructGrant(
            context,
            body.grant,
            body.chosen ?? null,
            now,
          );
        },
      );
      AgentsSql.insertTree(context.sql, entity.accountId, {
        creatorId: body.creatorId,
        chain: body.chain,
      });
      BudgetMoneyOps.construct(
        context,
        {
          amount: body.budget ?? null,
          by: body.creatorId,
          budgetId: body.budgetId ?? null,
        },
        now,
      );
      // Its home keeps its chain: who may read its pages there is auth's tree, not a caller's word.
      StreamOps.record(
        context,
        {
          type: "account/chain",
          accountId: entity.accountId,
          chain: body.chain,
        },
        now,
      );
      // A placeholder is retired from the start: its home hears so, and never assigns it or asks it
      // anything (its roles leave it out).
      if (entity.placeholder)
        StreamOps.record(
          context,
          { type: "account/retired", accountId: entity.accountId },
          now,
        );
    }
    // Delivered now; if the home Tenant doesn't take it, it's queued. Until it arrives, repo
    // refuses the agent (no-grant), so a late delivery fails closed.
    await StreamOps.deliverNow(context, rid);
    return AccountOps.json(entity, 201);
  }

  /**
   * Everything to itself, its person owner and an administrator (S(api, instance-export) for one too:
   * isSiteAdminReading); the public view to anyone else.
   */
  async getAccount(access: Account.ContextAccess): Promise<Response> {
    const full = await AccountOps.readsWhole(access);
    const context = this.initContext();
    if (context === undefined) throw notFound();
    return AccountOps.json(
      full ? context.entity : AccountOps.publicView(context.entity),
    );
  }

  /** The account itself changes its profile. */
  async patchAccount(
    access: Account.ContextAccess,
    request: Request,
  ): Promise<Response> {
    await AccountOps.requireProfileEditor(access);
    const change = AccountOps.parseProfileChange(
      await AccountOps.readJson(request),
    );
    const context = this.initContext();
    if (context === undefined) throw notFound();
    const entity = AccountOps.setProfile(context, change);
    await StreamOps.deliverNow(context, access.rid);
    return AccountOps.json(entity);
  }

  /** The caller's own account, session and budget: itself only. */
  async whoAmI(access: Account.ContextAccess): Promise<Response> {
    AccountOps.requireSelf(access);
    const { context } = access;
    const answer: Account.WhoAmI = {
      account: context.entity,
      session: SessionOps.currentSession(context),
      budget:
        context.entity.type === "Bot"
          ? await BudgetOps.askShownState(context, access.rid)
          : null,
      grant:
        context.entity.type === "Bot"
          ? (AgentsSql.selectGrant(context.sql, context.entity.accountId) ??
            null)
          : null,
    };
    return AccountOps.json(answer);
  }
}

const exists = (): HttpError =>
  new HttpError({
    status: 409,
    type: "constructed",
    message: "This account is already constructed",
  });

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(AccountDomain);

export { AccountDomain, alarmSubrequests, MIGRATIONS };
