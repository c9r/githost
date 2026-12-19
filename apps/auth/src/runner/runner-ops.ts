// The runner aspect's ops (program projects/runner/notebooks/server.md, "Landing 1"; ported from the
// gateway's runners-sql.ts and Account's runner methods). At an owner's object, a person's or an
// organization's: its runners and their credentials, a credential to a runner's seal, and the
// runner an agent's session goes to.
//
// Who may: a person's runners are the person's own; an organization's are its owners' to change and
// its members' to read, which its Tenant says (whichMembers, 1). An agent holds none, and a revoked
// account changes none.
//
// A runner's credential is a token like any other (credential.ts, kind `n`): its tail names its
// owner, only its SHA-256 is kept, and it is found by that hash. Its seal is minted by the
// credential aspect (CredentialOps.sealRunner) from the row, never from the request.
//
// An agent's container is a runner too, but nobody's computer: githost makes its row at the agent's
// first start there, it has no credential, and it can't be sized or removed, since it's the agent's. The
// engine Worker speaks for it with a claim of its own, signed for each call and naming the agent
// (`container`), which becomes the runner's seal here as a credential does.
//
// Interleaving: the awaits are the Tenant's answer, a credential's hash and the seal's signing. After
// them the account row and the runner rows are read afresh, and the writes run in the synchronous
// stretch that follows.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as CodespacesClaudeClient from "@githost/repo/codespaces-claude-client";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as Credential from "../credential/credential.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as Claude from "../claude/claude.ts";
import * as ClaudeSql from "../claude/claude-sql.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import { signService } from "../sign.ts";
import * as Runner from "./runner.ts";
import type * as RunnerActor from "./runner-actor.ts";
import * as RunnerSql from "./runner-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message = "Not allowed"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const noSuchRunner = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such runner" });

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

/** A control character (below U+0020, or DEL) anywhere in `text`. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isCapacity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= Runner.MAX_CAPACITY
  );
}

const CAPACITY = "capacity is 1 to " + String(Runner.MAX_CAPACITY);

/** POST /runners' body: a name (trimmed), a kind, and a capacity or null for the default. */
function parseCreateBody(body: unknown): Runner.CreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, kind, capacity } = body;
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (
    trimmed === "" ||
    trimmed.length > Runner.MAX_RUNNER_NAME ||
    hasControl(trimmed)
  )
    throw invalid(
      "name: 1 to " + String(Runner.MAX_RUNNER_NAME) + " characters",
    );
  if (kind !== "local")
    throw invalid("kind: local, a computer running githostd");
  if (capacity !== null && !isCapacity(capacity)) throw invalid(CAPACITY);
  return { name: trimmed, kind, capacity };
}

/** PUT /runners/:id/capacity's body. */
function parseCapacityBody(body: unknown): Runner.Capacity {
  if (!AccountOps.isRecord(body) || !isCapacity(body.capacity))
    throw invalid(CAPACITY);
  return { capacity: body.capacity };
}

/** A runner id, as a body names one: at most this long. */
const MAX_RUNNER_ID = 128;

/** POST /runners/pick's body. */
function parsePickBody(body: unknown): Runner.PickBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { agentId, by, runner } = body;
  if (!AccountOps.isId(agentId)) throw invalid("agentId: an agent's id");
  if (!AccountOps.isId(by)) throw invalid("by: the id of who starts it");
  if (
    runner !== null &&
    (typeof runner !== "string" ||
      runner === "" ||
      runner.length > MAX_RUNNER_ID)
  )
    throw invalid("runner: null or a runner's id");
  return { agentId, by, runner };
}

/** Who a role asks for at an organization: its owners, or any member. */
type RunnerRole = "owner" | "member";

/**
 * The person the caller is, when it may act on this account's runners as `role`: the person itself;
 * at an organization, an owner (`owner`) or any member (`member`), as its Tenant says (1 call). 403
 * otherwise, and at an agent, which holds no runners.
 */
async function requireRunnerRole(
  access: Account.ContextAccess,
  role: RunnerRole,
): Promise<number> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (entity.type === "Bot") throw forbidden("An agent holds no runners");
  if (principal === undefined || principal.kind === "agent") throw forbidden();
  // A runner's credential carries its owner's agents' session tokens: only the person itself
  // registers, sizes or removes one, never a connector acting for them (an MCP client).
  if (role === "owner" && principal.kind !== "user")
    throw forbidden("Runners are changed by a person, not a connector");
  // Nor by a fine-grained token: the runner would hold more than it does (rev-authority A1b).
  if (role === "owner") AccountOps.requireFullCredential(access);
  if (entity.type === "User") {
    if (!AccountOps.isSelf(access)) throw forbidden();
    return principal.id;
  }
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: principal.id },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: entity.accountId },
    { ids: [principal.id] },
  );
  const among = role === "owner" ? which.owners : which.members;
  if (!among.includes(principal.id)) throw forbidden();
  return principal.id;
}

