// The session aspect's ops (program projects/runner/notebooks/server.md: sessions, waking, roles,
// resume; ported from the gateway's Account session methods and src/runners/sessions-routes.ts).
// At an agent's own object: its sessions on its owner's runners, the record of what is; the runner's
// RunnerQueue (repo) holds what githost wants there, and is told by its typed client only. At an
// owner's object: each agent's compact state as told (PUT /session/listed), with the runner its live
// session is on (RunnerPlacement, which pick counts).
//
// Who may: start, stop, set a goal or role, and wake it (mayRun): the agent's person owner, an
// account in its chain, or a site administrator (its own Account says so, one call, asked only when
// nothing nearer settles it). Reads: the agent itself, its person owner or its chain (reads make no
// call). Anyone else is answered 404, as if there were no such agent.
//
// Interleaving: the awaits are an administrator's check, the owner's pick, a seal's signing, the
// RunnerQueue's enqueue, the home Tenant's grant delivery and the Inbox's asleep. After each, what
// a write rests on is read again, and the writes run in one synchronous transaction. A start is
// recorded before its enqueue and undone here when the enqueue fails (POST /session/undo is the
// same undo, for a start whose request didn't live to do it).
//
// A goal or role set anew by someone else is a line in the agent's Inbox (the gateway's, reason
// `goal`), so a running agent hears it in its channel and an asleep one may be woken by it. It's
// queued in the change's transaction (session/line) and sent from the agent's queue after the
// request, so the request's calls stay as its row says.
import * as Ending from "./ending.ts";
import { agentImagesSaid, isAgentImage } from "@githost/lib/agent-image";
import {
  DEFAULT_RUNS_ON,
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
  type ModelChoice,
} from "@githost/lib/agent-model";
import {
  DEFAULT_AGENT_SIZE,
  agentSizesSaid,
  isAgentSize,
} from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import type { SqlStorage } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { accountsByIds, isAgentId, repoByName } from "@githost/directory/read";
import { meetEffort, meetModels } from "@githost/lib/grant";
import * as Goal from "../goal/goal.ts";
import * as GoalSql from "../goal/goal-sql.ts";
import * as GoalToldOps from "../goal/goal-told-ops.ts";
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Queue from "@githost/lib/queue";
import * as ChainSince from "@githost/lib/chain-since";
import type { Principal } from "@githost/lib/claims";
import * as InboxClient from "@githost/repo/inbox";
import * as Inbound from "@githost/lib/inbound";
import * as RecordClient from "@githost/repo/record-client";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as TunnelToken from "./tunnel-token.ts";
import * as AccountSql from "../account/account-sql.ts";
import { agentPage } from "../account/names.ts";
import type * as Agents from "../agents/agents.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as DeputyOps from "../agents/deputy-ops.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as SecretNames from "@githost/lib/secret-names";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as Budget from "../budget/budget.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import * as BudgetToldOps from "../budget/budget-told-ops.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as EndingOps from "../credential/ending-ops.ts";
import * as RunnerClient from "../runner/runner-client.ts";
import * as Runner from "../runner/runner.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import { signService, type Acting } from "../sign.ts";
import * as Stop from "../stop/stop.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type { Ingest } from "@githost/repo/tenant";
import * as TenantClient from "@githost/repo/tenant";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineOps from "../machine/machine-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import { failedWhy } from "@githost/lib/failed-turn";
import * as Session from "./session.ts";
import * as SessionClient from "./session-client.ts";
import * as SessionSql from "./session-sql.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A suspended agent's start: lifting the suspension is its own act. */
const suspended = (mark: Stop.Mark): HttpError =>
  new HttpError({
    status: 409,
    type: "suspended",
    message:
      "Suspended by " +
      mark.by.login +
      " at " +
      new Date(mark.at).toISOString() +
      ": lift it first, then start it",
  });

const noSession = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-session",
    message: "No such live session",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

// ---- Bodies

const RUNNER_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A start's runner: an id, "githost", or one of the owner's computers by name (Runner.MAX_RUNNER_NAME). */
const isRunnerAsked = (v: string): boolean =>
  RUNNER_ID.test(v) ||
  (v.trim() !== "" && v.length <= Runner.MAX_RUNNER_NAME && !/\p{Cc}/u.test(v));
/** A role's name: the file `<roles>/<role>.md` in its program (the gateway's guide.ts ROLE). */
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROGRAM = /^[^/\s]+\/[^/\s]+$/;

function parseGoal(value: unknown): Session.Goal | null {
  if (value === null) return null;
  const goal = Session.readGoal(value);
  if (goal === undefined)
    throw invalid(
      'goal: an issue {"repo": "owner/name", "number"}, an issue file {"repo", "path"}, or null',
    );
  return goal;
}

function parseMessage(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > Session.MAX_MESSAGE)
    throw invalid(
      "message: text, at most " + String(Session.MAX_MESSAGE) + " characters",
    );
  return value;
}

/** A role to read from a program, or null for none. */
type SessionRoleAsk = NonNullable<Session.StartBody["role"]>;

/** A guide as read from its program, before it's set on a session. */
type SessionGuideRead = Omit<Session.Guide, "setAt" | "setBy">;
/** A guide as read, with what its program gives its agents (for the start's job, never kept). */
type SessionGuideKit = SessionGuideRead & {
  readonly kit: RunnerQueue.JobKit | null;
  /** The model and effort its role's file names. */
  readonly runsOn: ModelChoice;
};

function parseRole(value: unknown): SessionRoleAsk | null {
  if (value === null) return null;
  if (
    !Session.isRecord(value) ||
    typeof value.role !== "string" ||
    !ROLE.test(value.role) ||
    typeof value.program !== "string" ||
    !PROGRAM.test(value.program)
  )
    throw invalid(
      'role: {"program": "owner/name", "role"}, the file roles/<role>.md there, or null',
    );
  return { program: value.program, role: value.role };
}

/** POST /session's body. */
function parseStartBody(body: unknown): Session.StartBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { runner, goal, message, role, fresh, resume, size, image } = body;
  const remoteControl = body.remoteControl;
  const { model, effort } = parseModelBody(body);
  const repos = Session.parseRepos(body.repos);
  if (typeof repos === "string") throw invalid(repos);
  if (
    runner !== null &&
    (typeof runner !== "string" || !isRunnerAsked(runner))
  )
    throw invalid(
      "runner: a runner's id or name, \"githost\" for its container, or null for the owner's pick",
    );
  if (typeof fresh !== "boolean") throw invalid("fresh: true or false");
  if (typeof resume !== "boolean") throw invalid("resume: true or false");
  if (size !== undefined && size !== null && !isAgentSize(size))
    throw invalid("size: one of " + agentSizesSaid() + ", or left out");
  if (image !== undefined && image !== null && !isAgentImage(image))
    throw invalid("image: one of " + agentImagesSaid() + ", or left out");
  if (
    remoteControl !== undefined &&
    remoteControl !== null &&
    typeof remoteControl !== "boolean"
  )
    throw invalid("remoteControl: true, false, or left out");
  return {
    runner,
    goal: parseGoal(goal),
    message: parseMessage(message),
    role: parseRole(role),
    repos,
    fresh,
    resume,
    ...(size === undefined || size === null ? {} : { size }),
    ...(image === undefined || image === null ? {} : { image }),
    ...(typeof remoteControl === "boolean" ? { remoteControl } : {}),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** PUT /session/model's body, and a start's: each a harness's word, null, or left out. */
function parseModelBody(body: unknown): Session.ModelBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { model, effort } = body;
  if (model !== undefined && model !== null && !isModelName(model))
    throw invalid(MODEL_SAID);
  if (effort !== undefined && effort !== null && !isEffortName(effort))
    throw invalid(EFFORT_SAID);
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** PUT /session/goal's body. */
function parseGoalBody(body: unknown): Session.GoalBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  return { goal: parseGoal(body.goal), message: parseMessage(body.message) };
}

/** PUT /session/role's body. */
function parseRoleBody(body: unknown): Session.RoleBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  return { role: parseRole(body.role) };
}

/** POST /session/undo's body. */
function parseUndoBody(body: unknown): Session.UndoBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { session, why } = body;
  if (typeof session !== "string" || session === "" || session.length > 128)
    throw invalid("session: a session's id");
  if (typeof why !== "string" || why.length > 500)
    throw invalid("why: at most 500 characters");
  return { session, why };
}

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** POST /session/wake-check's body. */
function parseWakeCheckBody(body: unknown): Session.WakeCheckBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { authors } = body;
  if (!Array.isArray(authors) || !authors.every(Inbound.isAuthor))
    throw invalid("authors: a list of ids");
  if (authors.length > 100) throw invalid("authors: at most 100");
  if (body.from !== undefined && !Inbound.isWakeFrom(body.from))
    throw invalid("from: {by, repoId, number, what, id}");
  if (body.asked !== undefined && !Inbound.isWakeAsked(body.asked))
    throw invalid("asked: {by, at}");
  if (!isTime(body.at)) throw invalid("at: a time");
  return { authors, from: body.from, asked: body.asked, at: body.at };
}

/** POST /session/heard's body. */
function parseHeardBody(body: unknown): Session.HeardBody {
  if (!Session.isRecord(body) || !isTime(body.at)) throw invalid("at: a time");
  if (body.gone !== undefined && body.gone !== true)
    throw invalid("gone: true or absent");
  return body.gone === true ? { at: body.at, gone: true } : { at: body.at };
}

/** PUT /session/listed's body: what the runner's placement needs, and nothing else. */
function parseListedBody(body: unknown): Session.ListedBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { agentId, generation, compact, runner } = body;
  if (!isId(agentId)) throw invalid("agentId: an agent's id");
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw invalid("generation: a count");
  if (
    runner !== null &&
    (typeof runner !== "string" || !RUNNER_ID.test(runner))
  )
    throw invalid("runner: a runner's id or null");
  if (
    !Session.isRecord(compact) ||
    !Session.isCompactState(compact.state) ||
    !(compact.since === null || isTime(compact.since)) ||
    !(compact.session === null || typeof compact.session === "string")
  )
    throw invalid("compact: {state, since, session}");
  return {
    agentId,
    generation,
    compact: {
      state: compact.state,
      since: compact.since,
      session: compact.session,
    },
    runner,
  };
}

// ---- Who may

/** The agent, read afresh: 404 for anything but an agent. */
function refreshAgent(
  context: Account.Context,
): Account.BotDef & Account.ValFields {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined || entity.type !== "Bot") throw notFound();
  context.entity = entity;
  return entity;
}

/** The agent's chain, creator first: empty when it has no tree row. */
function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/**
 * mayRun: the principal acting when it is this agent's person owner, an account in its chain, an
 * agent of its owner outside the chain with agents: write (DeputyOps, 2), or a site administrator (one call to its own Account, only when nothing nearer
 * settles it). 404 otherwise, as if there were no such agent. `what` is said in a refusal.
 */
async function requireMayRun(
  access: Account.ContextAccess,
  what: string,
  now: number,
): Promise<Principal> {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || principal.id === context.entity.accountId)
    throw notFound();
  // A session started, steered or woken hands the agent's standing to a runner: never on a
  // fine-grained token, which is narrower (rev-authority A1b).
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return principal;
  if (await AccountOps.isChainMember(access, chainOf(context)))
    return principal;
  const deputy = await DeputyOps.deputyOf(access, now);
  if (deputy !== undefined) return principal;
  if (await AccountOps.isSiteAdmin(access)) return principal;
  throw notFound();
}

/**
 * Who may read its sessions: the agent itself, its person owner, its chain (still a member, 1), an
 * owner of its organization (1), or a deputy of it (2), as may read its budget. 404 otherwise.
 */
async function requireReader(access: Account.ContextAccess): Promise<void> {
  if (!(await isReader(access))) throw notFound();
}

/** Whether the caller may read its sessions, as requireReader judges it (2 calls at most). */
async function isReader(access: Account.ContextAccess): Promise<boolean> {
  const { context } = access;
  if (context.entity.type !== "Bot") return false;
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access))
    return true;
  // Its chain, or else an owner of its organization, who may start, stop and fund it (1 either way).
  const chain = chainOf(context);
  const principal = AccountOps.principalOf(access);
  if (principal !== undefined && chain.includes(principal.id))
    return await AccountOps.isChainMember(access, chain);
  if (await AccountOps.isOrgOwner(access)) return true;
  // A deputy may start, stop and fund it, so it reads how its sessions went (DeputyOps, 2).
  return (await DeputyOps.deputyOf(access, Date.now())) !== undefined;
}

/** A service caller acting for `id`, by id: the queue consumers' and the agents' own messages. */
function requireActingFor(access: Account.ContextAccess, id: number): void {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== id
  )
    throw forbidden("Acting for another account");
}

// ---- The agent's record

