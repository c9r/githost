// The claude aspect's ops (program projects/runner/notebooks/hosted.md, "The Claude key"), at a
// person's or an organization's object: giving, replacing and removing the key its agents run on in
// githost's containers, and answering a container's "may I call Claude, and with what key?".
//
// Who may: as runners (RunnerOps.requireRole). A person's key is theirs; an organization's is its
// owners' to change, and any member may see that there is one. Nobody reads it back: it's sealed to
// the engine as it arrives, and auth holds nothing that opens it.
//
// Interleaving: the awaits are the Tenant's answer, Anthropic's word on the key, and the seal. The account is read afresh after
// them, and the write follows in the same synchronous stretch.
import { HttpError } from "@githost/lib/http-error";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BudgetClient from "../budget/budget-client.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as Claude from "./claude.ts";
import * as ClaudeSql from "./claude-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/**
 * PUT /claude-key's body: an Anthropic API key, or a subscription's token (whose giver putKey
 * checks), trimmed. A refusal never repeats what was sent.
 */
function parseKeyBody(body: unknown): Claude.KeyGiven {
  const key =
    AccountOps.isRecord(body) && typeof body.key === "string"
      ? body.key.trim()
      : "";
  if (key.length > Claude.MAX_CLAUDE_KEY || !Claude.CLAUDE_KEY.test(key))
    throw invalid(
      "key: an Anthropic API key, which starts sk-ant-, from console.anthropic.com",
    );
  return { key, kind: Claude.CLAUDE_OAUTH.test(key) ? "token" : "key" };
}

/**
 * A subscription's token, from anyone but a site administrator: Anthropic asks that a subscriber sign
 * in only through its own flow, so githost keeps no one's but its own administrators'.
 */
const subscriptionToken = (): HttpError =>
  new HttpError({
    status: 422,
    type: "subscription-token",
    message:
      "key: that's a Claude subscription's sign-in, not an API key. githost can't keep a subscription's sign-in: " +
      "Anthropic asks that you sign in to Claude only through its own flow. Give an API key, from console.anthropic.com",
  });

/** What Anthropic said of a key, in its own words, at most this long and never the key. */
const MAX_SAID = 300;

/**
 * Ask Anthropic whether it takes the key (GET /v1/models, which costs nothing), so a key that doesn't
 * work says so as it's given, not when an agent fails. Proves the key, not that its account has
 * credit: only a real call shows that, and it would cost the person. 422 `key-refused` with
 * Anthropic's words; 503 `anthropic-away` when it doesn't answer well, and nothing is kept. A test
 * instance's stand-in is sent only a made-up key (Claude.MADE_UP).
 */
async function checkKey(api: string, key: string): Promise<void> {
  const origin = api.trim().replace(/\/+$/, "");
  if (origin !== Claude.ANTHROPIC && !Claude.MADE_UP.test(key))
    throw invalid(
      "key: this githost calls a stand-in for Claude, so it takes only a made-up key, starting sk-ant-stand-in-",
    );
  const away = (): HttpError =>
    new HttpError({
      status: 503,
      type: "anthropic-away",
      message:
        "Anthropic didn't answer when githost checked the key, so it wasn't kept. Try again shortly",
    });
  let response: Response;
  try {
    response = await fetch(origin + "/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      redirect: "manual",
    });
  } catch {
    throw away();
  }
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  if (response.status !== 401 && response.status !== 403) {
    await response.body?.cancel();
    throw away();
  }
  const answer: unknown = await response.json().catch(() => null);
  const said: unknown = Reflect.get(
    Object(Reflect.get(Object(answer), "error")),
    "message",
  );
  const words =
    typeof said === "string"
      ? said.split(key).join("[the key]").slice(0, MAX_SAID)
      : "it refused it";
  throw new HttpError({
    status: 422,
    type: "key-refused",
    message: "key: Anthropic refused it: " + words,
  });
}

const viewOf = (row: Claude.KeyRow): Claude.KeyView => ({
  kind: row.kind,
  addedBy: row.addedBy,
  addedAt: row.addedAt,
});

/** Whether a key given here would run agents: containers on, and a key to seal to. */
const keepsKeys = (env: Account.Context["env"]): boolean =>
  Claude.containersOn(env.AGENT_CONTAINERS) && canSeal(env.CLAUDE_PUBLIC_KEYS);