/** The account row as it stands now, after an await: a revoked one changes no runner. */
function requireLiveOwner(context: Account.Context): Account.Val {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  context.entity = entity;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw forbidden("The account is revoked or retired");
  return entity;
}

/** A new runner's id: 16 hex characters (its RunnerQueue is `r<id>`). */
function newRunnerId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/** Record at `personId`'s Account (1) the runner their token is registering for an organization. */
async function recordTokenRunner(
  { context, rid }: Account.ContextAccess,
  personId: number,
  tokenId: string,
  body: Credential.TokenRunnerBody,
): Promise<void> {
  await CredentialClient.addTokenRunner(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "runner",
        aud: ["auth"],
        acting: { for: personId },
        rid,
      }),
    },
    { accountId: personId },
    tokenId,
    body,
  );
}

const tooManyRunners = (most: number): HttpError =>
  new HttpError({
    status: 422,
    type: "too_many_runners",
    message:
      "This account has " +
      String(most) +
      " runners, as many as one account may on this githost: remove one first, or ask a site " +
      "administrator to raise the limit",
  });

/**
 * POST /runners: register a runner; its credential is answered once, and only its hash kept. On a
 * personal token, or a session one opened, it's recorded under that token at the person's Account, so
 * it's found when the token leaks: before the runner exists, so none is ever missing from the list.
 */
async function registerRunner(
  access: Account.ContextAccess,
  body: Runner.CreateBody,
  now: number,
): Promise<Runner.Created> {
  const by = await requireRunnerRole(access, "owner");
  const { context } = access;
  const token = Credential.mint("n", context.entity.accountId);
  const hash = await Credential.hash(token);
  const most = CapsOps.capOf(context, "runners");
  const full = (): boolean =>
    RunnerSql.countLive(context.sql, context.entity.accountId) >= most;
  const id = newRunnerId();
  const tokenId = AgentsOps.tokenUsed(access);
  const here = by === context.entity.accountId;
  if (tokenId !== null && !here) {
    if (full()) throw tooManyRunners(most);
    await recordTokenRunner(access, by, tokenId, {
      ownerId: context.entity.accountId,
      runnerId: id,
      name: body.name,
    });
  }
  const runner = context.storage.transactionSync(() => {
    const entity = requireLiveOwner(context);
    if (full()) throw tooManyRunners(most);
    if (tokenId !== null && here)
      CredentialSql.insertTokenRunner(
        context.sql,
        tokenId,
        { ownerId: entity.accountId, runnerId: id, name: body.name },
        now,
      );
    return RunnerSql.insert(context.sql, {
      accountId: entity.accountId,
      id,
      name: body.name,
      kind: body.kind,
      capacity: body.capacity ?? Runner.DEFAULT_CAPACITY,
      hash,
      agentId: null,
      createdBy: by,
      createdAt: now,
    });
  });
  return { runner: Runner.viewOf(runner), token };
}