/** A new session's id: 20 hex characters. */
function newSessionId(): string {
  return [...crypto.getRandomValues(new Uint8Array(10))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The agent as its runner's job names it: its login, its git identity (`<id>+<login>@noreply`), and
 * whether it may be held to a budget, which the runner must be able to keep: its own, or, for one
 * another agent made, one above it that it spends from (budget-spend-ops.ts). Whether that one has a
 * limit isn't known here without asking it, so any agent's agent counts as held.
 */
function jobAgentOf(
  context: Account.Context,
  agent: Account.Val,
  remoteControl: boolean = SessionSql.selectRemoteControl(
    context.sql,
    agent.accountId,
  ),
): Session.JobAgent {
  const chain = AgentsSql.selectTree(context.sql, agent.accountId)?.chain ?? [];
  // What its session was started on: its runner's container is a new one at each wake, and knows no more.
  const runs = SessionSql.selectLive(context.sql, agent.accountId);
  return {
    login: agent.login,
    ...gitIdentity(agent.login, agent.accountId, context.env.PUBLIC_ORIGIN),
    budget:
      LedgerSql.booksOf(context).limited || chain.some((id) => isAgentId(id)),
    ...(remoteControl ? { remote_control: true as const } : {}),
    ...runsOnOf(runs),
  };
}

/** The person whose Claude login this agent's Remote Control runs on: the one it answers to. */
function loginPersonOf(context: Account.Context): number | undefined {
  return context.entity.type === "Bot"
    ? EndingOps.personOf(context, context.entity)
    : undefined;
}
/** A session's model and effort as a job names them: each absent where it has none recorded. */
const runsOnOf = (
  s: ModelChoice | undefined,
): Pick<Session.JobAgent, "model" | "effort"> => ({
  ...(typeof s?.model === "string" ? { model: s.model } : {}),
  ...(typeof s?.effort === "string" ? { effort: s.effort } : {}),
});

/**
 * Whether this caller may turn the agent's Remote Control on or off. On, its sessions run on the
 * Claude login of the person it answers to (EndingOps.personOf), so only that person turns it on, by
 * their own hand, never an agent, a connector or another owner. Off spends nothing, so any person who
 * may start the agent turns it off.
 */
function requireMaySetRemoteControl(
  access: Account.ContextAccess,
  by: Stop.Standing,
  on: boolean,
): void {
  const principal = AccountOps.principalOf(access);
  const person = principal?.kind === "user" && by.rank !== "agent";
  const theirs = by.id === loginPersonOf(access.context);
  if (person && (!on || theirs)) return;
  throw new HttpError({
    status: 403,
    type: "remote-control-login-person-only",
    message: on
      ? "Only the person whose Claude login it would run on turns an agent's Remote Control on"
      : "Only a person turns an agent's Remote Control off",
  });
}

/**
 * Recompute the agent's compact state from its sessions: the newest not ended (a renew's new one
 * over the one it stops), `unheard` for a running one nothing takes for, else `none` since the last
 * ended. When it changed, the owner is to hear it: the listed mark is set, and the one
 * session/listed message queued if it wasn't. Call it in the transaction of the change.
 */
function recompact(context: Account.Context): void {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const open = SessionSql.selectOpen(sql, accountId);
  const next: Session.Compact =
    open === undefined
      ? {
          state: "none",
          since: SessionSql.selectLastEnded(sql, accountId),
          session: null,
        }
      : open.state === "running" && open.unheardAt !== null
        ? { state: "unheard", since: open.unheardAt, session: open.id }
        : { state: open.state, since: open.since, session: open.id };
  const row = SessionSql.ensureState(sql, accountId);
  // Held by a spent budget only while it's asleep: anything else it does is past that.
  const heldAt = next.state === "asleep" ? row.heldAt : null;
  if (heldAt !== row.heldAt) SessionSql.setHeld(sql, accountId, heldAt);
  const stopped = stoppedOf(context, heldAt);
  const said = stopped === null ? null : JSON.stringify(stopped);
  const before = Session.compactOfRow(row);
  const moved =
    before.state !== next.state ||
    before.since !== next.since ||
    before.session !== next.session;
  if (!moved && said === row.stopped) return;
  if (said !== row.stopped) SessionSql.setStopped(sql, accountId, said);
  if (moved) {
    SessionSql.writeCompact(sql, accountId, next);
    relist(context);
    if (next.state === "none") BudgetToldOps.ended(context);
  }
  recordRun(context, next, stopped);
}

/**
 * What stopped the agent that nobody chose, and what it's about, or null while it works, rests with
 * nothing against it, or was stopped by someone. Its home counts the agents stopped by one thing
 * together, so `about` is the one thing that would put it right (MECHANISMS.md "Home"). A budget
 * above it is known spent here by what it refused: its last turn, or a wake (`heldAt`). Its own being
 * spent is enough by itself, with a session still open or none yet: no call of its goes until it's funded.
 */
function stoppedOf(
  context: Account.Context,
  heldAt: number | null,
): Ingest.AgentStopped | null {
  const { sql, entity } = context;
  const { accountId } = entity;
  if (entity.type !== "Bot" || entity.retiredAt !== null) return null;
  if (StopSql.selectMark(sql, accountId) !== undefined) return null;
  const session =
    SessionSql.selectOpen(sql, accountId) ??
    SessionSql.selectNewest(sql, accountId);
  // Its person closed it on their own machine: that's how such a run is over, not a stop.
  if (session?.state === "ended" && session.endedWhy === ENDED_THERE)
    return null;
  const budgetId = LedgerSql.selectFrom(sql, accountId);
  const spentAt =
    budgetId === accountId
      ? Ledger.spentAt(LedgerSql.booksOf(context))
      : heldAt;
  const ending =
    session === undefined
      ? null
      : Ending.endingOf({
          state: session.state,
          endedWhy: session.endedWhy,
          wakeRefused: session.wakeRefused,
          waitsUntil: session.waitsUntil,
          exhausted: spentAt !== null,
          by: null,
        });
  if (ending === null && budgetId === accountId && spentAt !== null)
    return {
      cause: "budget",
      about: budgetAbout(context, budgetId),
      since: spentAt,
      until: null,
    };
  if (session === undefined || ending === null || !Ending.folds(ending.cause))
    return null;
  return {
    cause: ending.cause,
    about: aboutOf(context, session, ending.cause, budgetId),
    since:
      ending.cause === "budget" && spentAt !== null
        ? spentAt
        : (session.endedAt ?? session.since),
    until: ending.until,
  };
}

/** Who a spent budget waits on: the account whose it is, or for its own, whoever last gave it money, or made it. */
function budgetAbout(
  context: Account.Context,
  budgetId: number | undefined,
): Ingest.AgentStopped["about"] {
  const { accountId } = context.entity;
  const account = (id: number): Ingest.AgentStopped["about"] => ({
    kind: "account",
    id: String(id),
  });
  if (budgetId !== undefined && budgetId !== accountId)
    return account(budgetId);
  const given = LedgerSql.booksOf(context).money.findLast(
    (e) => e.agentId === accountId && e.microUsd > 0,
  );
  return account(
    given?.otherId ??
      given?.byId ??
      AgentsSql.selectTree(context.sql, accountId)?.creatorId ??
      accountId,
  );
}

/** The one thing that would put a stop right. */
function aboutOf(
  context: Account.Context,
  session: Session.Val,
  cause: Ending.Cause,
  budgetId: number | undefined,
): Ingest.AgentStopped["about"] {
  const { accountId, ownerId } = context.entity;
  const account = (id: number): Ingest.AgentStopped["about"] => ({
    kind: "account",
    id: String(id),
  });
  switch (cause) {
    case "budget":
      return budgetAbout(context, budgetId);
    case "limit":
      // No session says which Claude login it's on, only whose: githost's own container runs on its
      // owner's key, Remote Control on the login of the person it answers to, a computer on its own.
      if (session.metered) return account(ownerId ?? accountId);
      if (session.remoteControl)
        return account(loginPersonOf(context) ?? ownerId ?? accountId);
      return { kind: "runner", id: session.runner };
    case "machine-lost":
    case "credential":
    case "disk-full":
      // A container is its agent's alone.
      return session.metered
        ? account(accountId)
        : { kind: "runner", id: session.runner };
    case "no-machine":
    case "machine-minutes":
    case "never-taken":
    // One outage stops every agent of its owner's: one line for them all.
    case "provider-away":
      return account(ownerId ?? accountId);
    default:
      return account(accountId);
  }
}

/**
 * Tell the agent's home Tenant its run (account/run): its compact state and what its live session
 * is on, where either changes. The listing row's run until step 5's run transitions replace it.
 */
function recordRun(
  context: Account.Context,
  compact: Session.Compact,
  stopped: Ingest.AgentStopped | null,
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  const now = Date.now();
  StreamOps.record(
    context,
    {
      type: "account/run",
      accountId: agent.accountId,
      state: compact.state,
      since: compact.since,
      session: compact.session,
      goal:
        live === undefined || live.goal === null
          ? null
          : Session.goalKey(live.goal),
      stopped,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * Its money moved: what stopped it may have changed, though its run didn't. Its home hears when it
 * did. Call it in the transaction of the change.
 */
function restop(context: Account.Context): void {
  const { accountId } = context.entity;
  const row = SessionSql.ensureState(context.sql, accountId);
  const stopped = stoppedOf(context, row.heldAt);
  const said = stopped === null ? null : JSON.stringify(stopped);
  if (said === row.stopped) return;
  SessionSql.setStopped(context.sql, accountId, said);
  recordRun(context, Session.compactOfRow(row), stopped);
}

/** Tell the agent's home its run as it stands, changed or not. */
function recordNow(context: Account.Context): void {
  const { accountId } = context.entity;
  const row = SessionSql.ensureState(context.sql, accountId);
  const stopped = stoppedOf(context, row.heldAt);
  SessionSql.setStopped(
    context.sql,
    accountId,
    stopped === null ? null : JSON.stringify(stopped),
  );
  recordRun(context, Session.compactOfRow(row), stopped);
}

/**
 * POST /session/retell, at the agent: its owner (auth `retell`, for the owner) asks it to tell its
 * home what the listing keeps of it, as it stands: its run, its spend, its goal, its chosen model and
 * effort, its machine and any stop, on its stream; or,
 * retired, that it is and since when, which takes it off the list. No call here.
 */
function retell(access: Account.ContextAccess): void {
  const { context } = access;
  const { accountId, type, ownerId, retiredAt } = context.entity;
  if (type !== "Bot") throw notFound();
  requireActingFor(access, ownerId);
  context.storage.transactionSync(() => {
    if (retiredAt !== null) {
      StreamOps.record(
        context,
        { type: "account/retired", accountId },
        retiredAt,
      );
      StreamOps.schedulePending(context, Date.now());
      return;
    }
    relist(context);
    recordNow(context);
    BudgetToldOps.retell(context);
    AgentsOps.recordChoice(context, Date.now());
    GoalToldOps.changed(context, Date.now());
    tellMachine(context, Date.now(), true);
    AgentsOps.retellStop(context, Date.now());
  });
}

/**
 * The owner is to hear where the agent's live session runs (its compact state changed): the listed
 * mark is set and the generation goes up, and the one session/listed message is queued if the mark
 * wasn't set. Call it in the transaction of the change. Nothing for an account that isn't an agent.
 */
function relist(context: Account.Context): void {
  if (context.entity.type !== "Bot") return;
  if (SessionSql.markListed(context.sql, context.entity.accountId))
    QueueSql.enqueue(
      context.sql,
      { type: "session/listed" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * What the session is doing, as its plugin last said, unless it isn't up: then it isn't
 * working, whatever that said. A turn's end that never reached githost (it slept, stopped or was
 * held at its budget meanwhile) would otherwise read as busy for good.
 */
function activityOf(doing: Session.Doing, session: Session.Val): Session.Doing {
  if (
    doing.activity !== "working" ||
    session.state === "running" ||
    session.state === "starting"
  )
    return doing;
  return {
    ...doing,
    activity: "idle",
    activitySince: Math.max(doing.activitySince, session.since),
  };
}

/** The agent's compact state, as kept. */
function compactOf(context: Account.Context): Session.Compact {
  const row = SessionSql.selectState(context.sql, context.entity.accountId);
  return row === undefined ? Session.NO_SESSION : Session.compactOfRow(row);
}

/** A renewed session as it was before its renew: what an undo puts back. */
interface SessionRenewed {
  readonly ref: Session.Ref;
  readonly state: Session.State;
  readonly since: number;
}

/**
 * Undo a start: the session ended, a renewed one as it was, and a stop it lifted back as it stood.
 * An agent stopped, revoked or retired meanwhile has its renewed session stopped instead.
 * Synchronous: one transaction.
 */
function undo(
  context: Account.Context,
  ref: Session.Ref,
  /** Why it ended; null: its start was refused before any job was queued, and it goes. */
  why: string | null,
  renewed: SessionRenewed | null,
  now: number,
): void {
  AuditActs.following(context, now, "start-undone", () => {
    const { endedBy } = SessionSql.select(context.sql, ref) ?? {};
    // Refused by its runner's queue, so no job was ever queued: the refusal goes back to whoever
    // started it, and no session is left behind. Its transcript row goes at the next retention
    // pass, as a pruned session's. One undone later (undoStart) may have a job, and ends.
    if (why === null) {
      SessionSql.deleteUnstarted(context.sql, ref);
      TranscriptOps.scheduleAfterChange(context);
    } else SessionSql.move(context.sql, ref, "ended", now, { why });
    if (renewed !== null) {
      SessionSql.revert(context.sql, renewed.ref, renewed.state, renewed.since);
      const agent = refreshAgent(context);
      const stopped = StopOps.factOf(context);
      if (
        stopped !== null ||
        agent.revokedAt !== null ||
        agent.retiredAt !== null
      )
        stopEnded(
          context,
          { id: endedBy ?? undefined, login: stopped?.by },
          now,
        );
    }
    endGrant(context, now);
    if (StopOps.restore(context, ref.id))
      AgentsOps.bumpGrantVersion(context, now);
    recompact(context);
  });
}

// ---- The runner's queue

/** The RunnerQueue access for this agent: a service seal from auth for `purpose`, for the agent. */
async function runnerQueueAccess(
  access: RunnerAccess,
  purpose: "session" | "wake" | "machine",
): Promise<RunnerQueue.DomainAccess> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose,
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  return { RunnerQueueDomain: context.env.RunnerQueueDomain, token };
}

/** A RunnerQueue's refusal (409), as the caller hears it; anything else as it came. */
function refusalOf(error: unknown): unknown {
  if (!(error instanceof HttpError) || error.status !== 409) return error;
  switch (error.type) {
    case "revoked":
    case "wrong-owner":
    case "wrong-agent":
      return new HttpError({
        status: 422,
        type: "no-runner",
        message: "No such runner for this agent's owner",
      });
    case "busy":
      return new HttpError({
        status: 409,
        type: "busy",
        message: "This agent's last session on that runner is still stopping",
      });
    case "no-plugin":
      return new HttpError({
        status: 422,
        type: "no-plugin",
        message:
          "This agent has a budget, and its runner couldn't count what it spends or stop it there. " +
          "Set `plugin_dir` in the runner's config.json to githost's plugin, and restart githostd",
      });
    case "jobs-full":
    case "sessions-full":
      return new HttpError({
        status: 503,
        type: error.type,
        message: "That runner holds as many jobs or sessions as it may",
      });
    default:
      return new HttpError({
        status: 409,
        type: error.type ?? "refused",
        message: "The runner refused: " + (error.type ?? error.message),
      });
  }
}

/** The repositories a job clones, as this instance serves them: those named, else the goal's. */
function reposOf(
  named: readonly string[] | undefined,
  goal: Session.Goal | null,
  origin: string,
): RunnerQueue.JobSpec["repos"] {
  const repo = goal === null ? undefined : Session.goalRepo(goal);
  const repos = named ?? (repo === undefined ? [] : [repo]);
  return repos.length === 0
    ? undefined
    : repos.map((r) => ({
        url: origin.replace(/\/+$/, "") + "/" + r + ".git",
      }));
}

/**
 * How long the goal's repository keeps its sessions' transcripts (2: its id, then its Repo's
 * setting): 0 for none, null for the default. Only a repository of the agent's own owner decides it:
 * whoever answers for the agent decides whether it's recorded, so naming a stranger's repository
 * that says off changes nothing (1). One that doesn't answer (503), or whose config doesn't parse
 * (422, its line), refuses the start: recording against its setting can't be taken back, and the
 * start can be asked again.
 */
async function keptDays(
  access: Account.ContextAccess,
  goalRepo: string,
): Promise<number | null> {
  const { context } = access;
  const [owner = "", name = ""] = goalRepo.split("/");
  const repo = await repoByName(reads(context.env.directory), owner, name);
  if (repo === undefined || repo.ownerId !== refreshAgent(context).ownerId)
    return null;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  let kept: Awaited<ReturnType<typeof RecordClient.readTranscripts>>;
  try {
    kept = await RecordClient.readTranscripts(
      { RepoDomain: context.env.RepoDomain, token },
      repo.id,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    console.error("session/start: transcripts setting", repo.id, error);
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        goalRepo +
        " didn't say how its transcripts are kept, so nothing was started: try again",
    });
  }
  if (kept.error !== null)
    throw new HttpError({
      status: 422,
      type: "bad-config",
      message:
        goalRepo +
        "'s .githost/config doesn't parse, so it can't say whether to keep a transcript, and nothing was started: " +
        kept.error,
    });
  return kept.days;
}

/** Queue a wake for `session` on its runner, by `by` (the agent itself, for one githost wakes). */
async function enqueueWake(
  access: RunnerAccess,
  session: Session.Val,
  by: Pick<Principal, "id" | "login">,
): Promise<void> {
  const { context } = access;
  // A session on a person's own machine has no runner githost can ask: it wakes when they resume it.
  if (Machine.onMachine(session.runner)) return;
  const agent = refreshAgent(context);
  const queue = await runnerQueueAccess(access, "session");
  await RunnerQueueClient.enqueue(
    queue,
    { runnerId: session.runner },
    {
      spec: {
        kind: "wake",
        agent: jobAgentOf(context, agent),
        session: session.id,
        by: by.login,
      },
      agentId: agent.accountId,
      ownerId: agent.ownerId,
    },
  );
  // Queued: the session says who woke it ("Woken by …").
  const now = Date.now();
  context.storage.transactionSync(() => {
    SessionSql.markWoken(context.sql, session, by.id, now);
  });
}

/**
 * An asleep session gets a wake (its goal or role set anew); a refusal leaves the change standing.
 * One with nothing left of its budget isn't woken: funding it wakes it, and it hears the change then.
 */
async function wakeIfAsleep(
  access: RunnerAccess,
  session: Session.Val,
  by: Pick<Principal, "id" | "login">,
): Promise<void> {
  if (session.state !== "asleep") return;
  const { spentAt } = await BudgetSpendOps.standing(access.context, access.rid);
  if (spentAt !== null) return;
  try {
    await enqueueWake(access, session, by);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
  }
}

// ---- Routes at the agent

/** The caller's own seal, as a front passed it on or as it came. */
function callerSeal(access: Account.ContextAccess): string {
  const { caller } = access;
  if (caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  const seal =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.seal
      : caller.seal;
  if (seal === undefined) throw notFound();
  return seal;
}

/**
 * A role's program, and a seal for its Repo acting as `acting` (1: the repository's id). 422 when
 * there's no such repository.
 */
async function guideRepo(
  context: Account.Context,
  rid: string,
  acting: Acting,
  role: SessionRoleAsk,
): Promise<{ readonly repoId: number; readonly access: RecordAccess }> {
  const [owner = "", name = ""] = role.program.split("/");
  const repo = await repoByName(reads(context.env.directory), owner, name);
  if (repo === undefined) throw guideUnseen(role);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting,
    rid,
  });
  return {
    repoId: repo.id,
    access: { RepoDomain: context.env.RepoDomain, token },
  };
}

type RecordAccess = Parameters<typeof RecordClient.readGuide>[0];

/** 422: no repository by the program's name that the starter can read. */
const guideUnseen = (role: SessionRoleAsk): HttpError =>
  new HttpError({
    status: 422,
    type: "no-role",
    message: "role: there's no repository " + role.program + " you can read",
  });

/**
 * The starter's owner, an agent's, where the Repo finds its grant to judge the guide read made for it
 * by id from its queue; null for a person, or a starter that isn't the caller (the caller is the
 * starter wherever a guide is asked for).
 */
function ownerOfStarter(
  access: Account.ContextAccess,
  starter: number,
): number | null {
  const p = AccountOps.principalOf(access);
  return p === undefined || p.id !== starter ? null : p.owner;
}

/**
 * A guide's read or check refused, as the starter hears it: 422 no-role when the role isn't there
 * for them (they can't read its program, or it names no such role), saying which: an agent never
 * starts without the instructions it was given. 503 when the repository doesn't answer.
 */
function guideRefusal(
  error: unknown,
  role: SessionRoleAsk,
  repoId: number,
): HttpError {
  if (!(error instanceof HttpError) || error.status >= 500) {
    console.error("session/role: reading the guide", repoId, error);
    return new HttpError({
      status: 503,
      type: "unavailable",
      message: role.program + " didn't answer for the role's guide: try again",
    });
  }
  if (error.status === 422)
    return new HttpError({
      status: 422,
      type: "no-role",
      message: "role: " + error.message + " (in " + role.program + ")",
    });
  if (error.status === 403 || error.status === 404) return guideUnseen(role);
  return error;
}

/**
 * Whether the starter may have a role's guide, asked on their own seal without reading it (2: the
 * repository's id, then its Repo's GET /record/guide/check, which reads no file). The guide itself is
 * read from the session's queue (session/prepare), where a program's engine may take minutes to
 * answer, acting for the starter by id: their seal lives only as long as this request.
 */
async function checkGuide(
  access: Account.ContextAccess,
  role: SessionRoleAsk,
): Promise<void> {
  const repo = await guideRepo(
    access.context,
    access.rid,
    { on: callerSeal(access) },
    role,
  );
  try {
    await RecordClient.checkGuide(repo.access, repo.repoId, role.role);
  } catch (error) {
    throw guideRefusal(error, role, repo.repoId);
  }
}

/**
 * A role's guide, read from its program's repository now, as `acting` may read it (2: the
 * repository's id, then its Repo's GET /record/guide). Refused as guideRefusal says.
 */
async function readGuide(
  context: Account.Context,
  rid: string,
  acting: Acting,
  role: SessionRoleAsk,
  /** The starter's owner when it's an agent, as the Repo judges the read by (RecordClient.readGuide). */
  owner: number | null,
): Promise<SessionGuideKit> {
  const repo = await guideRepo(context, rid, acting, role);
  try {
    const read = await RecordClient.readGuide(
      repo.access,
      repo.repoId,
      role.role,
      owner,
    );
    return {
      ...read,
      kit: read.kit ?? null,
      // Absent from a Repo older than it: its file names neither.
      runsOn: read.runsOn ?? { model: null, effort: null },
      program: role.program,
    };
  } catch (error) {
    throw guideRefusal(error, role, repo.repoId);
  }
}

/** Record a role's guide on a session. */
function writeGuide(
  context: Account.Context,
  ref: Session.Ref,
  guide: SessionGuideRead,
  by: number,
  now: number,
): void {
  SessionSql.upsertGuide(context.sql, ref, {
    role: guide.role,
    program: guide.program,
    commit: guide.commit,
    files: guide.files,
    cut: guide.cut,
    text: guide.text,
    by,
    now,
  });
}

/**
 * The last session that ran, if a start asking to resume goes on from it: stopped, and resumed only
 * where the runner the owner picks is the one it ran on (startAs; a runner named by its name is known
 * only then). Starts since that never ran (refused, or given up before their container came) have no
 * conversation of their own, so they don't stand between the agent and the one it had; nor does one
 * on a person's own machine, which no runner can go on from.
 */
function resumable(
  sql: SqlStorage,
  accountId: number,
  body: Pick<Session.StartBody, "runner" | "resume">,
): Session.Val | undefined {
  const last = body.resume
    ? SessionSql.selectLastRan(sql, accountId)
    : undefined;
  return last !== undefined &&
    last.state === "ended" &&
    // Or "stopped, not confirmed: …": its runner stops what's left of it before it takes a job.
    last.endedWhy?.startsWith("stopped") === true &&
    last.nativeId !== null
    ? last
    : undefined;
}

/**
 * POST /session: start the agent's session (`fresh`: renew its live one, in the same folder on the
 * same runner; `resume`: resume its last stopped session's conversation, on that runner, if it
 * can). Recorded here as starting, and answered then (202), with what's still `pending`: its role's
 * guide to read and its runner's job to queue, which the agent's own queue does (session/prepare),
 * since a program's engine may take minutes to read a guide. Named no runner and resuming or
 * renewing none, the owner picks one (1 call). A goal's repository says how the transcript is kept
 * (2 calls), and whether the starter may have a role's guide is asked of its program (2).
 *
 * The same start asked again by the same caller while its session is live answers that session
 * (200), so a client that lost the answer can ask again; another start is busy (409).
 *
 * A suspended agent isn't started (409 `suspended`, naming who suspended it and when): its
 * suspension is lifted first (DELETE /stop), as its own act. A suspension that comes while this
 * waits refuses it too.
 */
async function startSession(
  access: Account.ContextAccess,
  body: Session.StartBody,
  now: number,
): Promise<Session.Started> {
  const { context } = access;
  const mark = StopOps.markOf(context);
  const by = await StopOps.standingOf(access, "start", now);
  if (mark !== undefined) throw suspended(mark);
  if (body.remoteControl !== undefined)
    requireMaySetRemoteControl(access, by, body.remoteControl);
  // Being above it lets an agent steer and stop it; a new session takes its grant's `agents: "write"`,
  // and runs on what its grant lets it give (#236).
  const limit =
    by.rank === "agent"
      ? limitOf(await AgentsOps.requireStartsAgents(access, by, now))
      : undefined;
  const key = await startKey(by, body);
  const again = startedAgain(access, key);
  if (again !== undefined) return again;
  const budget = await BudgetSpendOps.standing(context, access.rid);
  return await startAs(
    access,
    by,
    body,
    { mark, budget, limit },
    null,
    now,
    key,
  );
}

/**
 * What a start by hand asked, as a key: whoever asked it and the whole body, so only the very same
 * start answers the session it started.
 */
async function startKey(
  by: Stop.Standing,
  body: Session.StartBody,
): Promise<string> {
  const said = JSON.stringify([
    by.id,
    body.runner,
    body.goal,
    body.message,
    body.role,
    body.repos ?? null,
    body.fresh,
    body.resume,
    body.size ?? null,
    body.image ?? null,
    body.remoteControl ?? null,
    // Left out and null differ: null chooses nothing.
    body.model === undefined ? "kept" : [body.model],
    body.effort === undefined ? "kept" : [body.effort],
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(said),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The live session this very start already started, answered again; undefined when it's none. */
function startedAgain(
  access: Account.ContextAccess,
  key: string,
): Session.Started | undefined {
  const { context } = access;
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  if (
    live === undefined ||
    SessionSql.selectStartKey(context.sql, live) !== key
  )
    return undefined;
  return {
    ...viewFor(access, live),
    pending: pendingOf(context, live),
    again: true,
  };
}

/** What's still to do before a session's start or recast is done (SessionPrepare). */
function pendingOf(
  context: Account.Context,
  ref: Session.Ref,
): Session.Pending[] {
  const p = SessionSql.selectPrepare(context.sql, ref);
  if (p === undefined) return [];
  return [
    ...(p.role === undefined ? [] : ["guide" as const]),
    ...(p.job === undefined ? [] : ["runner" as const]),
  ];
}

/** How long a start's or recast's preparation is tried before its session fails (or the recast is let go). */
const PREPARE_MS = 10 * 60_000;

/** The runner's job a start queues once its guide is read: RunnerQueue's enqueue body. */
type PrepareJob = Parameters<typeof RunnerQueueClient.enqueue>[2];

/**
 * The start itself, once whoever starts it (`by`) is known to be allowed to: the same for a start by
 * hand and a mod's (startByMod). `was`: the stop read before `by` was judged, which a stop made
 * meanwhile mustn't be confused with, and the budget it spends from as it stood. `cause`: a mod's, recorded on the session. `key`: a start by
 * hand's (startKey).
 */
async function startAs(
  access: Account.ContextAccess,
  by: Stop.Standing,
  body: Session.StartBody,
  was: {
    readonly mark: Stop.Mark | undefined;
    readonly budget: Budget.Standing;
    /** What the agent that starts it may start agents on; undefined where nothing limits it. */
    readonly limit: Session.ModelLimit | undefined;
  },
  cause: Session.Cause | null,
  now: number,
  key: string | undefined,
  /** Set when githost starts it for `by`, who isn't the caller: their owner, when they're an agent. */
  onBehalf?: { readonly owner: number | null },
): Promise<Session.Started> {
  const { context } = access;
  requireStartWithin(context, by, was.limit, body);
  // Words alone name no repository: nothing says its transcripts are off.
  const goalRepo = body.goal === null ? undefined : Session.goalRepo(body.goal);
  const asked =
    goalRepo === undefined ? null : await keptDays(access, goalRepo);
  // The role asked, else the one the renewed or resumed session has, read again as its program has
  // it now: a resumed conversation still needs its instructions after its next compaction. Whether
  // the starter may have it is asked now; the guide is read from the queue.
  const self = context.entity.accountId;
  const held = body.fresh
    ? SessionSql.selectLive(context.sql, self)
    : resumable(context.sql, self, body);
  const checked = body.role ?? held?.guide ?? null;
  // On someone's behalf there's no seal of theirs to ask on: the read from the queue, made as them,
  // is what says whether they may have it.
  if (checked !== null && onBehalf === undefined)
    await checkGuide(access, { program: checked.program, role: checked.role });
  let agent = requireRunnable(context, was.budget);
  const { sql } = context;
  const accountId = agent.accountId;
  let live = SessionSql.selectLive(sql, accountId);
  let renewed: Session.Val | undefined;
  let resumes: Session.Val | undefined;
  if (body.fresh) {
    // Any live session, one still starting too: one whose runner never answered is renewed, not
    // left stuck (a plain start over it is busy). Its queue ends its start in the fresh job's place.
    if (live === undefined) throw noSession();
    if (Machine.onMachine(live.runner))
      throw new HttpError({
        status: 422,
        type: "on-machine",
        message:
          "This session runs on someone's own machine, so it's renewed there: start a new conversation in Claude Code",
      });
    renewed = live;
  } else if (live === undefined || !asleepOnMachine(live)) {
    // Asleep only for want of budget, and funded since (requireRunnable refused it otherwise): it's
    // woken where it stopped, with its memory, rather than refused as busy (githost#126).
    if (live !== undefined && Session.waitsOnBudget(live))
      return await wakeFunded(access, live, by);
    if (live !== undefined) throw busy();
    resumes = resumable(sql, accountId, body);
  } else resumes = resumable(sql, accountId, body);
  // Asked of the owner whether a runner is named or not: a computer takes only those its list allows,
  // a resumed or renewed session's included. One named, by its id or its name, is asked for as named:
  // the id it is decides whether the renewal stays put and whether the stopped session resumes.
  const { id: runner, container } = await pickRunner(
    access,
    agent,
    by,
    body.runner ?? renewed?.runner ?? resumes?.runner ?? null,
  );
  if (renewed !== undefined && runner !== renewed.runner)
    throw new HttpError({
      status: 422,
      type: "wrong-runner",
      message: "A renewed session stays on its runner",
    });
  if (resumes !== undefined && runner !== resumes.runner) resumes = undefined;
  if (body.size !== undefined && container === null)
    throw new HttpError({
      status: 422,
      type: "no-size",
      message:
        "A size is for an agent in githost's own container; this one runs on a computer, which has the size it has",
    });
  if (body.image !== undefined && container === null)
    throw new HttpError({
      status: 422,
      type: "no-image",
      message:
        "An image is for an agent in githost's own container; this one runs on a computer, which has what it has",
    });
  // After the await: what the record holds now decides. A revoke or retire meanwhile refuses,
  // and nothing has been recorded yet, so nothing is left live.
  agent = requireRunnable(context, was.budget);
  live = SessionSql.selectLive(sql, accountId);
  // One left asleep on a person's own machine, its plugin gone: this start takes over from it.
  const left = live !== undefined && asleepOnMachine(live) ? live : undefined;
  if (renewed === undefined ? live !== left : live?.id !== renewed.id)
    throw busy();
  const ref = { accountId, id: newSessionId() };
  // The role it runs with, as the record holds it now: a role set anew on the renewed session while
  // this waited is the one read, its guide still to read there or read already.
  const current = renewed ?? resumes;
  const renewedNow =
    renewed === undefined ? undefined : SessionSql.select(sql, renewed);
  const recast =
    renewed === undefined
      ? undefined
      : SessionSql.selectPrepare(sql, renewed)?.role;
  const role = body.role ?? recast ?? (renewedNow ?? current)?.guide ?? null;
  // Given none, a start goes on with the goal its last session had: a renew's, a resumed
  // conversation's, or a stopped or failed one's started again (a restart from the Agents page or a
  // person's connector names none). Saying it once is enough. A role likewise, for a renew.
  // The agent's own goal says it, so one called done or cleared isn't taken up again; an agent whose
  // goal was set before goals were the agent's has it only on those sessions. A session on a
  // person's own machine starts with none, so it's passed over unless it was given one.
  const agentGoal = GoalSql.select(sql, accountId);
  const goal =
    body.goal ??
    (agentGoal !== undefined
      ? Goal.isHeld(agentGoal.state)
        ? Goal.toSession(agentGoal)
        : null
      : (renewed?.goal ??
        resumes?.goal ??
        SessionSql.selectLastGoal(sql, accountId) ??
        null));
  // A goal's repository says how long the transcript is kept; without one, a renewed or resumed
  // session's setting carries over. A resumed conversation's log holds what was said before, so
  // one that kept none still keeps none.
  const before = renewed ?? resumes;
  const carried =
    before === undefined
      ? null
      : TranscriptOps.transcriptOf(context, before.id).keepDays;
  const keepDays =
    resumes !== undefined && carried === 0
      ? 0
      : body.goal === null
        ? carried
        : asked;
  const origin = context.env.PUBLIC_ORIGIN;
  const job: PrepareJob = {
    spec: {
      kind:
        renewed !== undefined
          ? "fresh"
          : resumes !== undefined
            ? "resume"
            : "start",
      agent: jobAgentOf(
        context,
        agent,
        body.remoteControl ?? SessionSql.selectRemoteControl(sql, accountId),
      ),
      session: ref.id,
      by: by.login,
      ends: renewed?.id,
      resumes: resumes?.id,
      native_id: resumes?.nativeId ?? undefined,
      goal: goal ?? undefined,
      message: body.message ?? undefined,
      repos: reposOf(body.repos, goal, origin),
      // Off: the runner uploads none (and an append would be refused).
      ...(keepDays === 0 ? { transcripts: false as const } : {}),
    },
    agentId: accountId,
    ownerId: agent.ownerId,
    ...(container === null
      ? {}
      : {
          container: {
            ...container,
            ...(body.size === undefined ? {} : { size: body.size }),
            ...(body.image === undefined ? {} : { image: body.image }),
          },
        }),
  };
  const lifted = AuditActs.byCaller(access, now, () => {
    StopOps.requireSameStop(context, was.mark);
    // Started on a goal, that's the agent's: the one it has already isn't set again.
    if (
      body.goal !== null &&
      (agentGoal === undefined ||
        !Goal.isHeld(agentGoal.state) ||
        Session.goalKey(Goal.toSession(agentGoal)) !==
          Session.goalKey(body.goal))
    ) {
      GoalSql.set(sql, accountId, Goal.ofSession(body.goal, body.message), {
        by: by.id,
        now,
      });
      GoalToldOps.changed(context, now);
    }
    if (renewed !== undefined)
      SessionSql.move(sql, renewed, "stopping", now, { by: by.id });
    if (left !== undefined) endMachineSession(context, left, "renewed", now);
    if (body.remoteControl !== undefined)
      SessionSql.setRemoteControl(
        sql,
        accountId,
        body.remoteControl ? { by: by.id, at: now } : undefined,
      );
    // Again in the transaction, for a choice made meanwhile.
    requireStartWithin(context, by, was.limit, body);
    const chosen = choose(context, body, by.id, now);
    SessionSql.insert(
      sql,
      {
        ...ref,
        chosen,
        runner,
        runnerOwnerId: agent.ownerId,
        startedBy: by.id,
        goal,
        message: body.message,
        renews: renewed?.id ?? null,
        resumes: resumes?.id ?? null,
        cause,
        // On a person's own sign-in, its calls don't pass githost's door.
        metered:
          container !== null &&
          !(
            body.remoteControl ?? SessionSql.selectRemoteControl(sql, accountId)
          ),
      },
      now,
    );
    if (key !== undefined) SessionSql.setStartKey(sql, ref, key);
    // Its machine, as its codespace shows it (program#394): a container keeps its size until a start
    // names another; a computer is no machine of githost's.
    SessionSql.setMachineSize(
      sql,
      accountId,
      container === null
        ? null
        : (body.size ??
            SessionSql.selectMachine(sql, accountId).size ??
            DEFAULT_AGENT_SIZE),
    );
    if (container !== null) machineStarting(context, now);
    // Its size, or whose login it runs on, may have changed with no transition.
    tellMachine(context, now);
    TranscriptOps.begin(context, ref.id, keepDays);
    // Its guide read and its job queued from its own queue, so this answers now.
    SessionSql.upsertPrepare(sql, ref, {
      session: ref.id,
      byId: by.id,
      byLogin: by.login,
      byOwner:
        onBehalf === undefined ? ownerOfStarter(access, by.id) : onBehalf.owner,
      role:
        role === null ? undefined : { program: role.program, role: role.role },
      job: JSON.stringify(job),
      recast: undefined,
      limit: was.limit,
      askedAt: now,
      giveUpAt: now + PREPARE_MS,
    });
    enqueuePrepare(context, ref.id, 0, now);
    // Sessions let go take their transcripts at the next retention pass.
    const pruned = SessionSql.prune(sql, accountId);
    MachineSql.deleteSessionMachines(sql, accountId, pruned.ids);
    GoalSql.forgetRests(sql, accountId, pruned.ids);
    if (pruned.ids.length > 0) TranscriptOps.scheduleAfterChange(context);
    const lifted = StopOps.lift(context, ref.id);
    if (lifted) AgentsOps.bumpGrantVersion(context, now);
    recompact(context);
    return lifted;
  });
  // Not delivered, it's queued: the agent's requests wait (grant-pending) until its home has it.
  if (lifted) await StreamOps.deliverNow(context, access.rid);
  const started = SessionSql.select(sql, ref);
  if (started === undefined) throw noSession();
  return {
    ...viewFor(access, started),
    pending: pendingOf(context, ref),
    again: false,
  };
}

/** Queue the session's preparation, after `attempt` failed tries, at `at`. Call it in a transaction. */
function enqueuePrepare(
  context: Account.Context,
  session: string,
  attempt: number,
  at: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/prepare", session, attempt },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/** The wait before a preparation's next try, after `attempt` failures: 2 s, doubling, at most a minute. */
function prepareRetryMs(attempt: number): number {
  return Math.min(2_000 * 2 ** Math.min(attempt, 10), 60_000);
}

/**
 * The session/prepare message: read the role's guide still to read, as whoever asked may (2), and
 * record it; then read a start's devcontainer.json from its goal's repository (withDevcontainer, 2) and
 * queue its job on its runner (1). A recast's guide is said to the agent
 * (session/line) and wakes it if asleep (1), as setRole did when it read the guide itself. Tried
 * again with backoff; a refusal that will answer the same (no such role, a runner that refuses), or
 * PREPARE_MS gone by, fails the start (its session ends `failed: …`), or lets a recast go with the
 * role as it was. Done or let go, its row goes. Never throws.
 */
async function tellPrepare(
  context: Account.Context,
  message: { readonly session: string; readonly attempt?: number | undefined },
): Promise<void> {
  const { sql } = context;
  const ref = { accountId: context.entity.accountId, id: message.session };
  const access = { context, rid: crypto.randomUUID() };
  const p = SessionSql.selectPrepare(sql, ref);
  if (p === undefined) return;
  const open = (): Session.Val | undefined => {
    const s = SessionSql.select(sql, ref);
    // A start's job goes only to a session still starting; a recast's guide to one still live.
    const ok =
      s !== undefined &&
      (s.state === "starting" ||
        (p.job === undefined &&
          (s.state === "running" || s.state === "asleep")));
    return ok ? s : undefined;
  };
  if (open() === undefined) {
    context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
    return;
  }
  let why: string;
  try {
    if (p.role !== undefined) {
      const guide = await readGuide(
        context,
        access.rid,
        { for: p.byId },
        p.role,
        p.byOwner,
      );
      // After the await: a recast asked meanwhile is read next; this one is let go.
      const now = Date.now();
      const after = context.storage.transactionSync(() => {
        const still = SessionSql.selectPrepare(sql, ref);
        const session = open();
        if (
          session === undefined ||
          still === undefined ||
          still.role?.role !== p.role?.role ||
          still.role?.program !== p.role?.program ||
          still.askedAt !== p.askedAt
        )
          return undefined;
        // Set when it was asked (a start's startedAt, a recast's request), as it was read then.
        writeGuide(context, ref, guide, still.byId, still.askedAt);
        // A start's alone: a recast's session goes on with what it runs on, and its next takes these.
        SessionSql.fillRunsOn(sql, ref, guide.runsOn, "role");
        if (still.recast !== undefined && p.byId !== context.entity.accountId) {
          const set = SessionSql.select(sql, ref);
          enqueueLine(context, {
            kind: "role",
            session: ref.id,
            role: set?.guide?.role ?? null,
            now:
              set?.guide === null || set?.guide === undefined
                ? ""
                : set.guide.role + "@" + set.guide.commit,
            was: still.recast.was,
            by: p.byId,
            at: set?.guide?.setAt ?? now,
          });
        }
        const job =
          still.job === undefined
            ? undefined
            : withKit(JSON.parse(still.job) as PrepareJob, guide.kit);
        const rest = { ...still, role: undefined, job, recast: undefined };
        if (job === undefined) SessionSql.deletePrepare(sql, ref);
        else
          SessionSql.upsertPrepare(sql, ref, {
            ...rest,
            job: JSON.stringify(job),
          });
        return { session: SessionSql.select(sql, ref), recast: still.recast };
      });
      if (after === undefined) return;
      if (after.recast !== undefined && after.session !== undefined)
        await wakeIfAsleep(access, after.session, {
          id: p.byId,
          login: p.byLogin,
        });
    }
    const next = SessionSql.selectPrepare(sql, ref);
    if (next?.job === undefined || next.role !== undefined) return;
    if (open() === undefined) {
      context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
      return;
    }
    await fillRunsOn(access, ref);
    requireFilledWithin(context, ref, next);
    const job = await withDevcontainer(
      context,
      access.rid,
      p,
      JSON.parse(next.job) as PrepareJob,
    );
    // After both awaits: the session as it stands now.
    const ready = open();
    if (ready === undefined) {
      context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
      return;
    }
    const queue = await runnerQueueAccess(access, "session");
    try {
      await RunnerQueueClient.enqueue(
        queue,
        { runnerId: ready.runner },
        {
          ...job,
          spec: {
            ...job.spec,
            agent: { ...job.spec.agent, ...runsOnOf(ready) },
          },
        },
      );
    } catch (error) {
      throw refusalOf(error);
    }
    context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
    return;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
    const final =
      error instanceof HttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429;
    const attempt = message.attempt ?? 0;
    const now = Date.now();
    if (!final && now + prepareRetryMs(attempt) < p.giveUpAt) {
      console.error("session/prepare: will try again", ref.id, error);
      context.storage.transactionSync(() =>
        enqueuePrepare(
          context,
          ref.id,
          attempt + 1,
          now + prepareRetryMs(attempt),
        ),
      );
      return;
    }
    console.error("session/prepare: failed", ref.id, error);
  }
  await failPrepare(access, ref, why, Date.now());
}

/**
 * 403 unless what a start runs on, as `body` chooses over what's chosen for it, lies within `limit`:
 * what the agent starting it may start agents on.
 */
function requireStartWithin(
  context: Account.Context,
  by: Stop.Standing,
  limit: Session.ModelLimit | undefined,
  body: Session.ModelBody,
): void {
  if (limit === undefined) return;
  const was = SessionSql.selectModelChoice(
    context.sql,
    context.entity.accountId,
  );
  AgentsOps.requireChoiceWithin(by.login, limit, {
    model: body.model === undefined ? was.model : body.model,
    effort: body.effort === undefined ? was.effort : body.effort,
  });
}

/** What both of two limits allow; undefined where neither limits. */
function narrower(
  a: Session.ModelLimit | undefined,
  b: Session.ModelLimit | undefined,
): Session.ModelLimit | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return {
    models: meetModels(a.models, b.models),
    effort: meetEffort(a.effort, b.effort),
  };
}

/** A grant's limit on what its agent starts agents on; undefined where it has none. */
function limitOf(grant: Agents.Grant | null): Session.ModelLimit | undefined {
  const models = grant?.models ?? null;
  const effort = grant?.effort ?? null;
  return models === null && effort === null ? undefined : { models, effort };
}

/**
 * 403, so its start fails saying so, unless what a start was filled in with (its role's file's, its
 * maker's, githost's default) lies within what the agent that started it may start agents on. What was
 * chosen was checked as it was asked.
 */
function requireFilledWithin(
  context: Account.Context,
  ref: Session.Ref,
  p: SessionSql.Prepare,
): void {
  if (p.limit === undefined) return;
  const s = SessionSql.select(context.sql, ref);
  if (s === undefined) return;
  AgentsOps.requireChoiceWithin(p.byLogin, p.limit, {
    model: s.model,
    effort: s.effort,
  });
}

/**
 * Give a starting session what neither a choice nor its role's file said: what the agent that made it
 * runs on (GET /session/runs-on there, 1), or githost's default for one a person made. Its maker,
 * never whoever starts, renews or wakes it, so who does that changes nothing.
 */
async function fillRunsOn(
  access: RunnerAccess,
  ref: Session.Ref,
): Promise<void> {
  const { context } = access;
  const s = SessionSql.select(context.sql, ref);
  if (s === undefined || (s.model !== null && s.effort !== null)) return;
  const maker = chainOf(context)[0];
  let runs: ModelChoice | undefined;
  if (maker !== undefined && isAgentId(maker)) {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["auth"],
      acting: { for: ref.accountId },
      rid: access.rid,
    });
    try {
      runs = await SessionClient.getRunsOn(
        { AccountDomain: context.env.AccountDomain, token },
        { accountId: maker },
      );
    } catch (error) {
      // Its maker's account is gone: nobody above has said. Anything else is tried again.
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
  }
  context.storage.transactionSync(() => {
    if (runs !== undefined)
      SessionSql.fillRunsOn(context.sql, ref, runs, "creator");
    SessionSql.fillRunsOn(context.sql, ref, DEFAULT_RUNS_ON, "default");
  });
}

/**
 * GET /session/runs-on, at an agent: what it runs on, for one it made that nobody chose for. Its newest
 * session's, else what's chosen for its next. Null where githost doesn't know, as for one connected from
 * its own machine: what that runs on is its harness's, and nobody may be told it's the same.
 */
function runsOn(access: Account.ContextAccess): ModelChoice {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const { accountId } = context.entity;
  const ran = SessionSql.selectRunsOn(context.sql, accountId);
  if (ran !== undefined) return ran;
  return SessionSql.selectModelChoice(context.sql, accountId);
}

/** GET /session/model: what's chosen for its next session, for whoever may read its sessions. */
async function chosen(access: Account.ContextAccess): Promise<ModelChoice> {
  await requireReader(access);
  return SessionSql.selectModelChoice(
    access.context.sql,
    access.context.entity.accountId,
  );
}

/**
 * What's chosen for the agent once `body` is taken: written, and told to its home, when it changes. In
 * a transaction.
 */
function choose(
  context: Account.Context,
  body: Session.ModelBody,
  by: number,
  now: number,
): ModelChoice {
  const { accountId } = context.entity;
  const before = SessionSql.selectModelChoice(context.sql, accountId);
  const after = {
    model: body.model === undefined ? before.model : body.model,
    effort: body.effort === undefined ? before.effort : body.effort,
  };
  if (after.model === before.model && after.effort === before.effort)
    return before;
  SessionSql.setModelChoice(context.sql, accountId, after, by, now);
  AuditSql.entry(context.sql, {
    what: "model",
    who: { kind: "account", id: accountId },
    on: { kind: "agent", id: accountId },
    before: { ...before },
    after: { ...after },
  });
  AgentsOps.recordChoice(context, now);
  return after;
}

/**
 * PUT /session/model: choose the model and effort its next session starts on. Nothing is started or
 * woken, and a session that's live goes on with what it has. An agent's choice is held to its grant's
 * `models` and `effort` (1: its grant); a person's isn't.
 */
async function setModel(
  access: Account.ContextAccess,
  body: Session.ModelBody,
  now: number,
): Promise<ModelChoice> {
  if (body.model === undefined && body.effort === undefined)
    throw invalid("model or effort is required (null: choose none)");
  // Whoever may start it, an organization's owner included: it's what their next start runs on.
  const by = await StopOps.standingOf(access, "start", now);
  // An agent chooses within what its grant lets it give (#236), as it would at a start.
  const limit =
    by.rank === "agent"
      ? limitOf((await AgentsOps.grantAt(access, by.id)).covers)
      : undefined;
  refreshAgent(access.context);
  return AuditActs.byCaller(access, now, () => {
    const chosen = choose(access.context, body, by.id, now);
    if (limit !== undefined)
      AgentsOps.requireChoiceWithin(by.login, limit, chosen);
    return chosen;
  });
}

/** The job kinds that begin a session in a container, and so read its devcontainer.json again. */
const READS_DEVCONTAINER: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "fresh",
  "resume",
]);

/** The repository the agent's machine was last started for, by id: told to its home when it changed. */
function noteMachineRepo(
  context: Account.Context,
  repoId: number | null,
): void {
  context.storage.transactionSync(() => {
    if (
      SessionSql.setMachineRepo(context.sql, context.entity.accountId, repoId)
    )
      tellMachine(context, Date.now());
  });
}

/**
 * A start's job with its goal repository's devcontainer.json (lib's devcontainer.ts), read now as the
 * starter may read it (2: the repository's id, then its Repo's GET /record/devcontainer): githostd
 * applies it in the container, and its hostRequirements raise the container's size, never lower it.
 * Only for githost's own container, whose machine it configures, and only as a session begins: a wake
 * keeps what its start read, as a codespace keeps its config until it's rebuilt. A goal repository the
 * starter or the agent can't read (gone, or not theirs) starts without one, as its clone will fail and
 * say so. For another owner's repository, or a fork, the Repo answers one that applies nothing.
 */
async function withDevcontainer(
  context: Account.Context,
  rid: string,
  starter: {
    readonly byId: number;
    readonly byOwner: number | null;
  },
  job: PrepareJob,
): Promise<PrepareJob> {
  const { spec, container } = job;
  const agent = context.entity;
  const goal = spec.goal;
  if (
    container === undefined ||
    !READS_DEVCONTAINER.has(spec.kind) ||
    agent.type !== "Bot"
  )
    return job;
  if (goal === undefined || !("repo" in goal)) {
    noteMachineRepo(context, null);
    return job;
  }
  const [owner = "", name = ""] = goal.repo.split("/");
  const repo = await repoByName(reads(context.env.directory), owner, name);
  // What its codespace is of, as GitHub's is of one repository: the one this start is for.
  noteMachineRepo(context, repo?.id ?? null);
  if (repo === undefined) return job;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: starter.byId },
    rid,
  });
  let read: Awaited<ReturnType<typeof RecordClient.readDevcontainer>>;
  try {
    read = await RecordClient.readDevcontainer(
      { RepoDomain: context.env.RepoDomain, token },
      repo.id,
      null,
      starter.byOwner,
      { accountId: agent.accountId, ownerId: agent.ownerId },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) {
      console.error("session/prepare: no devcontainer read", repo.id, error);
      return job;
    }
    throw error;
  }
  if (read === null) return job;
  return {
    ...job,
    spec: { ...spec, devcontainer: read.devcontainer },
    container: {
      ...container,
      ...(read.size === undefined ? {} : { sizeAtLeast: read.size }),
      // An image the start named wins over the file's, as a machine type named at create does.
      ...(read.image === undefined || container.image !== undefined
        ? {}
        : { image: read.image }),
    },
  };
}

/** A start's job with what its program gives its agents (its kit), read with the guide. */
function withKit(job: PrepareJob, kit: SessionGuideKit["kit"]): PrepareJob {
  return kit === null ? job : { ...job, spec: { ...job.spec, kit } };
}

/**
 * A preparation that can't be done: a start's session ends `failed: <why>` (the one it renewed goes
 * back as undoStart puts it), so no start is left starting; a recast is let go, its session keeping
 * the role it had. Its row goes either way. Whoever made the agent hears (1), as of a start its
 * runner refuses: the caller was answered 202 long before, and nobody else is looking.
 */
async function failPrepare(
  access: RunnerAccess,
  ref: Session.Ref,
  why: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const p = SessionSql.selectPrepare(sql, ref);
  const session = SessionSql.select(sql, ref);
  context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
  if (p === undefined || session === undefined) return;
  const agent = context.entity;
  if (p.job === undefined || session.state !== "starting") {
    // A recast let go: the role it was asked for isn't there, or couldn't be read in time.
    if (
      p.role !== undefined &&
      session.state !== "ended" &&
      agent.type === "Bot"
    )
      await tellMaker(
        access,
        agent,
        agent.login +
          " keeps its role: " +
          p.role.role +
          " couldn't be read: " +
          Session.wordsOf(why),
        "role-refused",
        now,
      );
    return;
  }
  const renewed =
    session.renews === null
      ? undefined
      : SessionSql.select(sql, {
          accountId: ref.accountId,
          id: session.renews,
        });
  undo(
    context,
    ref,
    "failed: " + why,
    renewed === undefined
      ? null
      : {
          ref: renewed,
          state: renewed.nativeId === null ? "starting" : "asleep",
          since: now,
        },
    now,
  );
  // Its supervisors' timeline has the failed start, as when its runner refuses it.
  const moment = endedMoment(session, "failed: " + why);
  context.storage.transactionSync(() => {
    SessionSql.markMomentTold(sql, ref, now);
    StreamOps.record(
      context,
      {
        type: "account/session",
        accountId: ref.accountId,
        session: ref.id,
        ...moment,
        by: null,
      },
      now,
    );
  });
  if (agent.type === "Bot")
    await tellMaker(
      access,
      agent,
      failure(
        agent,
        moment,
        session.cause === null
          ? undefined
          : "hook " + session.cause.hook + " in " + session.cause.repo.name,
      ),
      "ended",
      now,
    );
}

/**
 * POST /session/mod: a repository's mod asked to start this agent (`$.start`, githost-mod-start), and
 * what it was answered: the session started, or why not, in a sentence the hook's run shows. Asked
 * again with the same key, it answers as it did the first time and starts nothing.
 *
 * A refusal of the agent's own (who answers for the mod, its budget, its stop, a live session) is an
 * answer. Anything else (a repository or a runner's queue that didn't answer) is thrown, so the
 * message is tried again.
 */
async function startByMod(
  access: Account.ContextAccess,
  m: Inbound.ModStartMessage,
  now: number,
): Promise<Session.ModStart> {
  const { sql, entity } = access.context;
  const had = SessionSql.selectModStart(sql, entity.accountId, m.key);
  if (had !== undefined) return had;
  let answer: Session.ModStart;
  try {
    const started = await modStart(access, m, now);
    answer = { key: m.key, session: started.id, why: null };
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429
    )
      throw error;
    answer = { key: m.key, session: null, why: modWhy(error, entity.login) };
  }
  return SessionSql.insertModStart(sql, entity.accountId, answer, Date.now());
}