/** PUT /claude-key: keep a key, in place of the one before it. The next call to Claude uses it. */
async function putKey(
  access: Account.ContextAccess,
  body: Claude.KeyGiven,
  now: number,
): Promise<Claude.KeyAnswer> {
  const { context } = access;
  const by = await RunnerOps.requireRole(access, "owner");
  const publicKeys = context.env.CLAUDE_PUBLIC_KEYS;
  if (!keepsKeys(context.env))
    throw new HttpError({
      status: 501,
      type: "no-containers",
      message:
        "This githost doesn't run agents in its own containers, so it takes no Claude key",
    });
  // A token isn't checked with Anthropic: what its API takes a token for isn't what a key's check
  // asks, so an agent's first call says whether it works. A test instance still takes only made-up ones.
  const tokens = await AccountOps.isSiteAdmin(access);
  if (body.kind === "token") {
    if (!tokens) throw subscriptionToken();
    if (
      context.env.CLAUDE_API.trim().replace(/\/+$/, "") !== Claude.ANTHROPIC &&
      !Claude.MADE_UP.test(body.key)
    )
      throw invalid(
        "key: this githost calls a stand-in for Claude, so it takes only a made-up token, starting sk-ant-oat01-stand-in-",
      );
  } else await checkKey(context.env.CLAUDE_API, body.key);
  const accountId = context.entity.accountId;
  const box = await sealBox(publicKeys, Claude.boxContext(accountId), body.key);
  RunnerOps.requireLiveOwner(context);
  return {
    containers: true,
    tokens,
    key: viewOf(
      ClaudeSql.upsertKey(context.sql, {
        accountId,
        box,
        kind: body.kind,
        addedBy: by,
        addedAt: now,
      }),
    ),
  };
}

/** GET /claude-key: whether there is one, who gave it and when. */
async function getKey(
  access: Account.ContextAccess,
): Promise<Claude.KeyAnswer> {
  await RunnerOps.requireRole(access, "member");
  const { context } = access;
  const row = ClaudeSql.selectKey(context.sql, context.entity.accountId);
  const containers = keepsKeys(context.env);
  return {
    key: row === undefined ? null : viewOf(row),
    containers,
    tokens: containers && (await AccountOps.isSiteAdmin(access)),
  };
}

/**
 * DELETE /claude-key: forget the key. Its agents' next call to Claude is refused. There being none
 * already is the same end, so it's no error.
 */
async function removeKey(access: Account.ContextAccess): Promise<void> {
  await RunnerOps.requireRole(access, "owner");
  const { context } = access;
  ClaudeSql.deleteKey(context.sql, context.entity.accountId);
}

/**
 * Why the agent's container may not start, from its budget at its own Account (1 call); undefined: it
 * may. A spent budget, its own or the one above it spends from, refuses, unless it's stopping or
 * retiring: the container is started to keep its work, and makes no message call (asked). Throws when it can't be read, so the
 * engine says githost is away and Claude Code tries again.
 */
async function budgetSpent(
  access: Account.ContextAccess,
  ownerId: number,
  agentId: number,
): Promise<string | undefined> {
  const { context, rid } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "budget",
    aud: ["auth"],
    acting: { for: ownerId },
    rid,
  });
  const ends = await SessionClient.getEnds(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  if (
    ends.spentAt === null ||
    ends.stoppedAt !== null ||
    ends.retiredAt !== null
  )
    return undefined;
  return SPENT;
}

const SPENT =
  "This agent's budget is spent, so the call wasn't made: whoever is above it can raise it";

/**
 * May this message call go, as the agent answers it (1): refused when it was stopped or retired, or
 * nothing is left of the budget it spends from, which takes what the call costs.
 */
async function asked(
  access: Account.ContextAccess,
  ownerId: number,
  agentId: number,
): Promise<number | Claude.Spend> {
  const { context, rid } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "budget",
    aud: ["auth"],
    acting: { for: ownerId },
    rid,
  });
  const answer = await BudgetClient.ask(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: agentId },
  );
  if (answer.kind === "spent") return refused("budget", SPENT);
  if (answer.kind === "ended")
    return refused(
      "ended",
      answer.by === "stop"
        ? "This agent was stopped, so the call wasn't made. Its work is being saved, and whoever is above it can start it again"
        : "This agent has retired, so the call wasn't made. Its work is being saved",
    );
  return answer.budgetId;
}