/** GET /runners: the account's runners not removed, by name. */
async function listRunners(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.List> {
  await requireRunnerRole(access, "member");
  const { context } = access;
  const accountId = context.entity.accountId;
  return {
    runners: RunnerSql.listLive(context.sql, accountId).map(Runner.viewOf),
    removed: RunnerSql.listRemoved(
      context.sql,
      accountId,
      now - Runner.REMOVED_SHOWN_MS,
    ).map(Runner.viewOf),
  };
}

/** GET /runners/:id: one runner not removed. */
async function getRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.View> {
  await requireRunnerRole(access, "member");
  const { context } = access;
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  return Runner.viewOf(runner);
}

/** A container is its agent's: it isn't sized or removed as a computer is. */
function requireComputer(context: Account.Context, ref: Runner.Ref): void {
  if (RunnerSql.select(context.sql, ref)?.kind === "container")
    throw invalid(
      "This is the container githost runs an agent in: it's kept with its agent",
    );
}

/** PUT /runners/:id/capacity: size a runner. Its RunnerQueue is sized by its own route. */
async function setRunnerCapacity(
  access: Account.ContextAccess,
  id: string,
  body: Runner.Capacity,
): Promise<Runner.View> {
  await requireRunnerRole(access, "owner");
  const entity = requireLiveOwner(access.context);
  requireComputer(access.context, { accountId: entity.accountId, id });
  const runner = RunnerSql.setCapacity(
    access.context.sql,
    { accountId: entity.accountId, id },
    body.capacity,
  );
  if (runner === undefined) throw noSuchRunner();
  return Runner.viewOf(runner);
}

/** DELETE /runners/:id: remove a runner; its credential stops at once. */
async function removeRunner(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<void> {
  await requireRunnerRole(access, "owner");
  const entity = requireLiveOwner(access.context);
  requireComputer(access.context, { accountId: entity.accountId, id });
  const runner = revokeRow(
    access.context,
    { accountId: entity.accountId, id },
    now,
    "owner",
  );
  if (runner === undefined) throw noSuchRunner();
}

/**
 * Revoke a live runner's row, and queue its RunnerQueue's revoke (runner/removed) in the same
 * transaction: every path that removes a runner comes through here, so its queue always hears of it,
 * whatever becomes of the caller that revokes the queue itself after. Undefined, and nothing queued,
 * when there's no such live runner.
 */
function revokeRow(
  context: Account.Context,
  ref: Runner.Ref,
  now: number,
  by: Runner.RevokedBy,
): Runner.Val | undefined {
  return context.storage.transactionSync(() => {
    const runner = RunnerSql.revoke(context.sql, ref, now, by);
    if (runner !== undefined) queueRemoved(context, { runnerId: runner.id });
    return runner;
  });
}

/** Queue a removed runner's queue revoke, now or after `scheduled`. */
function queueRemoved(
  context: Account.Context,
  ref: { readonly runnerId: string },
  attempt?: number,
  scheduled?: number,
): void {
  const message: RunnerActor.RemovedMessage = {
    type: "runner/removed",
    runnerId: ref.runnerId,
    ...(attempt === undefined ? {} : { attempt }),
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled,
  });
}

/**
 * The runner/removed message: revoke the removed runner's RunnerQueue (1), on a service seal from auth
 * (`runner-removed`) acting for this account, its owner. The revoke closes the computer's socket and
 * the queue hands it nothing more; it's idempotent, so a repeat is harmless. Never throws: a queue that
 * isn't there (404) has nothing to close; anything else is tried again by a successor, with backoff
 * up to Runner.REMOVED_RETRY_CAP_MS, until the queue has it.
 */
async function closeQueue(
  context: Account.Context,
  message: RunnerActor.RemovedMessage,
): Promise<void> {
  const ref = { runnerId: message.runnerId };
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "runner-removed",
      aud: ["repo"],
      acting: { for: context.entity.accountId },
      rid: crypto.randomUUID(),
    });
    await RunnerQueueClient.revoke(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      ref,
    );
    return;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      console.error("runner/removed: no queue to close", error);
      return;
    }
    console.error("runner/removed: failed", error);
  }
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() =>
    queueRemoved(
      context,
      ref,
      attempt + 1,
      Date.now() + Runner.removedRetryMs(attempt),
    ),
  );
}

/**
 * POST /runner/verify: a runner's credential to its seal. The credential's tail must name this
 * account, its hash a runner of this account's not removed, and the account be a person or an
 * organization not revoked; anything else is the one 401. The seal names the row's runner and this
 * account as its owner, whoever registered it.
 */
async function verifyRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<Runner.Verified> {
  const hash = await runnerHash(access.context, credential);
  return await sealLive(
    access,
    RunnerSql.selectByHash(access.context.sql, hash),
    now,
  );
}

/**
 * A runner credential's hash, when the credential could be one of this account's: a runner's (kind
 * `n`), of this version, its tail naming this account. The one 401 otherwise.
 */
async function runnerHash(
  context: Account.Context,
  credential: string,
): Promise<string> {
  const parsed = Credential.parse(credential);
  if (
    parsed === undefined ||
    parsed.kind !== "n" ||
    parsed.version !== Credential.VERSION ||
    parsed.accountId !== context.entity.accountId
  )
    throw badCredentials();
  return await Credential.hash(credential);
}

/**
 * POST /runner/leave: a computer removes itself (githostd's `leave`), on its credential and nothing
 * else, as no person's sign-in is asked. The credential is checked as verifyRunner checks it, and the
 * row its hash finds is revoked by that row's id in the same synchronous stretch as the lookup,
 * recording the computer itself as the remover. Only that runner ends; the owner's other runners go
 * on. Every refusal is verify's one 401, a revoked or retired owner's included, as sealLive's. The
 * runner's RunnerQueue is revoked by api after it, as after the owner's removal.
 */