/**
 * A mod's start, as whoever landed its register.ts, who must be able to start this agent by hand
 * (StopOps.standingsOf, 1; an agent with its grant's `agents: write`, ≤ 1): landing the file is what
 * makes its hooks theirs, whoever wrote it. A mod lifts no stop, and starts only an agent with a
 * budget and something left of it. The session hears the hook's words under a line saying what started it, and keeps
 * that (`cause`).
 */
async function modStart(
  access: Account.ContextAccess,
  m: Inbound.ModStartMessage,
  now: number,
): Promise<Session.View> {
  const { context } = access;
  const { entity } = context;
  const [lander] = await StopOps.standingsOf(access, [m.lander]);
  if (lander === null || lander === undefined)
    throw refusedByMod(
      m.lander.login +
        ", who put the mod in place, couldn't start " +
        entity.login +
        " by hand, and a mod starts only an agent that whoever put it in place could",
    );
  const limit =
    lander.rank === "agent"
      ? limitOf(await AgentsOps.requireStartsAgents(access, lander, now))
      : undefined;
  if (m.picker !== undefined) await refuseOwnPick(access, m.picker);
  const mark = StopOps.markOf(context);
  if (mark !== undefined)
    throw refusedByMod(
      entity.login +
        " is stopped, and a mod doesn't lift a stop: whoever may can start it by hand",
    );
  const budget = await BudgetSpendOps.standing(context, access.rid, 2);
  if (budget.state.budget === null)
    throw refusedByMod(
      entity.login + " has no budget, and a mod starts only an agent with one",
    );
  const cause: Session.Cause = {
    kind: "mod",
    repo: { repoId: m.repo.repoId, name: m.repo.name },
    run: m.run,
    hook: m.hook,
    event: m.cause.event,
    subject: m.cause.subject,
    by: m.cause.by,
    brought: m.cause.brought,
    ...(m.cause.fork === true ? { fork: true } : {}),
    ...(m.picker === undefined
      ? {}
      : { picker: { accountId: m.picker.id, login: m.picker.login } }),
  };
  const body: Session.StartBody = {
    runner: null,
    goal: m.goal === null ? null : { repo: m.repo.name, number: m.goal },
    message: modLine(cause) + (m.message === "" ? "" : "\n\n" + m.message),
    role: null,
    fresh: false,
    resume: false,
  };
  return await startAs(
    access,
    lander,
    body,
    { mark: undefined, budget, limit },
    cause,
    now,
    undefined,
  );
}