/** POST /claude/spend's body: a message call, or null (a container's start, a token count). */
function parseCall(body: unknown): Claude.Call | null {
  if (body === null) return null;
  const call: unknown = Reflect.get(Object(body), "call");
  if (typeof call !== "string" || call === "" || call.length > MAX_CALL)
    throw invalid("call: the engine's id for it");
  return { call };
}

/** The longest id the engine gives a call. */
const MAX_CALL = 200;

const refused = (why: string, message: string): Claude.Spend => ({
  may: false,
  why,
  message,
});

/**
 * POST /claude/spend: may the agent the engine's claim names call Claude, and with what key. The
 * engine asks before every call (and before it starts the agent's container), so nothing here is
 * remembered by anyone. Its budget is read at the agent (1): a spent one, its own or the one above it
 * spends from, refuses the call, outside the container where the agent can't change the count. So does
 * a stop, whatever the agent's budget, at its next call.
 */
async function spend(
  access: Account.ContextAccess,
  call: Claude.Call | null,
): Promise<Claude.Spend> {
  const { context } = access;
  const agentId = RunnerOps.containerAgentOf(access);
  if (!Claude.containersOn(context.env.AGENT_CONTAINERS))
    return refused(
      "off",
      "This githost doesn't run agents in its own containers",
    );
  const owner = AccountSql.select(context.sql);
  if (
    owner === undefined ||
    owner.revokedAt !== null ||
    owner.retiredAt !== null
  )
    return refused("owner", "The account this agent belongs to is closed");
  const agent = AgentsSql.selectOwned(context.sql, agentId);
  const runner = RunnerSql.selectByAgent(context.sql, owner.accountId, agentId);
  if (
    agent === undefined ||
    !agent.made ||
    agent.revokedAt !== null ||
    runner === undefined ||
    runner.revokedAt !== null
  )
    return refused("agent", "This agent is revoked, or has no container here");
  let budgetId: number | null = null;
  if (call === null) {
    const spent = await budgetSpent(access, owner.accountId, agentId);
    if (spent !== undefined) return refused("budget", spent);
  } else {
    const answer = await asked(access, owner.accountId, agentId);
    if (typeof answer !== "number") return answer;
    budgetId = answer;
  }
  const key = ClaudeSql.selectKey(context.sql, owner.accountId);
  if (
    key === undefined &&
    Claude.runsOnToken(context.env.CLAUDE_TOKEN_ACCOUNT, owner.accountId)
  )
    return {
      may: true,
      ownerId: owner.accountId,
      agentId,
      box: null,
      budgetId,
    };
  // No old key either: api refuses with this unless the owner has a codespace secret, which it reads beside this.
  if (key === undefined)
    return {
      may: true,
      ownerId: owner.accountId,
      agentId,
      box: null,
      budgetId,
      noKey:
        "There's no Claude credential for this agent to run on: " +
        (owner.type === "Organization"
          ? "an owner of " + owner.login
          : owner.login) +
        " can set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY as a Codespaces secret of " +
        owner.login,
    };
  return {
    may: true,
    ownerId: owner.accountId,
    agentId,
    box: key.box,
    budgetId,
  };
}

/** GET /claude: a member's read (whichMembers, 1), and with an agent of the account's, its owner's keys object (1). */
async function here(
  access: Account.ContextAccess,
  agent: string | null,
): Promise<Claude.Here> {
  await RunnerOps.requireRole(access, "member");
  const { context } = access;
  const containers = Claude.containersOn(context.env.AGENT_CONTAINERS);
  if (agent === null) return { containers, credential: null };
  const agentId = Number(agent);
  if (
    !Number.isSafeInteger(agentId) ||
    AgentsSql.selectOwned(context.sql, agentId) === undefined
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
  if (!containers) return { containers, credential: null };
  const { has, notChosen } = await RunnerOps.credentialFor(access, agentId);
  return {
    containers,
    credential: has
      ? { state: "kept" }
      : notChosen === undefined
        ? { state: "none" }
        : { state: "not-chosen", secret: notChosen },
  };
}

export { getKey, here, parseCall, parseKeyBody, putKey, removeKey, spend };