async function leaveRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const hash = await runnerHash(context, credential);
  // No await from here: the lookup and the revoke are one step.
  const runner = requireLiveRunner(
    context,
    RunnerSql.selectByHash(context.sql, hash),
  );
  if (revokeRow(context, runner, now, "self") === undefined)
    throw badCredentials();
}

/** The agent the engine's claim names, whose container is calling. */
function containerAgentOf(access: Account.ContextAccess): number {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "engine" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw badCredentials();
  return caller.opened.claims.acting.id;
}

/**
 * POST /runner/container: the engine's claim for one agent's container to that runner's seal. The
 * engine signs one for each call it passes on, so there's no credential to keep or to leak; what the
 * container may do is the row's, read here each time.
 */
async function verifyContainer(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  return await sealLive(
    access,
    RunnerSql.selectByAgent(
      context.sql,
      context.entity.accountId,
      containerAgentOf(access),
    ),
    now,
  );
}

/**
 * `runner`, if it isn't removed and its owner, this account, is a person or an organization not
 * revoked or retired; the one 401 otherwise. Synchronous: the account row is read afresh here.
 */
function requireLiveRunner(
  context: Account.Context,
  runner: Runner.Val | undefined,
): Runner.Val {
  const entity = AccountSql.select(context.sql);
  if (
    entity === undefined ||
    entity.type === "Bot" ||
    entity.revokedAt !== null ||
    // A retired owner's runners stop with it, as its tokens do (credential-ops liveToken).
    entity.retiredAt !== null
  )
    throw badCredentials();
  context.entity = entity;
  if (
    runner === undefined ||
    runner.accountId !== entity.accountId ||
    runner.revokedAt !== null
  )
    throw badCredentials();
  return runner;
}

/** `found`'s seal, if it isn't removed and its owner is live; the one 401 otherwise. */
async function sealLive(
  access: Account.ContextAccess,
  found: Runner.Val | undefined,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  const runner = requireLiveRunner(context, found);
  const entity = context.entity;
  if (runner.lastUsedAt === null || now - runner.lastUsedAt > Runner.SEEN_MS)
    RunnerSql.touch(context.sql, runner, now);
  const seal = await CredentialOps.sealRunner(context, {
    runner: runner.id,
    owner: entity.accountId,
    rid: access.rid,
    now,
  });
  return { seal, runner: runner.id, ownerId: entity.accountId };
}

/**
 * An agent's container as the one its start goes to: its row, made the first time. Synchronous, so
 * two starts find one row.
 */
function pickContainer(
  context: Account.Context,
  body: Runner.PickBody,
  now: number,
): Runner.Pick {
  const { accountId, type } = context.entity;
  if (type === "Bot") throw forbidden("An agent holds no runners");
  const runner =
    RunnerSql.selectByAgent(context.sql, accountId, body.agentId) ??
    RunnerSql.insert(context.sql, {
      accountId,
      id: newRunnerId(),
      name: Runner.CONTAINER_NAME,
      kind: "container",
      capacity: 1,
      hash: null,
      agentId: body.agentId,
      createdBy: body.by,
      createdAt: now,
    });
  return Runner.pickedOf({ runner, live: 0 }, now, {
    runnerId: runner.id,
    ownerType: type,
    name: runner.name,
  });
}

/**
 * Whether the agent's model calls would have a credential, decided as api decides each one (runner-protocol.ts
 * claude()), so a start never says yes to an agent whose first call is refused: the owner's Codespaces secret that's
 * for this agent; a secret that isn't for it is a no, whatever else there is; then the old key, or the operator's
 * token. One call, to the owner's keys object. It not answering is said as that, never as there being none.
 */
async function credentialFor(
  access: Account.ContextAccess,
  agentId: number,
): Promise<{
  readonly has: boolean;
  readonly notChosen?: string | undefined;
}> {
  const { context, rid } = access;
  const { accountId } = context.entity;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "codespaces-claude",
    aud: ["repo"],
    acting: { for: accountId },
    rid,
  });
  let secret: Awaited<ReturnType<typeof CodespacesClaudeClient.kept>>;
  try {
    secret = await CodespacesClaudeClient.kept(
      { KeysDomain: context.env.KeysDomain, token },
      { accountId },
      { agentId },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) throw error;
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "githost couldn't check for a Claude credential for this agent, so it didn't start. Try again shortly",
    });
  }
  if (secret.kept) return { has: true };
  if (secret.notChosen !== undefined)
    return { has: false, notChosen: secret.notChosen };
  return {
    has:
      ClaudeSql.selectKey(context.sql, accountId) !== undefined ||
      Claude.runsOnToken(context.env.CLAUDE_TOKEN_ACCOUNT, accountId),
  };
}