/**
 * A mod starts no agent that its own chain picked (program project/hooks notebooks/api-as-author.md
 * §6): an assignment or review request made by the agent itself, by an agent above it, or by one it
 * made (or one they made), so agents can't set each other off in a loop. Below it is the picker's own
 * chain's to say (GET /tree there, 1); a person or an account with no tree has none.
 */
async function refuseOwnPick(
  access: Account.ContextAccess,
  picker: Inbound.ModStartPerson,
): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const refuse = (): never => {
    throw refusedByMod(
      entity.login +
        " was picked by " +
        (picker.id === entity.accountId
          ? "itself"
          : picker.login + ", an agent in its own chain") +
        ", and a mod doesn't start an agent its own chain picked",
    );
  };
  if (picker.id === entity.accountId) refuse();
  if (picker.kind !== "agent") return;
  const above =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  if (above.includes(picker.id)) refuse();
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "mod-start",
    aud: ["auth"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  try {
    const tree = await AgentsClient.getTree(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: picker.id },
    );
    if (tree.chain.includes(entity.accountId)) refuse();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
}

/** The line githost writes above a mod's words: which hook started the session, and on what. */
function modLine(c: Session.Cause): string {
  return (
    "register.ts's hook " +
    c.hook +
    " in " +
    c.repo.name +
    " started you, on " +
    c.event +
    " (" +
    (c.fork === true
      ? "a fork's pull request " + c.subject.id
      : c.subject.type + " " + c.subject.id) +
    ") by " +
    c.by.login +
    (c.brought ? ", who brought it by git" : "") +
    (c.picker === undefined
      ? ""
      : ", and " + c.picker.login + " chose you there") +
    "."
  );
}

const refusedByMod = (message: string): HttpError =>
  new HttpError({ status: 422, type: "mod-start", message });

/**
 * A refusal of a mod's start in the words of the docs' list (docs/using/mods.md, `$.start`), for the
 * hook's run, where it follows "didn't start <agent>: ": the start by hand's own words are said to
 * whoever asked, and some begin with a capital or tell them to stop or renew it.
 */
function modWhy(error: HttpError, login: string): string {
  if (error.type === "busy")
    return (
      login + " is already running, and a mod starts only an agent that isn't"
    );
  if (error.type === "revoked") return login + " is retired or revoked";
  const m = error.message;
  return m.charAt(0).toLowerCase() + m.slice(1);
}

/** The agent, if it may start a session: not revoked or retired, with something left of its budget (422). */
function requireRunnable(
  context: Account.Context,
  budget: Budget.Standing,
): Account.BotDef & Account.Val {
  const agent = refreshAgent(context);
  if (agent.revokedAt !== null || agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message: "This agent is revoked or retired",
    });
  requireUnspent(agent, BudgetSpendOps.again(context, budget));
  return agent;
}

/**
 * Refuse (422) to have an agent run when nothing is left of the budget it spends from, whoever asks:
 * funding it comes first. It says how much of its own it handed to other agents, which it didn't spend.
 */
function requireUnspent(
  agent: Account.BotDef & Account.Val,
  { budgetId, spentAt, state }: Budget.Standing,
): void {
  if (spentAt === null) return;
  if (budgetId !== agent.accountId)
    throw new HttpError({
      status: 422,
      type: "budget",
      message:
        agent.login +
        " has no budget of its own, and the budget above it that it spends from is spent: fund that one, or give " +
        agent.login +
        " a budget of its own",
    });
  throw new HttpError({
    status: 422,
    type: "budget",
    message:
      agent.login +
      " has nothing left of its " +
      (state.budget === null ? "" : Budget.usd(state.budget) + " ") +
      "budget" +
      (state.allotted === 0
        ? ""
        : " (it handed " + Budget.usd(state.allotted) + " to agents it made)") +
      ": fund it first",
  });
}

/** A start on a session asleep for want of budget, funded since: its wake, and the session. */
async function wakeFunded(
  access: Account.ContextAccess,
  live: Session.Val,
  by: Pick<Principal, "id" | "login">,
): Promise<Session.Started> {
  await enqueueWake(access, live, by);
  const woken = SessionSql.select(access.context.sql, live) ?? live;
  return {
    ...viewFor(access, woken),
    pending: pendingOf(access.context, live),
    again: false,
  };
}

const busy = (): HttpError =>
  new HttpError({
    status: 409,
    type: "busy",
    message: "This agent has a live session: stop or renew it",
  });

/**
 * The owner's pick of a runner for this agent's start (1 call): the one named, its container, or one
 * of the owner's computers that `by` may start agents on; 422, with what to do about it, when there's
 * none, or the one named won't take `by`.
 */
async function pickRunner(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  by: { readonly id: number; readonly login: string },
  runner: string | null,
): Promise<{
  readonly id: string;
  readonly container: Runner.Container | null;
}> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["auth"],
    acting: { for: agent.accountId },
    rid: access.rid,
  });
  const picked = await RunnerClient.pickRunner(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agent.ownerId },
    { agentId: agent.accountId, by: by.id, runner },
  );
  if (!picked.picked && picked.why === "not-allowed") {
    // Said so it can be passed on in a sentence: whose computer, who adds, and whom.
    const { name, owner } = picked;
    const adder = owner ?? "whoever registered it";
    throw new HttpError({
      status: 422,
      type: "not-allowed",
      message:
        `${name} is ${owner === null ? "a computer whose" : owner + "'s computer, whose"} list doesn't have ` +
        `${by.login} on it. Ask ${adder} to add ${by.login} on ${name}'s page`,
    });
  }
  if (!picked.picked && picked.why === "no-container")
    throw new HttpError({
      status: 422,
      type: "no-container",
      message:
        picked.because === "off"
          ? "This githost doesn't run agents in its own containers. Start it on a computer instead"
          : picked.because === "not-chosen"
            ? SecretNames.notForAgent(picked.secret)
            : "There's no Claude credential for this agent to run on in githost's containers: " +
              (picked.ownerType === "Organization"
                ? "an owner of " + picked.owner
                : picked.owner) +
              " can set ANTHROPIC_API_KEY as a Codespaces secret of " +
              picked.owner,
    });
  if (!picked.picked && picked.why === "ambiguous")
    throw new HttpError({
      status: 422,
      type: "ambiguous-runner",
      message:
        `More than one of this agent's owner's computers is named ${picked.name}: name one by its id (${picked.ids.join(", ")})`,
    });
  if (!picked.picked && runner !== null)
    throw new HttpError({
      status: 422,
      type: "no-runner",
      message:
        "There's no runner of this agent's owner by that id or name" +
        (picked.why !== "unknown"
          ? ""
          : picked.runners.length === 0
            ? `, and none ${by.login} may start agents on`
            : `. Those ${by.login} may start agents on: ` +
              picked.runners.map((r) => `${r.name} (${r.id})`).join(", ")),
    });
  if (!picked.picked)
    throw new HttpError({
      status: 422,
      type: "no-runner",
      message:
        "There's nowhere to run this agent. Its owner can set ANTHROPIC_API_KEY as a Codespaces secret for it, and githost runs it in a container, or register a computer to run it on (githostd register)",
    });
  return { id: picked.id, container: picked.container };
}

/**
 * PUT /stop: stop the agent, with a session or without one (DELETE /session is the same for one that
 * has a session, 404 without). The stop is recorded (StopOps.putStop), so from its next request every
 * token of the agent's own may read and save its work and nothing else, until it's started again
 * (startSession) or its stop is lifted (liftStop).
 *
 * Its session is stopping, which keeps its runner's tokens good until the runner answers (an hour
 * at most), so its work is pushed home; asked again past that hour, it's ended here. The grant
 * version goes up and reaches the home Tenant first (1), so seals minted before the stop are
 * refused; then the runner's stop job (1), queued again when it's
 * asked again, since the first may never have reached the runner. A runner with nothing
 * to stop ends it here; any other refusal is said, and the session stays stopping. A delivery that
 * failed is queued, and said (503) after the job is queued. A retired agent is refused (422). The
 * agents it made stay its own: a lift gives it back whole (retiring is what passes them up).
 */
async function stopAgent(
  access: Account.ContextAccess,
  params: SessionStopParams,
): Promise<Session.Stopped> {
  const { now } = params;
  const by = await StopOps.standingOf(access, "stop", now);
  const { context } = access;
  const agent = refreshAgent(context);
  // Its session was stopped as it was retired, and its runs were left to finish: "stopped" would say
  // they're cut off.
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message:
        "This agent is retired, so there's nothing to stop. CI runs it started before that finish; to cut them off from githost, revoke it, and to end one, cancel it",
    });
  const open = SessionSql.selectOpen(context.sql, agent.accountId);
  // Past the hour (its tokens are done), it's ended here, as when the runner has nothing to stop.
  const overdue = open !== undefined && isOverdue(open, now);
  const changed = AuditActs.byCaller(access, now, () => {
    const stopped = StopOps.putStop(context, by, params.why, now);
    const stopping = open !== undefined && open.state !== "stopping";
    if (stopping)
      SessionSql.move(context.sql, open, "stopping", now, { by: by.id });
    if (stopped || stopping) AgentsOps.bumpGrantVersion(context, now);
    if (overdue) endOverdue(context, open, now);
    recompact(context);
    return stopped || stopping;
  });
  const delivered = changed
    ? await StreamOps.deliverNow(context, access.rid)
    : "done";
  if (open !== undefined && !overdue) await queueStop(access, open, by.login);
  if (delivered === "failed") throw undelivered("The agent is stopped");
  // Whose stop stands: this one, or one above it made before.
  const stopped = StopOps.saidOf(context) ?? {
    at: now,
    by: by.login,
    why: params.why,
  };
  const last =
    open === undefined ? undefined : SessionSql.select(context.sql, open);
  return {
    stopped,
    session: last === undefined ? null : { id: last.id, state: last.state },
  };
}

/** Has its runner had its hour to stop it? Its tokens are done. */
function isOverdue(session: Session.Val, now: number): boolean {
  return (
    session.state === "stopping" && now - session.since >= Session.LAST_HOUR_MS
  );
}

/** End a session its runner didn't finish stopping in its hour. Call it in a transaction. */
function endOverdue(
  context: Account.Context,
  session: Session.Val,
  now: number,
): void {
  SessionSql.move(context.sql, session, "ended", now, {
    why: "stopped; its runner didn't finish stopping within the hour",
  });
  recompact(context);
  TranscriptOps.scheduleAfterChange(context);
  endGrant(context, now);
}

/**
 * A session just ended. A retired agent's home held its grant only so this session could save its
 * work, so now it hears the empty one (AgentsOps.homeGrant), from the agent's queue. Call it in the
 * transaction that ends the session.
 */
function endGrant(context: Account.Context, now: number): void {
  const { entity } = context;
  if (entity.type !== "Bot" || entity.retiredAt === null) return;
  if (AgentsOps.bumpGrantVersion(context, now))
    StreamOps.scheduleDelivery(context, now, 0);
}

/** PUT /stop's: when, and why in the suspender's words. */
interface SessionStopParams {
  readonly now: number;
  /** In the stopper's words: '' when they gave none. */
  readonly why: string;
}

/**
 * DELETE /session: end the agent's open session, and only that (404 `no-session` without one). Its
 * runner pushes what's unpushed and ends it (the stop job, 1), as a suspension's does; past its hour
 * it's ended here. The agent isn't suspended: its other tokens, wherever it runs, go on as before,
 * and the agents it made stay its own. Whoever may suspend it may (StopOps.standingOf). A retired
 * agent is refused (422), as a suspension is.
 */
async function endSession(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const by = await StopOps.standingOf(access, "stop", now);
  const { context } = access;
  const agent = refreshAgent(context);
  requireNotRetired(agent);
  const open = SessionSql.selectOpen(context.sql, agent.accountId);
  if (open === undefined) throw noSession();
  const overdue = isOverdue(open, now);
  const changed = AuditActs.byCaller(access, now, () => {
    const stopping = open.state !== "stopping";
    if (stopping)
      SessionSql.move(context.sql, open, "stopping", now, { by: by.id });
    if (overdue) endOverdue(context, open, now);
    recompact(context);
    return stopping || overdue;
  });
  // Its owner's list hears the session's state (1); a failure stays queued, and the end stands.
  if (changed) await StreamOps.deliverNow(context, access.rid);
  if (!overdue) await queueStop(access, open, by.login);
}

/** PUT /stop's body: none, or `{why}` (a string of at most Stop.MAX_WHY characters, or null). */
function parseStopBody(body: unknown): { readonly why: string } {
  if (body === null) return { why: "" };
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { why } = body;
  if (why === undefined || why === null) return { why: "" };
  if (typeof why !== "string" || why.length > Stop.MAX_WHY)
    throw invalid(
      "why: at most " + String(Stop.MAX_WHY) + " characters, or null",
    );
  return { why: why.trim() };
}

const undelivered = (saved: string): HttpError =>
  new HttpError({
    status: 503,
    type: "grant-undelivered",
    message:
      saved +
      ". It can do nothing until this reaches its home, which is queued; we're retrying",
  });

/**
 * DELETE /stop: let a stopped agent work again without starting a session, as one working outside
 * githost on its own token does. Whoever may start it again may (StopOps.requireMayLift). Its home
 * hears before this answers (1). Nothing when it isn't stopped. A retired agent's stays (422): it's
 * what keeps its last session to saving its work.
 */
async function liftStop(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const { context } = access;
  const held = StopOps.markOf(context);
  const by = await StopOps.standingOf(access, "start", now);
  if (held === undefined) return;
  StopOps.requireMayLift(context, by, held);
  const lifted = AuditActs.byCaller(access, now, () => {
    requireNotRetired(refreshAgent(context));
    StopOps.requireSameStop(context, held);
    const lifted = StopOps.lift(context, "");
    if (lifted) AgentsOps.bumpGrantVersion(context, now);
    return lifted;
  });
  if (lifted && (await StreamOps.deliverNow(context, access.rid)) === "failed")
    throw undelivered("The stop is lifted");
}

function requireNotRetired(agent: Account.Val): void {
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message: "This agent is retired",
    });
}

/** A RunnerQueue's refusals of a stop that say there's nothing there to stop. */
const NOTHING_TO_STOP: ReadonlySet<string> = new Set([
  "no-session",
  "ended",
  // The runner was removed, or is another owner's now: no job reaches it.
  "revoked",
  "wrong-owner",
]);

/** The agent's own object, and the request it acts in: what a call to its runner's queue needs. */
type RunnerAccess = Pick<Account.ContextAccess, "context" | "rid">;

/**
 * Queue the stop of `open` on its runner (1), which keeps one waiting; nothing there to stop ends it.
 * A retired agent's is a retire: the runner ends it the same way, then reclaims the agent's folder
 * once its work is kept. `by`: the login of who stopped it, undefined when githost did.
 */
async function queueStop(
  access: RunnerAccess,
  open: Session.Val,
  by: string | undefined,
): Promise<void> {
  const { context } = access;
  // On a person's own machine there's no runner to tell: it's over here, and the stop that stands
  // refuses what its plugin asks of githost from now on.
  if (Machine.onMachine(open.runner)) {
    context.storage.transactionSync(() =>
      endMachineSession(context, open, "stopped", Date.now()),
    );
    return;
  }
  const agent = refreshAgent(context);
  try {
    const queue = await runnerQueueAccess(access, "session");
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: open.runner },
      {
        spec: {
          kind: agent.retiredAt === null ? "stop" : "retire",
          agent: jobAgentOf(context, agent),
          session: open.id,
          by,
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status !== 409 ||
      !NOTHING_TO_STOP.has(error.type ?? "")
    )
      throw error;
    // The runner has no live session to stop (it ended there, or the runner is gone): it's over.
    const now = Date.now();
    context.storage.transactionSync(() => {
      SessionSql.move(context.sql, open, "ended", now, {
        why:
          "stopped; the runner had nothing to stop (" +
          (error.type ?? "refused") +
          ")",
      });
      recompact(context);
      TranscriptOps.scheduleAfterChange(context);
      endGrant(context, now);
    });
  }
}

/**
 * The agent is revoked or retired: its open session is stopping, and its runner is told from
 * the agent's queue (session/stop), so it stops working and spending there too. Whether the agent may
 * still save its work is its token's (Session.mayHoldToken): a retired one's may, a revoked one's
 * not. Call it in the transaction that ends the account, or that puts a renewed session back after
 * one did (undo). True when it has an open session.
 */
function stopEnded(
  context: Account.Context,
  by: {
    readonly id: number | undefined;
    readonly login: string | undefined;
  },
  now: number,
): boolean {
  const open = SessionSql.selectOpen(context.sql, context.entity.accountId);
  if (open === undefined) return false;
  if (open.state !== "stopping")
    SessionSql.move(context.sql, open, "stopping", now, { by: by.id });
  recompact(context);
  QueueSql.enqueue(
    context.sql,
    { type: "session/stop", session: open.id, by: by.login },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
  return true;
}

/**
 * The session/stop message, at the agent: tell the session's runner to stop it (1), unless it has
 * ended. Must not be lost: whatever the failure, it's tried again with backoff while the session is
 * open, since it goes on spending until its runner hears. Told, it looks again when the runner's hour
 * is up, and ends a session still stopping then, telling the runner a last time in case it never
 * heard. Never throws.
 */
async function tellStop(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly by?: string | undefined;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const ref = { accountId: context.entity.accountId, id: message.session };
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || session.state === "ended") return;
  if (Machine.onMachine(session.runner)) {
    // Its account ended (stopEnded): the machine's session ends here, and a retired agent's folder
    // on the runner it had before is still to reclaim.
    const retired = refreshAgent(context).retiredAt !== null;
    context.storage.transactionSync(() => {
      endMachineSession(
        context,
        session,
        retired ? "retired" : "revoked",
        Date.now(),
      );
      if (retired) reclaimFolder(context, { login: message.by });
    });
    return;
  }
  const stillOpen = (): boolean =>
    SessionSql.select(context.sql, ref)?.state === "stopping";
  const overdue = isOverdue(session, Date.now());
  try {
    await queueStop({ context, rid: crypto.randomUUID() }, session, message.by);
    if (!overdue && stillOpen())
      QueueSql.enqueue(
        context.sql,
        { type: "session/stop", session: session.id, by: message.by },
        {
          priority: Queue.PRIORITY_FOREGROUND,
          scheduled: session.since + Session.LAST_HOUR_MS,
        },
      );
    if (!overdue) return;
  } catch (error) {
    console.error("session/stop: failed", error);
  }
  if (overdue) {
    context.storage.transactionSync(() => {
      if (stillOpen()) endOverdue(context, session, Date.now());
    });
    return;
  }
  const attempt = message.attempt ?? 0;
  QueueSql.enqueue(
    context.sql,
    {
      type: "session/stop",
      session: message.session,
      by: message.by,
      attempt: attempt + 1,
    },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: Date.now() + Session.listedRetryMs(attempt),
    },
  );
}

/**
 * Retired with no session open (stopEnded found none): the runner of its newest session on one still
 * holds its folder, so that runner is told from the agent's queue (session/retire). Call it in the retire's
 * transaction.
 */
function reclaimFolder(
  context: Account.Context,
  by: { readonly login: string | undefined },
): void {
  const last = SessionSql.selectNewestOnRunner(
    context.sql,
    context.entity.accountId,
  );
  if (last === undefined) return;
  QueueSql.enqueue(
    context.sql,
    { type: "session/retire", session: last.id, by: by.login },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/**
 * The session/retire message, at a retired agent with no open session: queue a retire job for its
 * newest session on that session's runner (1), which reclaims the agent's folder there once its work
 * is kept, and notes the session again if it has forgotten it. Tried again with backoff until the job
 * is in or refused for good. Never throws.
 */
async function tellRetire(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly by?: string | undefined;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = refreshAgent(context);
  const session = SessionSql.select(context.sql, {
    accountId: agent.accountId,
    id: message.session,
  });
  if (session === undefined || agent.retiredAt === null) return;
  let done: boolean;
  try {
    const queue = await runnerQueueAccess(
      { context, rid: crypto.randomUUID() },
      "session",
    );
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: session.runner },
      {
        spec: {
          kind: "retire",
          agent: jobAgentOf(context, agent),
          session: session.id,
          by: message.by,
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    console.error(
      done ? "session/retire: refused" : "session/retire: failed",
      error,
    );
  }
  if (done) return;
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      {
        type: "session/retire",
        session: message.session,
        by: message.by,
        attempt: attempt + 1,
      },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
      },
    );
  });
}

/**
 * PUT /session/goal: its live session's goal (and words) set anew, an act recorded as when and by
 * whom. An asleep session is woken to hear it (1); a running one reads it at its next turn.
 */
async function setGoal(
  access: Account.ContextAccess,
  body: Session.GoalBody,
  now: number,
): Promise<Session.View> {
  const by = await requireMayRun(access, "set the goal of", now);
  const { context } = access;
  const agent = refreshAgent(context);
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live === undefined) throw noSession();
  const after = AuditActs.byCaller(access, now, () => {
    // The agent's goal is the record (goal-sql.ts); its session's follows it.
    const held = GoalSql.select(context.sql, agent.accountId);
    const act = { by: by.id, now };
    if (body.goal !== null)
      GoalSql.set(
        context.sql,
        agent.accountId,
        Goal.ofSession(body.goal, body.message),
        act,
      );
    else if (held !== undefined && Goal.isHeld(held.state))
      GoalSql.clear(context.sql, agent.accountId, act);
    GoalToldOps.changed(context, now);
    const set = followGoal(context, { ...body, ...act });
    // That it was set, and its version: never the words, which stay where they can be taken out.
    if (set !== undefined)
      AuditSql.entry(context.sql, {
        what: "goal",
        who: { kind: "account", id: agent.accountId },
        on: { kind: "agent", id: agent.accountId },
        before: {
          session: live.id,
          version: live.goalVersion,
          set: live.goal !== null,
        },
        after: {
          session: set.id,
          version: set.goalVersion,
          set: set.goal !== null,
        },
      });
    return set;
  });
  if (after === undefined) throw noSession();
  await wakeIfAsleep(access, after, by);
  return viewFor(access, after);
}

/** What the live session is told of its agent's goal. */
interface GoalFollowed extends Session.GoalBody {
  readonly by: number;
  readonly now: number;
  /** What its line says, where that isn't the goal alone: a call on it. */
  readonly said?: string | undefined;
}

/**
 * The live session's goal follows its agent's: set anew, shown on its owner's list, and a line queued
 * for the agent. The session after, or undefined when none is live. Call it in the change's
 * transaction.
 */
function followGoal(
  context: Account.Context,
  to: GoalFollowed,
): Session.Val | undefined {
  const { accountId } = context.entity;
  const live = SessionSql.selectLive(context.sql, accountId);
  if (live === undefined) return undefined;
  const set = SessionSql.setGoal(context.sql, live, {
    goal: to.goal,
    message: to.message,
    by: to.by,
    now: to.now,
  });
  if (set === undefined) return undefined;
  // Its owner's listing shows what it's on: told when that changed.
  if (Session.goalKey(set.goal) !== Session.goalKey(live.goal))
    recordNow(context);
  if (to.by !== accountId)
    enqueueLine(context, {
      kind: "goal",
      session: set.id,
      version: set.goalVersion,
      now: to.said ?? Session.goalKey(set.goal),
      was: Session.goalKey(live.goal),
      by: to.by,
      at: to.now,
    });
  return set;
}

/**
 * PUT /session/role: its live session's role set anew, or cleared (null). Set anew, whether the
 * caller may have its guide is asked of its program (2), and the guide is read from the agent's own
 * queue (session/prepare), `pending` until then: its setAt is strictly later than the last, so each
 * recast is said, and an asleep session is woken to hear it (1). Cleared, it's done here.
 */
async function setRole(
  access: Account.ContextAccess,
  body: Session.RoleBody,
  now: number,
): Promise<Session.Started> {
  const by = await requireMayRun(access, "recast", now);
  const { context } = access;
  const agent = refreshAgent(context);
  const accountId = agent.accountId;
  if (SessionSql.selectLive(context.sql, accountId) === undefined)
    throw noSession();
  const role = body.role;
  if (role !== null) {
    // A start still to be prepared is filled in from this role's file: held to what an agent recasting
    // it may start agents on (#236), as well as to what its starter may (its grant, 1). Read for every
    // agent's recast, since a start may begin while the guide is checked.
    const recaster = isAgentId(by.id)
      ? limitOf((await AgentsOps.grantAt(access, by.id)).covers)
      : undefined;
    await checkGuide(access, role);
    // After the await: the session live now is the one recast.
    const live = SessionSql.selectLive(context.sql, accountId);
    if (live === undefined) throw noSession();
    context.storage.transactionSync(() => {
      const p = SessionSql.selectPrepare(context.sql, live);
      SessionSql.upsertPrepare(context.sql, live, {
        session: live.id,
        byId: by.id,
        byLogin: by.login,
        byOwner: ownerOfStarter(access, by.id),
        role: { program: role.program, role: role.role },
        job: p?.job,
        recast: { at: now, was: p?.recast?.was ?? live.guide?.role ?? "" },
        limit: narrower(p?.limit, recaster),
        askedAt: now,
        giveUpAt: Math.max(p?.giveUpAt ?? 0, now + PREPARE_MS),
      });
      enqueuePrepare(context, live.id, 0, now);
    });
    return {
      ...viewFor(access, live),
      pending: pendingOf(context, live),
      again: false,
    };
  }
  const live = SessionSql.selectLive(context.sql, accountId);
  if (live === undefined) throw noSession();
  const after = context.storage.transactionSync(() => {
    // A role still to be read for it isn't, now that it has none.
    const p = SessionSql.selectPrepare(context.sql, live);
    if (p !== undefined)
      if (p.job === undefined) SessionSql.deletePrepare(context.sql, live);
      else
        SessionSql.upsertPrepare(context.sql, live, {
          ...p,
          role: undefined,
          recast: undefined,
        });
    SessionSql.clearGuide(context.sql, live);
    const set = SessionSql.select(context.sql, live);
    if (set !== undefined && by.id !== agent.accountId)
      enqueueLine(context, {
        kind: "role",
        session: set.id,
        role: set.guide?.role ?? null,
        now: set.guide === null ? "" : set.guide.role + "@" + set.guide.commit,
        was: live.guide?.role ?? "",
        by: by.id,
        at: set.guide?.setAt ?? now,
      });
    return set;
  });
  if (after === undefined) throw noSession();
  await wakeIfAsleep(access, after, by);
  return {
    ...viewFor(access, after),
    pending: pendingOf(context, after),
    again: false,
  };
}

/** Queue the agent's line for its Inbox (session/line). Call it in the transaction of the change. */
function enqueueLine(context: Account.Context, line: Session.Line): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/line", line },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * The line as the agent's Inbox takes it: the gateway's goal and role deliveries (events/goal.ts,
 * sessions-routes.ts setRole), reason `goal`, its subject the session, settled on facet `goal` or
 * `role`. The goal's event is per goal version, the role's per its setAt, so a repeat lands once.
 * The goal's subject carries the session's id, which keys its slot: its version counts from 0 in
 * each session, and a slot shared by the agent's sessions would take a later session's version 1
 * for news already heard, and drop it unsaid. The role's setAt only grows, so its slot is the agent's.
 */
function lineDelivery(
  agent: Account.BotDef,
  line: Session.Line,
): InboxClient.Delivery {
  const page = agentPage(agent.login);
  const byAgent = isAgentId(line.by);
  const actor: InboxClient.ActorRef = {
    accountId: line.by,
    kind: byAgent ? "Bot" : "User",
    ownerId: byAgent ? agent.ownerId : null,
  };
  const common = {
    repo: null,
    reason: "goal" as const,
    involved: null,
    actor,
    retiredMentionId: null,
    watch: null,
    look: false,
    admin: false,
    at: line.at,
  };
  if (line.kind === "goal")
    return {
      ...common,
      event: "goal:" + line.session + ":" + String(line.version),
      subject: {
        type: "Session",
        id: line.session,
        title: line.now === "" ? "Goal cleared" : "Goal: " + line.now,
        url: page,
      },
      state: {
        v: line.version,
        now: { goal: line.now },
        was: { goal: line.was },
      },
    };
  return {
    ...common,
    event: "role:" + line.session + ":" + String(line.at),
    subject: {
      type: "Session",
      title: line.role === null ? "Role cleared" : "Role: " + line.role,
      url: page + "#role",
    },
    state: { v: line.at, now: { role: line.now }, was: { role: line.was } },
  };
}

/** POST /session/wake: wake its asleep (or running) session now (1), unless nothing is left of its budget. */
async function wakeSession(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const by = await requireMayRun(access, "wake", now);
  const { context } = access;
  const budget = await BudgetSpendOps.standing(context, access.rid);
  const agent = refreshAgent(context);
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live === undefined || live.state === "starting") throw noSession();
  requireUnspent(agent, budget);
  try {
    await enqueueWake(access, live, by);
  } catch (error) {
    throw refusalOf(error);
  }
}

/**
 * Who may reach the agent's machine: its person owner, or a person in its chain (mayRun without its deputy
 * and site-administrator branches), on a full credential; and where it runs on someone's Claude login, only
 * that person (Remote Control's `setBy`, as its link is shown). 404 to anyone else, as if there were no such agent.
 */
/** Who passed the machine rule, and the agent whose machine it is, as requireMachineOpener found them. */
interface MachineOpener {
  readonly principal: Principal;
  readonly agent: ReturnType<typeof refreshAgent>;
}

async function requireMachineOpener(
  access: Account.ContextAccess,
): Promise<MachineOpener> {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || principal.id === context.entity.accountId)
    throw notFound();
  AccountOps.requireFullCredential(access);
  // No deputy (an agent), and no site administrator, who could otherwise read any person's agent's work
  // and use their saved keys through it (rev-auth). One who needs in can stop the agent, or impersonate,
  // both on the record.
  if (
    !AccountOps.isPersonOwner(access) &&
    !(await AccountOps.isChainMember(access, chainOf(context)))
  )
    throw notFound();
  if (principal.kind !== "user")
    throw new HttpError({
      status: 403,
      type: "machine-person-only",
      message: "Only a person opens an agent's machine, from its page",
    });
  const agent = refreshAgent(context);
  await requireLoginPerson(access, agent, principal.id);
  return { principal, agent };
}

/**
 * The machine rule for person `personId` named by something other than the caller's own seal: a
 * codespace's tunnel token (tunnel-token.ts), which says whom it was minted for. The same rule as
 * requireMachineOpener, asked now, so a person no longer in the chain, or a machine since put on someone
 * else's Claude login, is refused within the token's life: its person owner, or a person in its chain
 * who is still a member of its organization; never an agent or a site administrator. 404 otherwise.
 * The person stands for this check alone, never as a principal anything else is done or signed as.
 */
async function requireMachineOpenerFor(
  access: Account.ContextAccess,
  personId: number,
): Promise<ReturnType<typeof refreshAgent>> {
  const { context } = access;
  const entity = context.entity;
  if (
    entity.type !== "Bot" ||
    personId === entity.accountId ||
    isAgentId(personId)
  )
    throw notFound();
  const owner = personId === entity.ownerId;
  const inChain =
    !owner &&
    chainOf(context).includes(personId) &&
    (await AccountOps.orgStandingOf(access, entity.ownerId, personId)).member;
  if (!owner && !inChain) throw notFound();
  const agent = refreshAgent(context);
  await requireLoginPerson(access, agent, personId);
  return agent;
}

/**
 * On someone's Claude login, whose file a shell there can read (githost#111): only the person who turned
 * Remote Control on, whose login it runs on, opens the machine. 403 for anyone else, with their name.
 */
async function requireLoginPerson(
  access: Account.ContextAccess,
  agent: ReturnType<typeof refreshAgent>,
  personId: number,
): Promise<void> {
  const { context } = access;
  const loginOf = SessionSql.selectRemoteControlBy(
    context.sql,
    agent.accountId,
  );
  if (loginOf === undefined || loginOf === personId) return;
  // Said with their name, as the page says it (1, only on this refusal).
  const login = (
    await accountsByIds(reads(context.env.directory), [loginOf]).catch(
      () => undefined,
    )
  )?.get(loginOf)?.login;
  throw new HttpError({
    status: 403,
    type: "machine-login-person-only",
    message:
      login === undefined
        ? "It runs on someone's Claude login, so only they can open its codespace"
        : "Runs on " +
          login +
          "'s Claude login, so only " +
          login +
          " can open its codespace",
  });
}

/**
 * POST /machine/wake: wake an asleep agent's machine for a visit, not the agent (program#394, "Wake its
 * machine"): its runner's queue gets an `open` job, which boots its container, restores its folder and
 * serves githostd's door, and starts no session, so nothing of its budget is spent. 202; the page then
 * asks the door until it answers. Only a container runner's: a computer of someone's is theirs to reach.
 */
async function wakeMachine(access: Account.ContextAccess): Promise<void> {
  await wakeFor(access, await requireMachineOpener(access));
}

/** wakeMachine for one who has passed the machine rule already. */
async function wakeFor(
  access: Account.ContextAccess,
  { principal, agent }: MachineOpener,
): Promise<void> {
  const { context } = access;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    live.state === "starting" ||
    live.state === "stopping" ||
    Machine.onMachine(live.runner)
  )
    throw new HttpError({
      status: 409,
      type: "no-machine",
      message: "It has no machine to wake: start it first",
    });
  if (live.state === "running") return;
  const queue = await runnerQueueAccess(access, "machine");
  try {
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: live.runner },
      {
        spec: {
          kind: "open",
          agent: jobAgentOf(context, agent),
          session: live.id,
          by: principal.login,
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
  } catch (error) {
    throw refusalOf(error);
  }
  context.storage.transactionSync(() => {
    machineStarting(context, Date.now());
  });
}

/**
 * Its machine as of `at`, told by its runner or by what was just asked of it. A transition writes it and
 * tells its home; the same again, or an older word arriving late, writes nothing. The
 * caller's transaction.
 */
function noteMachine(
  context: Account.Context,
  state: MachineState,
  at: number,
  idleMinutes: number | null,
): void {
  const { sql } = context;
  const { accountId } = context.entity;
  let held = SessionSql.selectMachineTold(sql, accountId);
  if (held === undefined) {
    // Nearly always there: a machine is told of only after a start made it.
    SessionSql.ensureState(sql, accountId);
    held = { machine: SessionSql.selectMachine(sql, accountId), told: null };
  }
  const was = held.machine;
  // The same again, or an older word arriving late, changes nothing.
  if (
    (was.since !== null && was.since > at) ||
    (was.state === state && was.idleMinutes === idleMinutes)
  )
    return;
  const said = machineSaid(sql, accountId, {
    ...was,
    state,
    since: at,
    idleMinutes,
  });
  const told = JSON.stringify(said);
  SessionSql.setMachineState(sql, accountId, state, at, idleMinutes, told);
  if (context.entity.type === "Bot" && told !== held.told)
    recordMachine(context, said, Date.now());
}

/** Its machine was asked up: Starting, unless it's up already. Its runner says when it answers. */
function machineStarting(context: Account.Context, at: number): void {
  const { state, idleMinutes } = SessionSql.selectMachine(
    context.sql,
    context.entity.accountId,
  );
  if (state !== "Available") noteMachine(context, "Starting", at, idleMinutes);
}

/**
 * POST /session/codespace: the agent's machine changed state (repo's machine-ops.ts, on a transition only).
 * No calls.
 */
function runnerMachine(
  access: Account.ContextAccess,
  body: Inbound.RunnerMachineMessage,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  context.storage.transactionSync(() => {
    noteMachine(context, body.state, body.at, body.idleMinutes);
  });
}

/** What a machine call records on the agent's stream: arriving, a shell, a file taken out or put in. */
function machineActOf(
  op: string,
  request: Request,
): "open" | "shell" | "take" | "put" | null {
  const url = new URL(request.url);
  if (op === "shell" || op === "tunnel") return "shell";
  if (op === "file" && request.method === "PUT") return "put";
  if (op === "tar" || (op === "file" && url.searchParams.get("take") === "1"))
    return "take";
  if (op === "ls" && (url.searchParams.get("path") ?? "") === "") return "open";
  return null;
}

/**
 * GET /machine/:op, PUT /machine/file: a person in the agent's machine (program#394, journey 1), carried
 * to its container through its runner's queue (1). Who may: its person owner, or a person in its chain
 * (mayRun without its deputy and site-administrator branches), by their own hand. An agent whose sessions run on someone's Claude login (Remote Control) has that
 * login on its disk, and since githost#111 a shell there can read it, so its machine opens only for that
 * person (rev-auth on #394, rule 2). A shell holds the agent's own token, so its acts are the agent's: each
 * arrival, shell and file in or out goes on the agent's stream, by who did it (rule 4).
 */
async function openMachine(
  access: Account.ContextAccess,
  op: string,
  request: Request,
  now: number,
): Promise<Response> {
  // A tunnel comes only by its own route, on its token (openTunnel).
  if (op === "tunnel") throw notFound();
  const { principal, agent } = await requireMachineOpener(access);
  return await carryMachine(access, principal.id, agent, op, request, now, () =>
    requireMachineOpener(access),
  );
}

/**
 * GET /machine/tunnel: `gh codespace ssh` and `cp` into the agent's codespace (program#394), its WebSocket
 * the Dev Tunnels relay gh dials (`clientRelayUri`), carried to githostd's door `tunnel`, which serves the
 * SSH inside it. web brings it on its own claim for no one: the tunnel's only credential is its `connect`
 * token (tunnel-token.ts, `x-githost-tunnel`), for this agent, and the person it names must pass the
 * machine rule now (requireMachineOpenerFor), and again every few minutes it stays open. That person
 * stands for this machine alone, as the visitor recorded and the one the container checks its secrets'
 * person against; never as a principal anything else is done as. 404 for any token that isn't right.
 */
async function openTunnel(
  access: Account.ContextAccess,
  request: Request,
  now: number,
): Promise<Response> {
  const { context } = access;
  const opened = await TunnelToken.verifyTunnelToken(
    context.env.SERVICE_KEYS,
    request.headers.get("x-githost-tunnel") ?? "",
    { purpose: "connect", agentId: context.entity.accountId },
    now,
  );
  if (opened === undefined) throw notFound();
  const agent = await requireMachineOpenerFor(access, opened.by);
  return await carryMachine(
    access,
    opened.by,
    agent,
    "tunnel",
    request,
    now,
    () => requireMachineOpenerFor(access, opened.by),
    "tunnel-relay-client",
  );
}

/**
 * One call into the agent's machine for person `by`, whom the gate let in: carried through its runner's
 * queue (1), recorded on the agent's stream once the machine has done it, and a shell's or tunnel's
 * WebSocket relayed here, `gate` asked again while it's open. `protocol`: the subprotocol the 101 says.
 */
async function carryMachine(
  access: Account.ContextAccess,
  by: number,
  agent: ReturnType<typeof refreshAgent>,
  op: string,
  request: Request,
  now: number,
  gate: () => Promise<unknown>,
  protocol?: string,
): Promise<Response> {
  const { context } = access;
  // Running, or asleep with its machine woken for a visit (wakeMachine): the container answers which.
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    (live.state !== "running" && live.state !== "asleep") ||
    Machine.onMachine(live.runner)
  )
    throw new HttpError({
      status: 409,
      type: "not-running",
      message: "Its machine isn't running",
    });
  const { token } = await runnerQueueAccess(access, "machine");
  if (token === undefined) throw notFound();
  const res = await RunnerQueueClient.machine(
    { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
    { runnerId: live.runner },
    op,
    request,
    by,
  );
  const record = (what: string, at: number): void => {
    AuditActs.byCaller(access, at, () => {
      AuditSql.entry(context.sql, {
        what: "machine",
        who: { kind: "account", id: by },
        on: { kind: "agent", id: agent.accountId },
        before: null,
        after: { op: what, session: live.id },
      });
    });
  };
  // Recorded once the machine has done it: a call it refused did nothing there.
  const act = machineActOf(op, request);
  if (act !== null && (res.ok || res.status === 101)) record(act, now);
  if (
    (op !== "shell" && op !== "tunnel") ||
    res.status !== 101 ||
    res.webSocket === null
  )
    return res;
  // A shell is relayed here, so its end is seen and recorded where its start was (rule 4): the visit's
  // "to" doesn't rest on anything that ends with an isolate.
  // Whether the visitor may still be in it: the gate again, as it stands now. A refusal (removed from the
  // chain, Remote Control switched on, the agent retired) ends the shell; a gate that couldn't be asked
  // (a failed read) leaves it open until the next check.
  const stillMay = async (): Promise<boolean> => {
    try {
      await gate();
      return true;
    } catch (error) {
      return !(error instanceof HttpError && error.status < 500);
    }
  };
  return relayShell(
    res.webSocket,
    stillMay,
    () => {
      record("closed", Date.now());
    },
    protocol,
  );
}

// ---- Its codespace (program#394, GitHub's Codespaces REST)

/** Its machine as its home is told it: whose Claude login it runs on added (1 read); null while it has none. */
function machineSaid(
  sql: SqlStorage,
  accountId: number,
  machine: Session.Machine,
): Session.MachineListed | null {
  const { size, state, since, idleMinutes, repoId } = machine;
  if (size === null) return null;
  return {
    size,
    loginOf: SessionSql.selectRemoteControlBy(sql, accountId) ?? null,
    repoId,
    state,
    since,
    idleMinutes,
  };
}

/** Its machine as it stands: null while it has none. */
function machineNow(
  sql: SqlStorage,
  accountId: number,
): Session.MachineListed | null {
  return machineSaid(sql, accountId, SessionSql.selectMachine(sql, accountId));
}