/**
 * POST /runners/pick: the runner an owned agent's session goes to, at its owner. The caller is auth
 * `session` acting for that agent, and the agent is this owner's, made and not revoked (404
 * otherwise). A named runner is answered as it stands if it's here and not removed, and `by` may start
 * agents on it (Runner.mayStartOn): a computer takes whoever registered it, those on its list, and an
 * agent of this owner's whose own session runs on it. `githost` (CONTAINER_RUNNER) is the agent's
 * own container, or a refusal saying why there's none. None named is the agent's own container when
 * this instance runs them (AGENT_CONTAINERS) and there's a Claude credential for it to run on (credentialFor, 1):
 * a computer runs what's started there by name, never by default, so an owner's computer doesn't
 * quietly take every agent started by one running on it. Else the computer `by`'s session runs on
 * while it has room, so helpers start beside the agent that starts them; else one of the owner's
 * computers `by` may start on (Runner.choose). A revoked owner, or one with neither, answers none.
 */
async function pickRunner(
  access: Account.ContextAccess,
  body: Runner.PickBody,
  now: number,
): Promise<Runner.Pick> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== body.agentId
  )
    throw forbidden("A pick is for the agent the start acts for");
  // Asked only where the answer could be the container; a computer named runs on the Claude signed in there.
  const contained =
    body.runner === Runner.CONTAINER_RUNNER ||
    // A resumed or renewed session names the agent's own container by its id.
    (body.runner !== null &&
      RunnerSql.selectByAgent(
        context.sql,
        context.entity.accountId,
        body.agentId,
      )?.id === body.runner);
  const credential =
    Claude.containersOn(context.env.AGENT_CONTAINERS) &&
    (body.runner === null || contained)
      ? await credentialFor(access, body.agentId)
      : undefined;
  // Everything below is read after the await.
  const agent = AgentsSql.selectOwned(context.sql, body.agentId);
  if (agent === undefined || !agent.made || agent.revokedAt !== null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
  if (context.entity.revokedAt !== null || context.entity.retiredAt !== null)
    return { picked: false, why: "none" };
  const { accountId } = context.entity;
  const container = credential?.has === true;
  if (contained)
    return container
      ? pickContainer(context, body, now)
      : noContainer(context, credential);
  const loads = RunnerSql.selectLoads(context.sql, accountId);
  const beside = RunnerSql.selectPlacement(
    context.sql,
    accountId,
    body.by,
  )?.runnerId;
  if (body.runner === null && container)
    return pickContainer(context, body, now);
  const home = loads.find((load) => load.runner.id === beside);
  if (
    body.runner === null &&
    home !== undefined &&
    home.live < home.runner.capacity
  )
    return Runner.pickedOf(home, now);
  const listed = RunnerSql.selectAllowedRunners(
    context.sql,
    accountId,
    body.by,
  );
  const may = (load: Runner.Load): boolean =>
    Runner.mayStartOn(load.runner, body.by, (id) => listed.has(id), beside);
  if (body.runner === null) {
    const allowed = loads.filter(may);
    const first = loads[0];
    // No computer either: the secret they have, not "set one".
    if (first === undefined && credential?.notChosen !== undefined)
      return noContainer(context, credential);
    return allowed.length === 0 && first !== undefined
      ? notAllowed(context, first.runner)
      : Runner.choose(allowed, now);
  }
  const [named, ...more] = namedIn(loads, body.runner);
  if (named === undefined)
    return {
      picked: false,
      why: "unknown",
      runners: loads
        .filter(may)
        .map((l) => ({ id: l.runner.id, name: l.runner.name })),
    };
  if (more.length > 0)
    return {
      picked: false,
      why: "ambiguous",
      name: body.runner.trim(),
      ids: [named, ...more].map((l) => l.runner.id).toSorted(),
    };
  return may(named)
    ? Runner.pickedOf(named, now)
    : notAllowed(context, named.runner);
}

/**
 * The runners a start's name matches: the one with that id, else those with that name (trimmed, any
 * case). Two or more are refused, saying which ids to choose from.
 */