/** Record account/machine on the agent's stream, for its home (§6: one log row, one coalesced stream message). */
function recordMachine(
  context: Account.Context,
  machine: Session.MachineListed | null,
  now: number,
): void {
  StreamOps.record(
    context,
    { type: "account/machine", accountId: context.entity.accountId, machine },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * Tell the agent's home its machine where it changed (account/machine): the listing row's copy, which
 * GitHub's codespace lists read (MECHANISMS.md §8). What was told last is kept, so each change is told
 * once whichever write made it; `again` tells it as it stands (the owner's retell). Call it in the
 * transaction of the change.
 */
function tellMachine(
  context: Account.Context,
  now: number,
  again = false,
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const machine = machineNow(context.sql, agent.accountId);
  const told = SessionSql.setMachineTold(
    context.sql,
    agent.accountId,
    JSON.stringify(machine),
  );
  if (told || again) recordMachine(context, machine, now);
}

/**
 * GET /codespace, at the agent: its machine as GitHub's codespace shows it, for one who may open it
 * (requireMachineOpener: anyone else 404, or 403 where it runs on another's Claude login). 404 while it
 * has no machine. Its state is as last told: no container is asked.
 */
async function codespaceOf(
  access: Account.ContextAccess,
  internal = false,
): Promise<Session.Codespace> {
  return await codespaceFor(
    access,
    await requireMachineOpener(access),
    internal,
  );
}

/** codespaceOf for one who has passed the machine rule already: its machine as it stands now. */
async function codespaceFor(
  access: Account.ContextAccess,
  { agent, principal }: MachineOpener,
  internal = false,
): Promise<Session.Codespace> {
  const { context } = access;
  const { sql } = context;
  const machine = machineNow(sql, agent.accountId);
  if (machine === null || agent.retiredAt !== null) throw notFound();
  const row = SessionSql.ensureState(sql, agent.accountId);
  return {
    agentId: agent.accountId,
    ownerId: agent.ownerId,
    displayName: agent.name,
    createdAt: agent.createdAt,
    session: Session.compactOfRow(row),
    machine,
    tunnel: internal
      ? await tunnelTokens(context, agent.accountId, principal.id)
      : null,
  };
}

/**
 * The agent's codespace, for one who may open its machine (requireMachineOpener), asked before anything
 * else a codespace call does: 404 while it has none, so a start, a stop and a read agree on whether a
 * codespace is there, whatever its agent is doing.
 */
async function requireCodespace(
  access: Account.ContextAccess,
): Promise<MachineOpener> {
  const opener = await requireMachineOpener(access);
  const { agent } = opener;
  if (
    agent.retiredAt !== null ||
    machineNow(access.context.sql, agent.accountId) === null
  )
    throw notFound();
  return opener;
}

/**
 * A codespace's tunnel tokens for `by`, who has just passed the machine rule (gh's `?internal=true`):
 * one to open the relay, one for the Dev Tunnels management routes (tunnel-token.ts). Signed, not stored.
 */
async function tunnelTokens(
  context: Account.Context,
  agentId: number,
  by: number,
): Promise<Session.CodespaceTunnel> {
  const now = Date.now();
  const keys = context.env.SERVICE_KEYS;
  const connect = await TunnelToken.mintTunnelToken(
    keys,
    { purpose: "connect", agentId, by },
    now,
  );
  const ports = await TunnelToken.mintTunnelToken(
    keys,
    { purpose: "ports", agentId, by },
    now,
  );
  return { connect: connect.token, ports: ports.token, expiresAt: connect.exp };
}

/**
 * The agent's tunnel, for the Dev Tunnels management routes (api's `/tunnels/{id}`, program#394): `token`
 * must be a `ports` tunnel token for this agent (tunnel-token.ts), and the person it names must pass the
 * machine rule now (requireMachineOpenerFor). 404 otherwise, whatever was wrong. Answers the agent and
 * the person, for the management call to go on.
 */
async function tunnelOf(
  access: Account.ContextAccess,
  token: string,
): Promise<{ readonly agentId: number; readonly by: number }> {
  const { context } = access;
  const opened = await TunnelToken.verifyTunnelToken(
    context.env.SERVICE_KEYS,
    token,
    { purpose: "ports", agentId: context.entity.accountId },
    Date.now(),
  );
  if (opened === undefined) throw notFound();
  const agent = await requireMachineOpenerFor(access, opened.by);
  return { agentId: agent.accountId, by: opened.by };
}

/**
 * POST /codespace/start: GitHub's start of a codespace is waking the agent's machine, not the agent
 * (wakeMachine: an `open` job, 1): then its codespace, Starting. A running agent's is up already. 409
 * `no-machine` with no live session.
 */
async function startCodespace(
  access: Account.ContextAccess,
): Promise<Session.Codespace> {
  const opener = await requireCodespace(access);
  await wakeFor(access, opener);
  return await codespaceFor(access, opener);
}

/**
 * POST /codespace/stop: GitHub's stop. A machine call never ends an agent's work, so while its agent
 * works there (starting, running or stopping) it's 409 `agent-working`; an asleep agent's machine, woken
 * for a visit, is asked to save and go down (its container's `down`, 1). Then its codespace:
 * ShuttingDown until its container is gone, or Shutdown if it already was.
 */
async function stopCodespace(
  access: Account.ContextAccess,
): Promise<Session.Codespace> {
  const opener = await requireCodespace(access);
  const { agent } = opener;
  const { context } = access;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live !== undefined && live.state !== "asleep")
    throw new HttpError({
      status: 409,
      type: "agent-working",
      message: "Its agent is working in it: stop the agent to stop its machine",
    });
  if (live !== undefined) {
    const { token } = await runnerQueueAccess(access, "machine");
    if (token === undefined) throw notFound();
    const res = await RunnerQueueClient.machine(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      { runnerId: live.runner },
      "down",
      new Request("https://account.local/machine/down", { method: "POST" }),
      null,
    );
    if (!res.ok) {
      await res.body?.cancel();
      // The container's own check: its runner had a job open, or a session that had just started.
      if (res.status === 409)
        throw new HttpError({
          status: 409,
          type: "agent-working",
          message:
            "Its agent is working in it: stop the agent to stop its machine",
        });
      throw new HttpError({
        status: 502,
        type: "machine-unanswered",
        message: "Its machine didn't answer the stop: try again",
      });
    }
    const body: unknown = await res.json();
    const stopping = Session.isRecord(body) && body.stopping === true;
    context.storage.transactionSync(() => {
      noteMachine(
        context,
        stopping ? "ShuttingDown" : "Shutdown",
        Date.now(),
        SessionSql.selectMachine(context.sql, agent.accountId).idleMinutes,
      );
    });
  }
  return await codespaceFor(access, opener);
}

/** How often an open shell asks again whether its visitor may still be in it (rev-auth on #394). */
const RECHECK_MS = 5 * 60_000;

/**
 * Relay a shell's WebSocket through this object, calling `ended` once when either end closes. A shell
 * doesn't outlive the right to open it: traffic either way (a visitor idle at a `tail -f` still receives)
 * asks `stillMay` again once RECHECK_MS has passed since it last did, and a refusal closes both ends 4403.
 */
function relayShell(
  door: WebSocket,
  stillMay: () => Promise<boolean>,
  ended: () => void,
  protocol?: string,
): Response {
  door.accept();
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  let open = true;
  const end = (code: number, reason: string): void => {
    if (!open) return;
    open = false;
    try {
      ended();
    } catch (error) {
      console.error("machine shell: recording its close", error);
    }
    const shown = code === 1005 || code === 1006 ? 1000 : code;
    for (const ws of [door, server])
      try {
        ws.close(shown, reason);
      } catch {
        // Already closed.
      }
  };
  let checked = Date.now();
  let asking = false;
  const recheck = (): void => {
    const now = Date.now();
    if (asking || now - checked < RECHECK_MS) return;
    asking = true;
    checked = now;
    void stillMay()
      .then((may) => {
        if (!may) end(4403, "no longer yours to open");
      })
      .finally(() => {
        asking = false;
      });
  };
  server.addEventListener("message", (event) => {
    recheck();
    try {
      door.send(event.data as string | ArrayBuffer);
    } catch {
      end(1011, "the machine went away");
    }
  });
  door.addEventListener("message", (event) => {
    recheck();
    try {
      server.send(event.data as string | ArrayBuffer);
    } catch {
      end(1000, "closed");
    }
  });
  server.addEventListener("close", (e) => end(e.code, e.reason));
  door.addEventListener("close", (e) => end(e.code, e.reason));
  server.addEventListener("error", () => end(1011, "error"));
  door.addEventListener("error", () => end(1011, "the machine went away"));
  return new Response(null, {
    status: 101,
    webSocket: client,
    ...(protocol === undefined
      ? {}
      : { headers: { "Sec-WebSocket-Protocol": protocol } }),
  });
}

/**
 * POST /session/undo: undo a start whose enqueue failed (auth `session`, for this agent). Only a
 * session still starting; the one it renewed goes back to asleep, which its runner's next report
 * corrects if it's running, or to starting if its runner never answered its start (no native id).
 * Done twice, the second changes nothing.
 */
function undoStart(
  access: Account.ContextAccess,
  body: Session.UndoBody,
  now: number,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  const agent = refreshAgent(context);
  const ref = { accountId: agent.accountId, id: body.session };
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || session.state !== "starting") return;
  const renewed =
    session.renews === null
      ? undefined
      : SessionSql.select(context.sql, {
          accountId: agent.accountId,
          id: session.renews,
        });
  undo(
    context,
    ref,
    body.why,
    renewed === undefined
      ? null
      : {
          ref: renewed,
          state: renewed.nativeId === null ? "starting" : "asleep",
          since: now,
        },
    now,
  );
}

/**
 * Whether this caller, who may see the agent's sessions and goal, reads the brief `by` gave it at `at`:
 * a session's `message`, a goal's body. A session hears it first, so it's the transcript's first words:
 * read, as the transcript is, by its person owner and its chain with a full credential, and by whoever
 * wrote it; someone who came to be above it later reads the briefs given from then on. The agent reads
 * it on any credential of its own, since it was said to the agent: githost's plugin hands it over as
 * the session starts. Anyone else who may see the session or the goal (an owner of its organization,
 * a deputy, a site administrator, someone's fine-grained token) gets it without them. Callers have
 * settled that whoever is in its chain is still a member (requireReader, requireMayRun).
 */
function readsBrief(
  access: Account.ContextAccess,
  by: number,
  at: number,
): boolean {
  // It was said to the agent: the agent reads it on any credential of its own.
  if (AccountOps.isSelf(access)) return true;
  const { sql, entity } = access.context;
  const principal = AccountOps.principalOf(access);
  return (
    principal !== undefined &&
    principal.token === null &&
    (AccountOps.isPersonOwner(access) ||
      principal.id === by ||
      (chainOf(access.context).includes(principal.id) &&
        at >=
          ChainSince.sinceOf(
            AgentsSql.selectSince(sql, entity.accountId),
            principal.id,
          )))
  );
}

/**
 * A session as this caller reads it: without its brief for one who may not read that. Whoever last set
 * its goal wrote it: the start, or a goal set since, which replaces it (followGoal).
 */
function viewFor(
  access: Account.ContextAccess,
  session: Session.Val,
): Session.View {
  const view = Session.viewOf(session);
  return readsBrief(access, session.goalSetBy, session.goalSetAt)
    ? view
    : { ...view, message: null };
}

/** GET /session: its newest session; 404 when it has none. */
async function getSession(
  access: Account.ContextAccess,
): Promise<Session.View> {
  await requireReader(access);
  const { context } = access;
  const newest = currentOf(context.sql, context.entity.accountId);
  if (newest === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No session",
    });
  return withLink(access, viewFor(access, newest), newest);
}

/**
 * The view with its Remote Control link, for the one person it opens for: the person whose Claude
 * login it runs on (loginPersonOf). Anyone else reads `remoteControl` alone, so the link of a
 * session of that person's own claude.ai account goes no further than them.
 */
function withLink<V extends Session.View>(
  access: Account.ContextAccess,
  view: V,
  session: Session.Val,
): V {
  if (session.link === null) return view;
  const principal = AccountOps.principalOf(access);
  const theirs =
    principal?.kind === "user" &&
    principal.id === loginPersonOf(access.context);
  return theirs ? { ...view, remoteControlUrl: session.link } : view;
}

/**
 * GET /session/reach: the agent as a comment box sees it, for a front acting on a viewer's seal: what
 * its own rows hold, `manage` from the seal, and whether the viewer reads its sessions anywhere
 * (`sees`, 2 calls at most). To anyone else the front shows it only where the agent works, on a
 * repository they both reach. 404 for a retired or revoked agent, or no viewer.
 */
async function reachOf(access: Account.ContextAccess): Promise<Session.Reach> {
  const { context } = access;
  const agent = context.entity;
  const viewer = AccountOps.principalOf(access);
  if (
    agent.type !== "Bot" ||
    viewer === undefined ||
    agent.revokedAt !== null ||
    agent.retiredAt !== null
  )
    throw notFound();
  const tree = AgentsSql.selectTree(context.sql, agent.accountId);
  const chain = tree?.chain ?? [];
  const grant = AgentsSql.selectGrant(context.sql, agent.accountId)?.grant;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  return {
    ownerId: agent.ownerId,
    creatorId: tree?.creatorId ?? null,
    chain,
    grant:
      grant === undefined || grant === null
        ? null
        : { repos: grant.repos, refs: grant.refs, paths: grant.paths },
    session:
      live === undefined
        ? null
        : {
            state: live.state,
            goal: live.goal,
            machine: Machine.onMachine(live.runner),
          },
    exhausted:
      (await BudgetSpendOps.standing(context, access.rid)).spentAt !== null,
    manage: AccountOps.isPersonOwner(access) || chain.includes(viewer.id),
    sees: await isReader(access),
  };
}

/**
 * The agent's current session: the newest not ended, else its newest. Not simply the newest: a renewal
 * that didn't start ended after its old session was put back to work, and that one is the agent's.
 */
function currentOf(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  return (
    SessionSql.selectOpen(sql, accountId) ??
    SessionSql.list(sql, accountId, null, 1)[0]
  );
}

/** The agent's current session for whoami (currentOf), or null. */
function currentSession(context: Account.Context): Session.View | null {
  if (context.entity.type !== "Bot") return null;
  const newest = currentOf(context.sql, context.entity.accountId);
  return newest === undefined ? null : Session.viewOf(newest);
}

/** GET /session/list?before=&limit=: a page of its sessions, newest first. */
async function listSessions(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Session.List> {
  await requireReader(access);
  const limitText = params.get("limit");
  const limit = limitText === null ? Session.LIST_PAGE : Number(limitText);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > Session.MAX_LIST_PAGE
  )
    throw invalid("limit: 1 to " + String(Session.MAX_LIST_PAGE));
  const beforeText = params.get("before");
  const before = beforeText === null ? null : Number(beforeText);
  if (before !== null && (!Number.isSafeInteger(before) || before < 0))
    throw invalid("before: a start time");
  const { context } = access;
  const rows = SessionSql.list(
    context.sql,
    context.entity.accountId,
    before,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const details = await detailsOf(access, page);
  return {
    sessions: page.flatMap((row, i) => {
      const detail = details[i];
      return detail === undefined ? [] : [withLink(access, detail, row)];
    }),
    chosen: SessionSql.selectModelChoice(context.sql, context.entity.accountId),
    next: rows.length > limit ? (page.at(-1)?.startedAt ?? null) : null,
    prunedBefore:
      SessionSql.selectState(context.sql, context.entity.accountId)
        ?.prunedBefore ?? null,
  };
}

/** Sessions with what each used, by model (1 call for each budget the agent has spent from but its own). */
async function detailsOf(
  access: Account.ContextAccess,
  sessions: readonly Session.Val[],
): Promise<Session.Detail[]> {
  const { context, rid } = access;
  const { accountId } = context.entity;
  const used =
    sessions.length === 0
      ? []
      : await BudgetSpendOps.usedOf(context, rid, {
          by: "session",
          sessions: sessions.map((s) => s.id),
        });
  return sessions.map((session) => {
    const { id, doing } = session;
    return {
      ...viewFor(access, session),
      usage:
        doing === null
          ? null
          : {
              ...activityOf(doing, session),
              models: used
                .filter((u) => u.key === id && u.model !== "")
                .map(UsageOps.modelOf)
                .sort((a, b) => (a.model < b.model ? -1 : 1)),
            },
      renewedBy: SessionSql.selectRenewedBy(context.sql, { accountId, id }),
    };
  });
}

/** GET /session/:id: one of the agent's sessions with its usage, for who may read GET /session. */
async function sessionById(
  access: Account.ContextAccess,
  id: string,
): Promise<Session.Detail> {
  await requireReader(access);
  const { context } = access;
  const session =
    id === "" || id.length > 128
      ? undefined
      : SessionSql.select(context.sql, {
          accountId: context.entity.accountId,
          id,
        });
  if (session === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No such session",
    });
  const [detail] = await detailsOf(access, [session]);
  if (detail === undefined) throw noSession();
  return withLink(access, detail, session);
}

/**
 * GET /session/token?session=: a token for the session, for the runner that holds it (its runner
 * claims name the session's runner and owner). Minted by the credential aspect, an hour; refused
 * once the session ended (a retired agent's stopping one, for an hour after the retire).
 */
async function sessionToken(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<Session.Token> {
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    throw forbidden("Only a runner holds a session's token");
  const claims = caller.opened.claims;
  const agent = context.entity;
  if (agent.type !== "Bot") return { refused: "no-session" };
  const row = SessionSql.select(context.sql, {
    accountId: agent.accountId,
    id: session,
  });
  if (
    row === undefined ||
    row.runner !== claims.runner ||
    row.runnerOwnerId !== claims.owner
  )
    return { refused: "no-session" };
  if (!Session.mayHoldToken(agent, row, now)) return { refused: "ended" };
  return await CredentialOps.mintSessionToken(context, { session, now });
}

/**
 * GET /session/ends: whether the agent should still be running, for a runner of its owner's. The
 * engine asks of a container's agent each minute and ends the container itself, since nothing inside
 * one can be relied on to stop. Its own rows: a revoke reaches each agent below at its own object.
 * Also auth's own, for its owner (`budget`), which asks before every call a container makes to Claude.
 * Spent: the budget it spends from, its own or one above it (1 call, and 1 for each it's passed on to),
 * asked only when nothing else ends it: a stop holds whether or not that can be reached. And who turned its Remote Control
 * on, for the Claude login store's check on every call.
 */
async function endsOf(access: Account.ContextAccess): Promise<Session.Ends> {
  const { context } = access;
  const ended = endedOf(access);
  const agent = context.entity;
  if (agent.type !== "Bot") throw notFound();
  const { accountId, ownerId } = agent;
  return {
    ...ended,
    spentAt:
      ended.revokedAt === null &&
      ended.retiredAt === null &&
      ended.stoppedAt === null
        ? (await BudgetSpendOps.standing(context, access.rid)).spentAt
        : null,
    ...remoteControlOf(context.sql, accountId),
    personId:
      AgentsSql.selectTree(context.sql, accountId)?.chain.at(-1) ?? ownerId,
  };
}

/**
 * Since when somebody has ended the agent: revoked, retired or stopped, each null while it isn't. For a
 * runner of its owner's, or auth acting for its owner (`budget`). 404 for anyone else. Its own rows.
 */
function endedOf(
  access: Account.ContextAccess,
): Pick<Session.Ends, "revokedAt" | "retiredAt" | "stoppedAt"> {
  const { caller, context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot" || caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  const runner = claims.kind === "runner" && claims.owner === agent.ownerId;
  const auth =
    caller.opened.iss === "auth" &&
    claims.kind === "service" &&
    claims.purpose === "budget" &&
    claims.acting.kind === "for" &&
    claims.acting.id === agent.ownerId;
  if (!runner && !auth) throw notFound();
  return {
    revokedAt: agent.revokedAt,
    retiredAt: agent.retiredAt,
    stoppedAt: StopSql.selectMark(context.sql, agent.accountId)?.at ?? null,
  };
}

/**
 * GET /session/start-of: for auth's own call from the agent's owner (`start-secrets`, POST
 * /runner/start-secrets), what a container start's codespace secrets are chosen by. 404 for an agent
 * revoked, retired or stopped, or with no session open, so a start that's over gets nothing.
 */
function startOf(access: Account.ContextAccess): Session.StartOf {
  const { caller, context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot" || caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  if (
    caller.opened.iss !== "auth" ||
    claims.kind !== "service" ||
    claims.purpose !== "start-secrets" ||
    claims.acting.kind !== "for" ||
    claims.acting.id !== agent.ownerId
  )
    throw notFound();
  if (
    agent.revokedAt !== null ||
    agent.retiredAt !== null ||
    StopSql.selectMark(context.sql, agent.accountId) !== undefined
  )
    throw notFound();
  const open = SessionSql.selectOpen(context.sql, agent.accountId);
  if (open === undefined) throw notFound();
  return {
    personId: EndingOps.personOf(context, agent),
    // Who caps its role, nearest first, as its seals carry them: R's secrets only if it may write R as it stands.
    chain: AgentsSql.selectTree(context.sql, agent.accountId)?.chain ?? [],
    repo: open.goal === null ? null : (Session.goalRepo(open.goal) ?? null),
    ...remoteControlOf(context.sql, agent.accountId),
  };
}

/** Whether the agent runs under Remote Control, and who turned it on, as /session/ends says them. */
function remoteControlOf(
  sql: SqlStorage,
  accountId: number,
): Pick<Session.Ends, "remoteControl" | "remoteControlBy"> {
  const by = SessionSql.selectRemoteControlBy(sql, accountId) ?? null;
  return { remoteControl: by !== null, remoteControlBy: by };
}

/**
 * Whoever made the agent hears that it stays asleep, and why (1): what it's waiting for is on its
 * runner, which only they can put right. A courtesy: the session keeps why, so a failure is logged.
 */
async function tellWakeRefused(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  why: string,
  now: number,
): Promise<void> {
  await tellMaker(
    access,
    agent,
    failure(agent, {
      moment: "failed",
      why: "wake-refused",
      until: null,
      detail: why.replace(/^failed: /, ""),
    }),
    "wake-refused",
    now,
  );
}

/**
 * Whoever made the agent hears, once a wait begins, that it sleeps on its owner's Claude limit and
 * carries on by itself when the limit resets (1). A courtesy, as tellWakeRefused is. No moment in
 * the words: a person reads times in their own zone, and the agent's page says when, in theirs.
 */
async function tellWaiting(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  until: number,
  now: number,
): Promise<void> {
  await tellMaker(
    access,
    agent,
    agent.login +
      " is waiting for its owner's Claude usage limit to reset, and carries on by itself then",
    "waiting",
    now,
    // Every agent waiting on the same reset: one line for them all.
    {
      incident: "limit:" + String(until),
      many: "{n} of your agents are waiting for their owner's Claude usage limit to reset, and carry on by themselves then",
    },
  );
}

/** POST /remove's body: `{path}`, a folder in the agent's home (the runner queue checks its shape). */
function parseRemoveBody(body: unknown): { readonly path: string } {
  const path: unknown = Reflect.get(Object(body), "path");
  if (typeof path !== "string" || path === "" || path.length > 1024)
    throw invalid("path: a folder inside the agent's own, relative to it");
  return { path };
}

/**
 * POST /remove: remove a folder from the agent's home, as a job on the runner of its newest session
 * on one (1), its container booted for it if none is up. Whoever may stop it may (StopOps.standingOf: its
 * owner, its chain, an organization's owner, an administrator); never the agent itself, whose
 * permissions are someone's decision. Its answer comes later, as a delivery (runnerRemoved).
 */
async function removeFolder(
  access: Account.ContextAccess,
  path: string,
  now: number,
): Promise<{ readonly job: string }> {
  const by = await StopOps.standingOf(access, "stop", now);
  const { context } = access;
  const agent = refreshAgent(context);
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "This agent is retired: its folder is gone, or going",
    });
  const last = SessionSql.selectNewestOnRunner(context.sql, agent.accountId);
  if (last === undefined)
    throw new HttpError({
      status: 422,
      type: "no-session",
      message:
        "This agent has never run on a runner, so it has no folder there",
    });
  const queue = await runnerQueueAccess(access, "session");
  const queued = await RunnerQueueClient.enqueue(
    queue,
    { runnerId: last.runner },
    {
      spec: {
        kind: "remove",
        agent: jobAgentOf(context, agent),
        session: last.id,
        path,
        by: by.login,
        by_id: by.id,
      },
      agentId: agent.accountId,
      ownerId: agent.ownerId,
    },
  );
  return { job: queued.jobId };
}

/**
 * POST /session/removed: a remove job's answer (repo's answer-actor.ts). Whoever asked hears how it
 * went (1), and the agent (1), whose folder it was.
 */
async function runnerRemoved(
  access: Account.ContextAccess,
  body: Inbound.RunnerRemovedMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const what = body.ok
    ? "Removed " +
      body.path +
      " from " +
      agent.login +
      "'s folder, freeing " +
      gb(body.bytes ?? 0) +
      (body.saved === false
        ? ", but it's not yet out of its saved home" +
          (body.why === null ? "" : " (" + body.why + ")") +
          ": the next save drops it"
        : "")
    : "Couldn't remove " +
      body.path +
      " from " +
      agent.login +
      "'s folder: " +
      (body.why ?? "its runner didn't say why");
  if (body.by !== null && body.by !== agent.accountId)
    await tellAbout(access, agent, body.by, what, "removed", now);
  await tellAbout(access, agent, agent.accountId, what, "removed", now);
}

/** Bytes as people read a disk: GB, one decimal place. */
const gb = (bytes: number): string => (bytes / 1e9).toFixed(1) + " GB";

/**
 * POST /session/disk: the agent's container's disk dropped past a mark (repo's disk-ops.ts). The agent
 * hears it, so it can free space while it still can (1), and so does whoever made it, who can start it
 * again larger (1).
 */
async function runnerDisk(
  access: Account.ContextAccess,
  body: Inbound.RunnerDiskMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const left =
    gb(body.free) +
    " free of " +
    gb(body.total) +
    " (" +
    String(Math.floor((body.free / body.total) * 100)) +
    "%)";
  const full = body.free < body.total * 0.05;
  await tellAbout(
    access,
    agent,
    agent.accountId,
    (full ? "Your disk is nearly full: " : "Your disk is filling: ") +
      left +
      ". Free space now: remove clones, build output and caches you no longer need. Once it's full, " +
      "nothing can run, rm included, and your work since the last save can't be kept. Whoever made you has been told.",
    "disk",
    now,
  );
  await tellMaker(
    access,
    agent,
    agent.login +
      (full ? "'s disk is nearly full: " : "'s disk is filling: ") +
      left +
      ". It has been told to free space. To give it more, stop it and start it again with a larger size.",
    "disk",
    now,
  );
}

/**
 * One cause that many agents' notices share, and how its one line reads for more than one
 * (`{n}`): a person's Inbox folds them into one thread (threads-sql.ts foldNotice), so thirty agents a
 * lost machine stopped are one line, not thirty (program#393 journey 6). An agent hears each its own.
 */
interface Fold {
  readonly incident: string;
  readonly many: string;
}

/** The page a folded line opens: the person's agents, where each one's state is. */
const AGENTS_PAGE = "/agents";

/** One delivery to whoever made the agent, about where it stands (1); a failure is logged. */
async function tellMaker(
  access: RunnerAccess,
  agent: Account.BotDef,
  title: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
): Promise<void> {
  const to = AgentsSql.selectTree(
    access.context.sql,
    agent.accountId,
  )?.creatorId;
  if (to === undefined) return;
  await tellAbout(access, agent, to, title, kind, now, fold);
}

/** What tellAbout says that asks nothing of a person: it reaches them as information. */
const INFORMATION: ReadonlySet<string> = new Set(["resumed", "waiting"]);

/** A line about an agent, and the page its one act is on, when that isn't the agent's page. */
interface Line {
  readonly title: string;
  readonly url: string;
}