function namedIn(
  loads: readonly Runner.Load[],
  runner: string,
): readonly Runner.Load[] {
  const byId = loads.find((load) => load.runner.id === runner);
  if (byId !== undefined) return [byId];
  const name = runner.trim().toLowerCase();
  return loads.filter(
    (load) => load.runner.name.trim().toLowerCase() === name,
  );
}

/** A start refused in githost's container, saying why; `credential` is undefined where this instance runs none. */
function noContainer(
  context: Account.Context,
  credential: { readonly notChosen?: string | undefined } | undefined,
): Runner.Pick {
  const because =
    credential === undefined
      ? { because: "off" as const }
      : credential.notChosen === undefined
        ? { because: "no-key" as const }
        : { because: "not-chosen" as const, secret: credential.notChosen };
  return {
    picked: false,
    why: "no-container",
    ...because,
    owner: context.entity.login,
    ownerType: context.entity.type === "Organization" ? "Organization" : "User",
  };
}

/** A start refused on a computer, saying whose it is and who can allow it. */
function notAllowed(context: Account.Context, runner: Runner.Val): Runner.Pick {
  const { login, type } = context.entity;
  return {
    picked: false,
    why: "not-allowed",
    name: runner.name,
    // An organization's is whoever registered it, whose login this object doesn't hold.
    owner: type === "Organization" ? null : login,
  };
}

/** A computer of this account's, not removed; 404 otherwise, and 422 for a container. */
function requireLiveComputer(context: Account.Context, id: string): Runner.Val {
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  requireComputer(context, runner);
  return runner;
}

/** GET /runners/:id/allowed: who may start agents on a computer. Its readers are the runners'. */
async function listAllowed(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.AllowedList> {
  await requireRunnerRole(access, "member");
  const runner = requireLiveComputer(access.context, id);
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(access.context.sql, runner),
  };
}

/**
 * PUT and DELETE /runners/:id/allowed/:accountId: add someone to a computer's list, or take them off.
 * Adding is only for whoever registered it, whatever their role now, since it's their machine. Taking off is theirs too, or an
 * owner's of the organization whose computer it is, since it only narrows. What someone already
 * started there goes on: a stop ends it.
 */
async function changeAllowed(
  access: Account.ContextAccess,
  id: string,
  allowedId: number,
  change: "added" | "removed",
  now: number,
): Promise<Runner.AllowedList> {
  // Whoever registered it changes it, whatever their role at an organization now: it's their machine.
  // As a person, on a full credential, as for changing a runner. An organization's owner may take
  // someone off too, since that only narrows (a second Tenant call, only then).
  const by = await requireRunnerRole(access, "member");
  if (AccountOps.principalOf(access)?.kind !== "user")
    throw forbidden("Runners are changed by a person, not a connector");
  AccountOps.requireFullCredential(access);
  const { context } = access;
  const registeredBy = requireLiveComputer(context, id).createdBy;
  if (change === "removed" && by !== registeredBy)
    await requireRunnerRole(access, "owner");
  requireLiveOwner(context);
  const runner = requireLiveComputer(context, id);
  if (change === "added" && by !== runner.createdBy)
    throw forbidden(
      "Only whoever registered a computer lets others start agents on it",
    );
  if (allowedId === runner.createdBy)
    throw invalid(
      "Whoever registered a computer may always start agents on it",
    );
  context.storage.transactionSync(() => {
    if (
      change === "added" &&
      !RunnerSql.isAllowed(context.sql, runner, allowedId) &&
      RunnerSql.countAllowed(context.sql, runner) >= Runner.MAX_ALLOWED
    )
      throw invalid(
        "A computer lets at most " +
          String(Runner.MAX_ALLOWED) +
          " others start agents on it",
      );
    RunnerSql.changeAllowed(context.sql, runner, {
      allowedId,
      change,
      changedBy: by,
      through: AgentsOps.tokenUsed(access) ?? "session",
      at: now,
    });
  });
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(context.sql, runner),
  };
}

export {
  changeAllowed,
  closeQueue,
  listAllowed,
  containerAgentOf,
  credentialFor,
  getRunner,
  leaveRunner,
  listRunners,
  parseCapacityBody,
  parseCreateBody,
  parsePickBody,
  pickRunner,
  registerRunner,
  removeRunner,
  requireLiveOwner,
  requireRunnerRole as requireRole,
  setRunnerCapacity,
  verifyContainer,
  verifyRunner,
};