/**
 * What went wrong, told to whoever answers for the agent: one line in plain words, opening its one
 * act (program#393). "scout can't use your Claude login" opens the Claude login to sign it in again;
 * "scout ran out of budget", its fund box; a cause of githost's own, or one nobody named, "planner
 * didn't start: githost couldn't run it just now", its start. The runner's own text never reaches
 * the line: it stays on the agent's session.
 */
function failure(
  agent: Account.BotDef,
  moment: Moment,
  /** Who asked for the start, when it wasn't a person: "hook triage in mona/site". */
  asker?: string,
): Line {
  // Which cause it is, and what a person is told of it, are the causes table's (ending.ts).
  const told = Ending.toldOf({ ...moment, by: null });
  const what =
    moment.why === "wake-refused"
      ? "wake"
      : moment.moment === "ended" && moment.why !== "start"
        ? "stopped"
        : "start";
  const page = agentPage(agent.login);
  const url =
    told.act === "login"
      ? CLAUDE_LOGIN_PAGE
      : told.act === "fund"
        ? page + "?tab=sessions&fund=1#fund"
        : told.act === "billing"
          ? "/settings/billing"
          : page + "?tab=sessions&start=1";
  const asked = asker === undefined ? "" : " (" + asker + " asked)";
  if (told.words !== null)
    return { title: agent.login + " " + told.words + asked, url };
  const title =
    what === "stopped"
      ? agent.login + " stopped without being asked"
      : agent.login +
        (what === "start" ? " didn't start" : " didn't wake") +
        asked +
        ": githost couldn't run it just now";
  return { title, url };
}

/** Where a person signs their Claude login in for their agents (settings/runners, #116's door). */
const CLAUDE_LOGIN_PAGE = "/settings/runners#claude";

/** One delivery to `to` about the agent: its maker, or the agent itself (1); a failure is logged. */
async function tellAbout(
  access: RunnerAccess,
  agent: Account.BotDef,
  to: number,
  said: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
): Promise<void> {
  try {
    await deliverAbout(access, agent, to, said, kind, now, fold);
  } catch (error) {
    console.error("session: telling of the agent", kind, error);
  }
}

/**
 * What tellAbout says that someone has to act on: to an agent it's `delegated`, ready for it, so it
 * wakes a supervisor that's asleep. The rest reaches an agent in its next turn.
 */
const ACT_NEEDED: ReadonlySet<string> = new Set([
  "ended",
  "wake-refused",
  "unheard",
]);

/** One delivery to `to` about the agent (1), its event `kind` at `now`; throws when it fails. */
async function deliverAbout(
  access: RunnerAccess,
  agent: Account.BotDef,
  to: number,
  said: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
): Promise<void> {
  const { context } = access;
  const toAgent = isAgentId(to);
  const { title, url } =
    typeof said === "string"
      ? { title: said, url: agentPage(agent.login) }
      : said;
  {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: to },
      {
        event: kind + ":" + String(agent.accountId) + ":" + String(now),
        repo: null,
        subject:
          toAgent || fold === undefined
            ? { type: toAgent ? "Session" : "AccountNotice", title, url }
            : {
                type: "AccountNotice",
                id: fold.incident,
                title,
                url,
                many: { title: fold.many, url: AGENTS_PAGE },
              },
        // A failure is ready for the person who answers for it; being back at work, or waiting on
        // a limit it carries on from by itself, is only for their information (program#393).
        reason: INFORMATION.has(kind)
          ? "state_change"
          : toAgent
            ? ACT_NEEDED.has(kind)
              ? "delegated"
              : "state_change"
            : "account",
        involved: null,
        actor: {
          accountId: agent.accountId,
          kind: "Bot",
          ownerId: agent.ownerId,
        },
        retiredMentionId: null,
        watch: null,
        state: toAgent
          ? {
              v: now,
              now: {
                wake:
                  (kind === "wake-refused" ? "refused" : kind) +
                  "@" +
                  String(now),
              },
              was: { wake: "" },
            }
          : null,
        look: false,
        admin: false,
        at: now,
      },
    );
  }
}

/**
 * A turn ran (its usage came in, priced: Claude answered it) on a session whose newest move was a
 * failure: it's back at work, and its home hears `resumed` (0 calls: delivered from the queue). The
 * runner says a failure as the session sleeps, and a return only at its next plain sleep, which an
 * agent working steadily may not reach for an hour, read meanwhile as failed. Only a turn since the
 * session last woke counts: one before it is the failed turn's own report. Said once: the failure is
 * cleared, so the next plain sleep says nothing more. Its maker isn't told, as a plain sleep would:
 * that's a call, and the home's timeline has it.
 */
function turnRan(
  context: Account.Context,
  ref: Session.Ref,
  at: number,
  now: number,
): void {
  const session = SessionSql.select(context.sql, ref);
  if (
    session === undefined ||
    session.state !== "running" ||
    session.wakeRefused === null ||
    at < session.since
  )
    return;
  SessionSql.setWakeRefused(context.sql, ref, null);
  StreamOps.record(
    context,
    {
      type: "account/session",
      accountId: ref.accountId,
      session: ref.id,
      moment: "resumed",
      why: null,
      until: null,
      detail: null,
      by: null,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/** A session moment as its home keeps it, without its agent and session. */
type Moment = Pick<
  Ingest.AccountSessionEvent,
  "moment" | "why" | "until" | "detail"
>;

/**
 * What a runner's move is to the agent's supervisors (the home's timeline, kind session): its first
 * run, back at work after a wait or a refused wake, a wait on the limit, a failure it can't get past
 * by itself (said once, as its maker is told), or its end, and why in a fixed word. Undefined: a
 * plain sleep or wake, which toggles every turn.
 */
function momentOf(
  before: Session.Val,
  body: Session.MovedBody,
  until: number | null,
): Moment | undefined {
  const plain = { why: null, until: null, detail: null };
  switch (body.state) {
    case "running":
      // Running after a refused wake isn't back at work: a wake its runner refuses runs first too.
      if (before.state === "starting") return { moment: "started", ...plain };
      return before.waitsUntil !== null
        ? { moment: "resumed", ...plain }
        : undefined;
    case "asleep": {
      if (until !== null)
        return { moment: "waiting", why: "limit", until, detail: null };
      // A plain sleep after a refused wake: a turn got through, so it's back at work.
      if (body.why === null)
        return before.wakeRefused !== null
          ? { moment: "resumed", ...plain }
          : undefined;
      if (before.wakeRefused !== null) return undefined;
      return { moment: "failed", until: null, ...Session.refusalOf(body.why) };
    }
    case "ended":
      return endedMoment(before, body.why ?? "");
    default:
      return undefined;
  }
}

/**
 * Who stopped or retired the agent, for its supervisors to read beside the end: the stop that stands
 * on it now, which is what ended the session. Null for any other moment, or when none stands.
 */
function stoppedBy(
  context: Account.Context,
  agentId: number,
  m: Moment,
): number | null {
  if (m.moment !== "ended" || (m.why !== "stopped" && m.why !== "retired"))
    return null;
  return StopSql.selectMark(context.sql, agentId)?.by.id ?? null;
}

/** An end as its supervisors read it: asked for (stopped, retired, revoked, renewed), or not. */
function endedMoment(before: Session.Val, why: string): Moment {
  const ended = (
    w: Ingest.SessionWhy,
    detail: string | null = null,
  ): Moment => ({
    moment: "ended",
    why: w,
    until: null,
    detail,
  });
  // Asked for, whatever the runner added: "stopped, not confirmed: …", "retired; its folder was kept: …".
  if (why.startsWith("stopped"))
    return ended("stopped", why === "stopped" ? null : Session.wordsOf(why));
  if (why === "revoked") return ended("revoked");
  if (why.startsWith("renewed")) return ended("renewed");
  if (why.startsWith("retired"))
    return ended("retired", why === "retired" ? null : Session.wordsOf(why));
  // A start, resume or renew whose job failed: it never got going.
  if (why.startsWith("failed: "))
    return {
      moment: "failed",
      why: "start",
      until: null,
      detail: Session.wordsOf(why.slice("failed: ".length)),
    };
  // Stopped or retired without its runner's word, or ended there unasked.
  return ended(
    before.state === "starting" ? "start" : "runner-lost",
    Session.wordsOf(why),
  );
}

/** The longest a limit holds an agent asleep: a week's limit, and a day to spare. */
const MAX_WAIT_MS = 8 * 24 * 3_600_000;

/** How soon an agent is woken when its limit had already reset by the time githost heard of it. */
const LATE_WAIT_MS = 60_000;

/**
 * When an asleep move's wait on its owner's Claude limit ends; null: it doesn't wait. One already past
 * ends in a minute, on githost's clock, so an agent heard from late is still woken. The same sleep said
 * again is no move, so it neither moves the wake nor adds one.
 */
function waitOf(body: Session.MovedBody, now: number): number | null {
  const until = body.until;
  if (body.state !== "asleep" || body.why !== null) return null;
  if (typeof until !== "number" || !Number.isSafeInteger(until)) return null;
  return until > now ? Math.min(until, now + MAX_WAIT_MS) : now + LATE_WAIT_MS;
}

/**
 * The agent's own queue at the end of a wait (session/waited): its session, still asleep on the
 * limit, is woken by githost for the agent to carry on (1). A wait moved later since is queued again
 * for then; a session that ran or ended since, or a spent budget, ends it here. A refused wake ends
 * the wait (the runner's answer is the session's next move); one that may pass is tried again. A
 * queued wake leaves the wait on the session until it runs.
 */
async function tellWaited(
  context: Account.Context,
  message: { readonly session: string; readonly attempt?: number | undefined },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    live.id !== message.session ||
    live.state !== "asleep" ||
    live.waitsUntil === null
  )
    return;
  const now = Date.now();
  if (live.waitsUntil > now) {
    QueueSql.enqueue(
      context.sql,
      { type: "session/waited", session: live.id },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: live.waitsUntil },
    );
    return;
  }
  // The wait stays on the session until it runs (its running move clears it), so that move is said
  // to be back at work. Past `until`, it no longer holds a wake.
  const attempt = (message.attempt ?? 0) + 1;
  const woken = await wakeFromQueue(context, live, "session/waited");
  if (woken === "refused")
    context.storage.transactionSync(() => {
      SessionSql.setWaitsUntil(context.sql, live, null);
      recompact(context);
    });
  if (woken === "later")
    QueueSql.enqueue(
      context.sql,
      { type: "session/waited", session: live.id, attempt },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
      },
    );
}

/** A spent budget keeps the agent asleep though something waits for it: its home counts it from now. */
function heldBack(context: Account.Context, now: number): void {
  const { accountId } = context.entity;
  context.storage.transactionSync(() => {
    if (SessionSql.ensureState(context.sql, accountId).heldAt !== null) return;
    SessionSql.setHeld(context.sql, accountId, now);
    recompact(context);
  });
}

/**
 * Wake an asleep session from the agent's own queue, as itself, unless its budget is spent (2 calls at
 * most, the wake among them). `later`: it may pass when tried again.
 */
async function wakeFromQueue(
  context: Account.Context,
  live: Session.Val,
  what: string,
): Promise<"woken" | "refused" | "later"> {
  const agent = context.entity;
  try {
    const budget = await BudgetSpendOps.standing(context, crypto.randomUUID());
    if (budget.spentAt !== null) {
      heldBack(context, Date.now());
      return "refused";
    }
    await enqueueWake({ context, rid: crypto.randomUUID() }, live, {
      id: agent.accountId,
      login: agent.login,
    });
    return "woken";
  } catch (error) {
    console.error(what + ": waking", agent.accountId, error);
    return error instanceof HttpError && error.status < 500
      ? "refused"
      : "later";
  }
}

/**
 * Keep a session's rest, and the wake it asked for in place of any it asked for before. The same rest
 * said again is the one it has: since when it began, and no row written. Call it in a transaction.
 */
function keepRest(
  context: Account.Context,
  live: Session.Ref,
  rest: Session.Rest,
): void {
  const { sql } = context;
  const before = GoalSql.selectRest(sql, live);
  const same = (of: Session.Rest): string =>
    JSON.stringify([of.as, of.on, of.personOnly, of.wakeAt]);
  if (before !== null && same(before) === same(rest)) return;
  const wake = (wakeAt: number) =>
    ({ type: "session/rested", session: live.id, wakeAt }) as const;
  const was = before?.wakeAt ?? null;
  if (was !== null && was !== rest.wakeAt) QueueSql.delete(sql, wake(was));
  if (rest.wakeAt !== null)
    QueueSql.enqueue(sql, wake(rest.wakeAt), {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: rest.wakeAt,
    });
  GoalSql.setRest(sql, live, rest);
}

/**
 * The time a session asked to be woken at has come (session/rested): woken if it's asleep, since the
 * harness's own timer died with its process. Running, that timer does it; on its owner's Claude limit,
 * the limit's reset does (session/waited).
 */
async function tellRested(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly wakeAt: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const { sql, entity } = context;
  const live = SessionSql.selectLive(sql, entity.accountId);
  const now = Date.now();
  if (
    entity.type !== "Bot" ||
    live === undefined ||
    live.id !== message.session ||
    live.state !== "asleep" ||
    (live.waitsUntil !== null && live.waitsUntil > now) ||
    StopOps.markOf(context) !== undefined ||
    GoalSql.selectRest(sql, live)?.wakeAt !== message.wakeAt
  )
    return;
  if ((await wakeFromQueue(context, live, "session/rested")) !== "later")
    return;
  const attempt = (message.attempt ?? 0) + 1;
  QueueSql.enqueue(
    sql,
    {
      type: "session/rested",
      session: live.id,
      wakeAt: message.wakeAt,
      attempt,
    },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: now + Session.listedRetryMs(attempt),
    },
  );
}

/**
 * POST /session/moved: a runner moved the session (the githost-session-moved consumer, auth
 * `runner-queue/moved` for this agent). Applied when its seq is past the last applied, by the runner
 * the session is on; anything else changes nothing. A move to asleep tells the agent's Inbox (1),
 * which ends its dead take and judges a wake at once. But not when it's a wake its runner refused
 * (its `why`): nothing was taken, and judging at once would wake it again as soon as it was refused,
 * for as long as the runner refused. Its Inbox already has the next try, at backoff. Instead the
 * session keeps why, and the first refusal since it last ran tells whoever made the agent (1).
 *
 * Asleep with `until` and no why: its turn met its owner's Claude limit, which resets then. It's
 * asleep as any other, so its Inbox is told (1), but nothing wakes it before `until` (wakeCheck):
 * the agent's own queue wakes it then (session/waited), and whoever made it hears it's waiting and
 * until when (1), each time a wait begins.
 */
async function sessionMoved(
  access: Account.ContextAccess,
  said: Session.MovedBody,
  now: number,
): Promise<void> {
  const { context } = access;
  // A failed turn's own text is the transcript's: kept, told and shown as its cause alone.
  const body = {
    ...said,
    why: said.why === null ? null : failedWhy(said.why),
  };
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  if (context.entity.type !== "Bot") return;
  const ref = { accountId: context.entity.accountId, id: body.session };
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || session.runner !== body.runner) return;
  const notRenewed = body.why === Inbound.NOT_RENEWED;
  // A renewal of it still starting here: its end, which the queue sends first, hasn't been applied yet
  // (a retry put it behind), or it was itself renewed and that one's refusal is on its way. Taken now,
  // the revert would be skipped for good and the old session left stopping while it runs; refused,
  // this move comes back after that end.
  if (notRenewed && session.state === "stopping") {
    const live = SessionSql.selectLive(context.sql, ref.accountId);
    if (live?.state === "starting" && live.renews !== null)
      throw new HttpError({
        status: 503,
        type: "renewal-unsettled",
        message: "the renewal's new session hasn't ended here yet",
        retryAfter: 2,
      });
  }
  const until = waitOf(body, now);
  let moment: Moment | undefined;
  // Set inside the write below: a property, since a closure's assignment to a `let` isn't seen here.
  const caught = { up: false, notRenewed: false };
  const moved = context.storage.transactionSync(() => {
    if (!SessionSql.advanceMoveSeq(context.sql, ref, body.seq))
      return undefined;
    // A renewal that didn't start: its runner never said it ended the old session, so that one goes
    // back from the stopping its renew put it in (`Inbound.NOT_RENEWED`). Not if the agent was
    // stopped, revoked or retired since, or another session of its is live: that stopping stands.
    if (
      notRenewed &&
      session.state === "stopping" &&
      SessionSql.selectLive(context.sql, ref.accountId) === undefined
    ) {
      const agent = refreshAgent(context);
      if (
        StopOps.factOf(context) === null &&
        agent.revokedAt === null &&
        agent.retiredAt === null
      ) {
        SessionSql.revert(context.sql, ref, body.state, now);
        caught.notRenewed = true;
        // Asleep on its owner's limit: the wake at its reset may have come and gone meanwhile.
        if (body.state === "asleep" && session.waitsUntil !== null)
          QueueSql.enqueue(
            context.sql,
            { type: "session/waited", session: ref.id },
            {
              priority: Queue.PRIORITY_FOREGROUND,
              scheduled: Math.max(now, session.waitsUntil),
            },
          );
      }
    }
    // A resuming session's runner says whether it resumed, as its first running move's why.
    if (
      body.state === "running" &&
      body.why !== null &&
      !notRenewed &&
      session.resumes !== null
    )
      SessionSql.setResumed(context.sql, ref, body.why);
    const after = SessionSql.move(context.sql, ref, body.state, now, {
      why: body.state === "ended" ? body.why : null,
      nativeId: body.nativeId,
      workdir: body.workdir,
      kept: body.kept,
    });
    if (after?.state === "asleep")
      SessionSql.setWakeRefused(context.sql, ref, body.why);
    if (after !== undefined)
      SessionSql.setWaitsUntil(
        context.sql,
        ref,
        after.state === "asleep" ? until : null,
      );
    // Put back to work: whoever made it, told its renewal didn't start, hears this one goes on. One
    // put back to sleep did no work, so nobody's told it's back at it. The revert already moved it,
    // so the move after it changes nothing: what it was asleep on (a wait, a refusal) stays.
    moment = caught.notRenewed
      ? body.state === "running"
        ? { moment: "resumed", why: null, until: null, detail: null }
        : undefined
      : after === undefined
        ? undefined
        : momentOf(session, body, until);
    // A session its home hasn't been told of (it began before githost kept moments) is said to be at
    // work at its next move, so it isn't read as no session at all.
    if (
      after !== undefined &&
      (moment !== undefined ||
        after.state === "running" ||
        after.state === "asleep") &&
      SessionSql.markMomentTold(context.sql, ref, now) &&
      moment === undefined
    ) {
      moment = { moment: "resumed", why: null, until: null, detail: null };
      // Its maker isn't told: nothing happened to it, its home just hadn't heard.
      caught.up = true;
    }
    if (moment !== undefined)
      StreamOps.record(
        context,
        {
          type: "account/session",
          accountId: ref.accountId,
          session: ref.id,
          ...moment,
          by: stoppedBy(context, ref.accountId, moment),
        },
        now,
      );
    // What it ran on, even on a move that changed nothing else: told each time it changes.
    if (body.ran !== undefined && body.ran !== null)
      SessionSql.setRan(context.sql, ref, body.ran);
    // A new link, even on a move that changed nothing else: a moment for its timeline, without the
    // link, which only the login's person reads (withLink). A respawn's same link changes nothing.
    const linked =
      typeof body.remoteControlUrl === "string" &&
      SessionSql.setRemoteControlUrl(context.sql, ref, body.remoteControlUrl);
    if (linked)
      StreamOps.record(
        context,
        {
          type: "account/session",
          accountId: ref.accountId,
          session: ref.id,
          moment: "remote-control",
          why: null,
          until: null,
          detail: null,
          by: null,
        },
        now,
      );
    // Delivered to its home off this request (1, from the queue): recorded alone, a moment waited for
    // whatever else of the agent's was next delivered, and most never reached its timeline. Any move
    // sends what's still waiting, so one kept before that was fixed goes at the session's next turn.
    StreamOps.schedulePending(context, now);
    if (after?.state === "asleep" && until !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "session/waited", session: ref.id },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: until },
      );
    recompact(context);
    // Ended: its transcript is kept its days from now.
    if (after?.state === "ended") {
      TranscriptOps.scheduleAfterChange(context);
      endGrant(context, now);
    }
    return after;
  });
  // Back at work after a wait or a refused wake, or ended unasked: whoever made it hears (1).
  if (moment?.moment === "resumed" && !caught.up)
    await tellMaker(
      access,
      context.entity,
      context.entity.login +
        (caught.notRenewed
          ? " is back at work in its session: its renewal didn't start, so that one goes on"
          : " is back at work"),
      "resumed",
      now,
    );
  if (
    (moment?.moment === "failed" && moment.why === "start") ||
    (moment?.moment === "ended" &&
      (moment.why === "runner-lost" || moment.why === "start"))
  )
    await tellMaker(
      access,
      context.entity,
      failure(context.entity, moment),
      "ended",
      now,
      // One runner's report that ended several sessions at once: their maker hears one line.
      moment.why === "runner-lost" && body.incident !== undefined
        ? {
            incident: body.incident,
            many: "{n} of your agents stopped at once, without being asked: githost couldn't keep them running",
          }
        : undefined,
    );
  const backAsleep = caught.notRenewed && body.state === "asleep";
  if (moved?.state !== "asleep" && !backAsleep) return;
  if (body.why !== null && !backAsleep) {
    if (session.wakeRefused === null)
      await tellWakeRefused(access, context.entity, body.why, now);
    return;
  }
  // Each time a wait begins: at most once a reset, since it must have run since the last.
  if (until !== null && session.waitsUntil === null && !backAsleep)
    await tellWaiting(access, context.entity, until, now);
  // Asleep: whatever take its plugin held is dead. Its Inbox ends it and judges a wake now.
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "asleep",
      aud: ["repo"],
      acting: { for: ref.accountId },
      rid: access.rid,
    });
    await InboxClient.asleep(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: ref.accountId },
      { sessionId: ref.id, at: now },
    );
  } catch (error) {
    console.error("session/moved: telling the Inbox it sleeps", error);
  }
}

/**
 * POST /session/wake-check (the wake consumer, auth `inbox/wake` for this agent): something addressed
 * to the agent waits; does it wake, and where does its session run? Whoever caused it, an asleep
 * session wakes, unless the budget it spends from is spent or it's asleep on its owner's Claude
 * limit. What's addressed to it is its Inbox's to say, after its mutes and its grant.
 * With no live session, one someone canceled may be gone on with (wakeCanceled).
 * Running: nothing takes its deliveries, so it's marked unheard (unless a take came since), never
 * woken. The budget it spends from says how it stands (1 call, and 1 for each it's passed on to).
 */
async function wakeCheck(
  access: Account.ContextAccess,
  body: Session.WakeCheckBody,
  now: number,
): Promise<Session.WakeCheck> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  const agent = context.entity;
  if (agent.type !== "Bot") return { wake: false, why: "no-session" };
  const up = (): Session.Val | undefined => {
    const live = SessionSql.selectLive(context.sql, agent.accountId);
    return live?.state === "starting" ? undefined : live;
  };
  if (up() === undefined) return await wakeCanceled(access, body, now);
  const budget = await BudgetSpendOps.standing(context, access.rid);
  // After the await: its session as it stands now.
  const live = up();
  if (live === undefined) return { wake: false, why: "no-session" };
  // Asleep on a person's own machine: nothing githost can wake; resumed there, it's running again.
  if (Machine.onMachine(live.runner) && live.state !== "running")
    return { wake: false, why: "no-session" };
  if (budget.spentAt !== null) {
    if (live.state === "asleep") heldBack(context, now);
    return { wake: false, why: "budget" };
  }
  // Asleep on its owner's Claude limit: githost wakes it when that resets (session/waited).
  if (
    live.state === "asleep" &&
    live.waitsUntil !== null &&
    now < live.waitsUntil
  )
    return { wake: false, why: "waiting" };
  if (live.state === "running") {
    // A take since this wake was said: it's listening, whatever came first.
    const state = SessionSql.ensureState(context.sql, agent.accountId);
    if (body.at > state.heardAt)
      context.storage.transactionSync(() => {
        if (!SessionSql.markUnheard(context.sql, live, now)) return;
        recompact(context);
        // Looked at again later: still unheard then, whoever answers for it hears (tellUnheard).
        QueueSql.enqueue(
          context.sql,
          { type: "session/unheard", session: live.id, at: now },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: now + Session.UNHEARD_TOLD_MS,
          },
        );
      });
    return { wake: false, why: "running" };
  }
  // The consumer queues this wake: the session says who it was for ("Woken by …"), the first who
  // caused it, itself only when no one else did (its own message, a handover), or no one.
  const by =
    body.authors.find((a) => a !== agent.accountId) ?? body.authors[0] ?? null;
  const from = body.from?.by === by ? body.from : undefined;
  context.storage.transactionSync(() => {
    SessionSql.markWoken(context.sql, live, by, now, from ?? null);
  });
  return {
    wake: true,
    runner: live.runner,
    session: live.id,
    ownerId: agent.ownerId,
    agent: jobAgentOf(context, agent),
  };
}

/**
 * Its last session was canceled, or stopped by a suspension since lifted, which leaves the agent
 * reachable: something addressed to it after that, by its owner or someone in its chain, starts it
 * again, going on with the same conversation. Checks, what it follows and what anyone else writes
 * to it wait until it runs, or a cancel wouldn't hold.
 *
 * It starts on the standing of whoever started the canceled session, as they stand now, since the
 * conversation ran on their terms: whoever canceled it only wanted it to stop. They may no longer be
 * able to start it, and then nobody's authority does.
 *
 * One start for a cancel, however many messages come: the new session is live at once, and only what
 * came after the newest session began counts. A refusal is an answer, not a failure: what's
 * waiting still waits. Calls: the starter's login (1), an organization's people or an agent's grant
 * (1 each), the budget (wakeCheck's own), the owner's runner pick (1).
 */
async function wakeCanceled(
  access: Account.ContextAccess,
  body: Session.WakeCheckBody,
  now: number,
): Promise<Session.WakeCheck> {
  const none: Session.WakeCheck = { wake: false, why: "no-session" };
  const { context } = access;
  const { asked } = body;
  if (asked === undefined) return none;
  const canceled = goesOnAfter(context, asked);
  if (canceled === undefined) return none;
  if (canceled.waitsUntil !== null && now < canceled.waitsUntil)
    return { wake: false, why: "waiting" };
  const budget = await BudgetSpendOps.standing(context, access.rid);
  if (budget.spentAt !== null) return { wake: false, why: "budget" };
  const starter = canceled.startedBy;
  const login = (
    await accountsByIds(reads(context.env.directory), [starter])
  ).get(starter)?.login;
  if (login === undefined) return none;
  const agent = isAgentId(starter);
  const [by] = await StopOps.standingsOf(access, [
    { id: starter, kind: agent ? "agent" : "user", login },
  ]);
  if (by === null || by === undefined) return none;
  try {
    const limit =
      by.rank === "agent"
        ? limitOf(await AgentsOps.requireStartsAgents(access, by, now))
        : undefined;
    // After the awaits: started, suspended or retired meanwhile, it's left as it is.
    if (goesOnAfter(context, asked)?.id !== canceled.id) return none;
    const started = await startAs(
      access,
      by,
      {
        runner: null,
        goal: null,
        message: null,
        role: null,
        fresh: false,
        resume: true,
      },
      { mark: undefined, budget, limit },
      null,
      now,
      undefined,
      { owner: agent ? context.entity.ownerId : null },
    );
    context.storage.transactionSync(() => {
      SessionSql.markWoken(
        context.sql,
        { accountId: context.entity.accountId, id: started.id },
        asked.by,
        now,
        body.from?.by === asked.by ? body.from : null,
      );
    });
    return { wake: false, why: "started" };
  } catch (error) {
    if (!isFinalRefusal(error)) throw error;
    console.info(
      "session/wake-check: a canceled session isn't gone on with",
      error instanceof HttpError ? error.type : "",
    );
    return none;
  }
}

/** The canceled session that `asked` starts the agent again from; undefined when it doesn't. */
function goesOnAfter(
  context: Account.Context,
  asked: Inbound.WakeAsked,
): Session.Val | undefined {
  const { sql, entity } = context;
  if (entity.type !== "Bot" || entity.retiredAt !== null) return undefined;
  // Suspended: nothing starts it until that's lifted. One still stopping is asked about again.
  if (StopOps.markOf(context) !== undefined) return undefined;
  if (SessionSql.selectOpen(sql, entity.accountId) !== undefined)
    return undefined;
  // Only who it answers to, as its chain is now: anyone else may write to it, and mustn't undo a cancel.
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  if (asked.by !== entity.ownerId && !chain.includes(asked.by))
    return undefined;
  const last = resumable(sql, entity.accountId, { runner: null, resume: true });
  if (last === undefined || last.endedBy === null) return undefined;
  const newest = SessionSql.selectNewest(sql, entity.accountId);
  // One that ran since, as on a person's own machine, is what it would go on from, and can't be.
  if (
    newest === undefined ||
    (newest.id !== last.id && newest.nativeId !== null)
  )
    return undefined;
  const since = Math.max(
    SessionSql.selectStoppedAt(sql, last) ?? Infinity,
    newest.startedAt,
  );
  return asked.at > since ? last : undefined;
}

/**
 * POST /session/covered (the wake consumer, auth `inbox/wake` for this agent): whether a budget with
 * something left covers it, its own or one above it (1 call, and 1 for each it's passed on to).
 */
async function covered(
  access: Account.ContextAccess,
): Promise<Session.Covered> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (context.entity.type !== "Bot") return { covered: false };
  const budget = await BudgetSpendOps.standing(context, access.rid);
  return {
    covered: budget.state.budget !== null && budget.spentAt === null,
  };
}

/**
 * POST /session/heard (the wake consumer, a took): something takes its deliveries again. The take's
 * time is kept, so a wake from before it, delivered after it, marks nothing; its live session is no
 * longer unheard. A session on a person's own machine has no runner to say whether it's there, so
 * this does: gone, it's asleep; taking again, it's running.
 */
function sessionHeard(
  access: Account.ContextAccess,
  body: Session.HeardBody,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (context.entity.type !== "Bot") return;
  const accountId = context.entity.accountId;
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, accountId);
    if (body.gone === true) {
      // Not one begun, or heard from, since.
      if (
        live?.state === "running" &&
        Machine.onMachine(live.runner) &&
        live.since <= body.at &&
        (SessionSql.selectState(context.sql, accountId)?.heardAt ?? 0) < body.at
      ) {
        SessionSql.move(context.sql, live, "asleep", Date.now(), {});
        recompact(context);
      }
      return;
    }
    SessionSql.noteHeard(context.sql, accountId, body.at);
    if (live === undefined) return;
    const back = asleepOnMachine(live) && live.since <= body.at;
    // Its machine back from a nap records nothing, as a runner's plain wake doesn't: the timeline is
    // for what someone did, and "resumed" is a person picking the conversation up (beginOnMachine).
    if (back) SessionSql.move(context.sql, live, "running", Date.now(), {});
    const heard = SessionSql.markHeard(context.sql, live);
    if (heard) SessionSql.logUnheard(live.unheardAt, body.at, "listen");
    if (heard || back) recompact(context);
  });
}

/**
 * The session/unheard message, UNHEARD_TOLD_MS after a running session was marked unheard: if it
 * still is (the same mark, `at`), the nearest above it who is taking deliveries hears so, once. Its
 * creator, else the next up its chain, else the person heading it; an agent above that is unheard,
 * ended, stopped or out of budget is passed over, since a line to it would wait unread. One read of
 * their listing rows (1) and one delivery (1). Agents a machine left together fold into one line for a
 * person (the runner, and when). Never throws: a send that may pass later queues its own successor.
 */
async function tellUnheard(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly at: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const { sql, entity: agent } = context;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(sql, agent.accountId);
  if (
    live?.id !== message.session ||
    live.state !== "running" ||
    live.unheardAt !== message.at ||
    StopOps.markOf(context) !== undefined
  )
    return;
  const access = { context, rid: crypto.randomUUID() };
  try {
    const to = await hearingAbove(access, agent);
    if (to === undefined) return;
    const own = Machine.onMachine(live.runner);
    const minutes = String(Math.round(Session.UNHEARD_TOLD_MS / 60_000));
    await deliverAbout(
      access,
      agent,
      to,
      own
        ? agent.login +
            " is running on its person's own machine but hasn't taken its messages for " +
            minutes +
            " minutes: Claude Code there may be closed, or its githost plugin stopped"
        : agent.login +
            " is running but hasn't taken its messages for " +
            minutes +
            " minutes: its machine may have stopped answering, or the plugin that hands them over",
      "unheard",
      message.at,
      {
        incident:
          "unheard:" +
          live.runner +
          ":" +
          String(Math.floor(message.at / Session.UNHEARD_TOLD_MS)),
        many:
          "{n} of your agents are running but haven't taken their messages for " +
          minutes +
          " minutes",
      },
    );
  } catch (error) {
    const refused = isFinalRefusal(error);
    console.error(
      "session/unheard: " + (refused ? "refused" : "failed"),
      error,
    );
    if (refused) return;
    const attempt = (message.attempt ?? 0) + 1;
    context.storage.transactionSync(() => {
      QueueSql.enqueue(
        sql,
        {
          type: "session/unheard",
          session: message.session,
          at: message.at,
          attempt,
        },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + Session.listedRetryMs(attempt),
        },
      );
    });
  }
}

/** Run states of an agent above that take a line in: asleep, it's woken to it. */
const HEARING: ReadonlySet<string> = new Set(["running", "asleep", "starting"]);

/**
 * Whom to tell of the agent: the first up its chain who takes deliveries (a person always does), as
 * their listing rows say (1, none when it's a person's own). With no chain known, its owner.
 */
async function hearingAbove(
  access: RunnerAccess,
  agent: Account.BotDef,
): Promise<number | undefined> {
  const chain = AgentsSql.selectTree(
    access.context.sql,
    agent.accountId,
  )?.chain;
  // No chain known: its owner answers for it.
  if (chain === undefined || chain.length === 0) return agent.ownerId;
  const firstPerson = chain.findIndex((id) => !isAgentId(id));
  const agents = (firstPerson < 0 ? chain : chain.slice(0, firstPerson)).slice(
    0,
    MAX_CHAIN_READ,
  );
  if (agents.length === 0) return chain[0];
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "listing",
    aud: ["repo"],
    acting: { for: agent.ownerId },
    rid: access.rid,
  });
  const rows = new Map(
    (
      await TenantClient.listingRows(
        { TenantDomain: env.TenantDomain, token },
        { tenantId: agent.ownerId },
        agents,
      )
    ).agents.map((r) => [r.accountId, r]),
  );
  const hearing = agents.find((id) => {
    const row = rows.get(id);
    return (
      row !== undefined &&
      row.retiredAt === null &&
      row.revokedAt === null &&
      !row.readyForYou &&
      HEARING.has(row.run.state)
    );
  });
  return (
    hearing ??
    (firstPerson < 0 ? undefined : chain[firstPerson]) ??
    agent.ownerId
  );
}

/** The most agents above it read: a tree is at most this deep (agents-ops.ts MAX_TREE_DEPTH). */
const MAX_CHAIN_READ = 8;

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinalRefusal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * The session/listed message, at the agent: tell its owner its compact state and the runner its live
 * session is on, as they stand when this runs (1), for the owner's RunnerPlacement alone. It retires
 * with step 5/6, when placement moves onto run transitions: its state for the owner's lists is the
 * home Tenant's (account/run, account/spend, account/grant), so no field goes back on it. Must not be lost: the listed mark stays set until the owner has the generation
 * this told, so a push that fails stays pending. The mark clears only when the PUT landed (or was
 * refused for good, as a 404 for an owner that doesn't list it) and the generation is still the one
 * sent; else this queues its own successor (now after a change meanwhile, with backoff after a
 * failure). Never throws. `attempt` counts the failures before it.
 */
async function tellListed(
  context: Account.Context,
  attempt: number,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { sql } = context;
  const row = SessionSql.selectState(sql, agent.accountId);
  if (row === undefined || row.listedDirty === 0) return;
  const tellLater = (told: boolean): void => {
    QueueSql.enqueue(
      sql,
      { type: "session/listed", attempt: told ? 0 : attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + (told ? 0 : Session.listedRetryMs(attempt)),
      },
    );
  };
  const live = SessionSql.selectLive(sql, agent.accountId);
  const body: Session.ListedBody = {
    agentId: agent.accountId,
    generation: row.listedGeneration,
    compact: Session.compactOfRow(row),
    runner: live?.runner ?? null,
  };
  let told: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["auth"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await SessionClient.putSessionListed(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: agent.ownerId },
      body,
    );
    told = true;
  } catch (error) {
    told = isFinalRefusal(error);
    // A refusal for good is by design (an owner that doesn't list this agent: 404) and lets the
    // message go, so it's no error; one that may pass later is retried, and is.
    if (told && error instanceof HttpError)
      console.info(
        "session/listed: refused, let go",
        agent.accountId,
        error.status,
        error.type,
      );
    else console.error("session/listed: failed", error);
  }
  context.storage.transactionSync(() => {
    if (told && SessionSql.clearListed(sql, agent.accountId, body.generation))
      return;
    tellLater(told);
  });
}

/**
 * The session/line message, at the agent: deliver its line to its own Inbox (1). Must not be lost:
 * a send that may pass later (no answer, a 5xx, 408 or 429) queues its own successor with backoff;
 * one refused for good (any other 4xx) is logged and let go. Never throws. `attempt` counts the
 * failures before it.
 */
async function tellLine(
  context: Account.Context,
  line: Session.Line,
  attempt: number,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  let done: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: agent.accountId },
      lineDelivery(agent, line),
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    console.error(
      done ? "session/line: refused" : "session/line: failed",
      error,
    );
  }
  if (done) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { type: "session/line", line, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
      },
    );
  });
}

// ---- At the owner

/**
 * PUT /session/listed: an agent of this owner's told its compact state and runner (auth `session`,
 * for that agent). Unless a newer generation is here: where its live session runs (RunnerPlacement),
 * or that it runs nowhere.
 */
function putListed(
  access: Account.ContextAccess,
  body: Session.ListedBody,
  now: number,
): void {
  const { context } = access;
  requireActingFor(access, body.agentId);
  if (context.entity.type === "Bot") throw notFound();
  const owned = AgentsSql.selectOwned(context.sql, body.agentId);
  if (owned === undefined || !owned.made) throw notFound();
  const accountId = context.entity.accountId;
  context.storage.transactionSync(() => {
    if (!AgentsSql.putGeneration(context.sql, body.agentId, body.generation))
      return;
    if (body.runner === null)
      RunnerSql.unplace(context.sql, accountId, body.agentId);
    else
      RunnerSql.place(context.sql, {
        accountId,
        agentId: body.agentId,
        runnerId: body.runner,
        since: body.compact.since ?? now,
      });
  });
}

export type { SessionRenewed as Renewed, SessionRoleAsk as RoleAsk };
// ---- A session on a person's own machine (githost's plugin, no runner)

/** Left asleep on a person's own machine, its plugin gone: whatever starts next takes over from it. */
const asleepOnMachine = (session: Session.Val): boolean =>
  session.state === "asleep" && Machine.onMachine(session.runner);

/** Why a session on a machine ended there by itself: its conversation was over. */
const ENDED_THERE = "ended on its machine";

/** Record a machine session's moment for its home's timeline, as sessionMoved does a runner's. */
function recordMachineMoment(
  context: Account.Context,
  ref: Session.Ref,
  moment: Moment,
  now: number,
): void {
  SessionSql.markMomentTold(context.sql, ref, now);
  StreamOps.record(
    context,
    {
      type: "account/session",
      accountId: ref.accountId,
      session: ref.id,
      ...moment,
      by: stoppedBy(context, ref.accountId, moment),
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/** A session left asleep on a machine is there again. Call it in a transaction. */
function wokenOnMachine(
  context: Account.Context,
  ref: Session.Ref,
  now: number,
): void {
  SessionSql.move(context.sql, ref, "running", now, {});
  recordMachineMoment(
    context,
    ref,
    { moment: "resumed", why: null, until: null, detail: null },
    now,
  );
}

/**
 * End a session on a machine here, as its runner would have: nobody else can. Nothing when it has
 * ended already. Call it in a transaction.
 */
function endMachineSession(
  context: Account.Context,
  session: Session.Val,
  why: string,
  now: number,
): void {
  if (
    SessionSql.move(context.sql, session, "ended", now, { why }) === undefined
  )
    return;
  recordMachineMoment(
    context,
    session,
    why === ENDED_THERE
      ? { moment: "ended", why: null, until: null, detail: null }
      : endedMoment(session, why),
    now,
  );
  recompact(context);
  TranscriptOps.scheduleAfterChange(context);
  endGrant(context, now);
}

/**
 * POST /session/machine: the agent itself, from githost's plugin, as a Claude Code session starts on
 * a person's own machine with no runner. Its run (MECHANISMS §7): started by hand by the agent's
 * person, on that machine, idempotent on Claude Code's session id, so a resumed conversation is the
 * same run, woken if it was asleep. Another conversation of the agent's on a machine ends the one
 * before it, renewed. A live session on a runner refuses (409 busy): that one's runner holds it.
 * The answer says whether its transcript may go up now (the person's answer for the machine, asked
 * of them each time, 1 call). A first start writes 23 rows (measured); a repeat writes nothing unless something moved.
 */
async function beginOnMachine(
  access: Account.ContextAccess,
  body: Machine.BeginBody,
  now: number,
): Promise<Machine.Begun> {
  const { context } = access;
  if (context.entity.type !== "Bot" || !AccountOps.isSelf(access))
    throw forbidden("Only the agent itself starts its session on a machine");
  const budget = await BudgetSpendOps.standing(context, access.rid);
  const asked = requireRunnable(context, budget);
  const transcripts = await MachineOps.askOwner(access, asked, body.machine);
  // After the await: what the record holds now decides.
  const agent = requireRunnable(context, budget);
  const { sql } = context;
  const accountId = agent.accountId;
  const runner = Machine.runnerOf(body.machine.id);
  const begun = context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(sql, accountId);
    if (live !== undefined && !Machine.onMachine(live.runner)) throw busy();
    const keep = (session: string): void => {
      MachineSql.upsertSessionMachine(sql, accountId, {
        session,
        machineId: body.machine.id,
        name: body.machine.name,
        transcripts,
      });
      // What waited on the machine follows the answer: its earlier sessions there upload once it's
      // githost, and stop if it's no longer.
      MachineSql.setMachineAnswer(sql, accountId, body.machine.id, transcripts);
    };
    if (live !== undefined && live.nativeId === body.nativeId) {
      if (live.state === "asleep") wokenOnMachine(context, live, now);
      keep(live.id);
      recompact(context);
      return { session: live.id, again: true };
    }
    if (live !== undefined) endMachineSession(context, live, "renewed", now);
    const ref = { accountId, id: newSessionId() };
    SessionSql.insert(
      sql,
      {
        ...ref,
        runner,
        runnerOwnerId: agent.ownerId,
        startedBy: agent.ownerId,
        // Started by its person by hand, on their machine: what it's on is theirs to say, or a
        // supervisor's (set_goal), never an older run's carried over unasked.
        goal: null,
        message: null,
        renews: live?.id ?? null,
        resumes: null,
        cause: null,
        // On its person's own machine, its calls don't pass githost's door.
        metered: false,
      },
      now,
    );
    SessionSql.move(sql, ref, "running", now, { nativeId: body.nativeId });
    // A conversation of an earlier session's, resumed here, sends its transcript from its start.
    const earlier = SessionSql.selectNativeFrom(sql, ref, body.nativeId);
    if (earlier !== undefined) SessionSql.beganBy(sql, ref, earlier);
    recordMachineMoment(
      context,
      ref,
      { moment: "started", why: null, until: null, detail: null },
      now,
    );
    keep(ref.id);
    TranscriptOps.begin(context, ref.id, null);
    const pruned = SessionSql.prune(sql, accountId);
    MachineSql.deleteSessionMachines(sql, accountId, pruned.ids);
    GoalSql.forgetRests(sql, accountId, pruned.ids);
    if (pruned.ids.length > 0) TranscriptOps.scheduleAfterChange(context);
    recompact(context);
    return { session: ref.id, again: false };
  });
  return { ...begun, transcripts };
}

/**
 * POST /session/machine/end: the agent itself, as its session on a machine ends (`ended`: the
 * conversation is over) or its plugin goes away without an end (`away`: asleep, and the same
 * conversation resumed is the same run). A session already ended, or not on a machine, is left.
 */
function endOnMachine(
  access: Account.ContextAccess,
  body: Machine.EndBody,
  now: number,
): void {
  const { context } = access;
  if (context.entity.type !== "Bot" || !AccountOps.isSelf(access))
    throw forbidden("Only the agent itself ends its session on a machine");
  const ref = { accountId: context.entity.accountId, id: body.session };
  context.storage.transactionSync(() => {
    const session = SessionSql.select(context.sql, ref);
    if (session === undefined || !Machine.onMachine(session.runner))
      throw noSession();
    if (body.how === "ended")
      endMachineSession(context, session, ENDED_THERE, now);
    else if (session.state === "running") {
      SessionSql.move(context.sql, ref, "asleep", now, {});
      recompact(context);
    }
  });
}

export {
  chosen,
  beginOnMachine,
  endOnMachine,
  restop,
  openMachine,
  openTunnel,
  wakeMachine,
  codespaceOf,
  requireMachineOpenerFor,
  tunnelOf,
  startCodespace,
  stopCodespace,
  tellPrepare,
  startByMod,
  compactOf,
  currentSession,
  getSession,
  listSessions,
  sessionById,
  parseGoalBody,
  parseHeardBody,
  parseListedBody,
  parseModelBody,
  runsOn,
  setModel,
  parseRoleBody,
  parseStopBody,
  parseStartBody,
  parseUndoBody,
  parseWakeCheckBody,
  putListed,
  relist,
  retell,
  sessionHeard,
  parseRemoveBody,
  removeFolder,
  runnerDisk,
  noteMachine,
  runnerMachine,
  runnerRemoved,
  sessionMoved,
  reachOf,
  endedOf,
  endsOf,
  startOf,
  sessionToken,
  followGoal,
  keepRest,
  tellRested,
  tellUnheard,
  isFinalRefusal,
  refreshAgent,
  requireMayRun,
  readsBrief,
  isReader,
  requireReader,
  setGoal,
  setRole,
  wakeIfAsleep,
  startSession,
  liftStop,
  endSession,
  stopAgent,
  reclaimFolder,
  stopEnded,
  tellRetire,
  tellLine,
  tellStop,
  tellWaited,
  turnRan,
  tellListed,
  undoStart,
  wakeCheck,
  covered,
  wakeSession,
};
