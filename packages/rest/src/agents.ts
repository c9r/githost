// The caller's own agents at main's /user/agents (docs/api/agents.md; the gateway's api/agents.ts):
// a person's list of the agents they own, with what each reaches and when it last acted; an agent's
// list of the agents it made; and a person revoking and restoring one of theirs. The agents are its
// owner's Account's (auth's agents aspect), which decides who may; what each reaches and did is the
// owner's Tenant's (its feed), read only for the owner's own list.

import { getAccount } from "@githost/auth/account-client";
import {
  listAgents,
  resolveAgent,
  restoreAgent,
  revokeAccount,
} from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { accountsByIds, isAgentId } from "@githost/directory/read";
import { simpleUser } from "@githost/github-shapes/users";
import { iso, textOrNull } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type { Caps } from "@githost/lib/ratelimit";
import { setRateCaps } from "@githost/auth/ratelimit-client";
import * as Tenant from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { notFound, orgNamed, signedIn, splitAgentLogin } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listOwnAgents: 3,
  listOrgAgents: 3,
  revokeOwnAgent: 3,
  restoreOwnAgent: 3,
  capOwnAgent: 3,
} as const;

/** An agent's owner as its shape names it. */
interface Owner {
  readonly login: string;
  readonly type: "User" | "Organization";
}

/** An agent as main's lists answered it: GitHub's simple user, type Bot, and ours beside it. */
export function agentShape(
  origin: string,
  owner: Owner,
  a: Agents.Listed,
  stats: Tenant.Feed.AgentStats | undefined,
) {
  return {
    ...simpleUser(origin, {
      id: a.key.accountId,
      login: a.key.login,
      type: "Bot",
    }),
    name: textOrNull(a.displayName),
    agent_owner: { login: owner.login, type: owner.type },
    created_at: iso(a.createdAt),
    revoked: a.key.revoked,
    // An organization's agent whose creator left it (as its user says, agentTree).
    stopped: a.creatorLeft
      ? { reason: "creator_left", org: owner.login }
      : null,
    // githost's: what it reaches and when it last pushed or acted, in the owner's own list.
    ...(stats === undefined
      ? {}
      : {
          repos_count: stats.repos,
          pushed_at: iso(stats.lastPushAt),
          last_active_at: iso(stats.lastAt),
          // Where its newest session stands: at work, waiting until a time, failed with the runner's
          // or Claude Code's words, or ended and why. Null when none is known.
          session_now:
            stats.now === null
              ? null
              : {
                  session: stats.now.session,
                  moment: stats.now.moment,
                  why: stats.now.why,
                  until: stats.now.until === null ? null : iso(stats.now.until),
                  detail: stats.now.detail,
                  at: iso(stats.now.at),
                },
        }),
  };
}

/** The account `id` as an agent's owner, from the directory. 1 call. */
async function ownerNamed(deps: Deps, id: number): Promise<Owner> {
  const o = (await accountsByIds(deps.directory, [id])).get(id);
  if (o === undefined) throw notFound();
  return { login: o.login, type: o.type };
}

/** What each agent reaches and did, from the owner's Tenant; none where it refuses. 1 call. */
async function statsOf(
  deps: Deps,
  ownerId: number,
  ids: readonly number[],
): Promise<ReadonlyMap<number, Tenant.Feed.AgentStats>> {
  if (ids.length === 0) return new Map();
  try {
    const answer = await Tenant.feedAgents(
      deps.tenant,
      { tenantId: ownerId },
      ids,
    );
    return new Map(answer.agents.map((s) => [s.agentId, s]));
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return new Map();
    throw e;
  }
}

/**
 * `GET /user/agents`: a person's agents, by name, with what each reaches and when it last acted;
 * an agent's, the agents it made (main's listMade), at its owner's Account. Link-paged by name.
 * Calls: a person's directory name, the Account's list and the Tenant's stats (3); an agent's own
 * Account (its owner), the owner's name and the owner's Account's list by creator (3).
 */
export async function listOwnAgents(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof agentShape>>> {
  const viewer = signedIn(deps);
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name") ?? null;
  if (isAgentId(viewer.accountId)) {
    const view = await getAccount(deps.auth, { accountId: viewer.accountId });
    if (view.ownerId === null) throw notFound();
    const owner = await ownerNamed(deps, view.ownerId);
    const page = await listAgents(
      deps.auth,
      { accountId: view.ownerId },
      { after, limit, skip, creator: viewer.accountId },
    );
    return {
      items: page.agents.map((a) =>
        agentShape(deps.origin, owner, a, undefined),
      ),
      next: page.next === null ? null : cursorOf("name", page.next),
    };
  }
  const owner = await ownerNamed(deps, viewer.accountId);
  const page = await listAgents(
    deps.auth,
    { accountId: viewer.accountId },
    { after, limit, skip, creator: null },
  );
  const stats = await statsOf(
    deps,
    viewer.accountId,
    page.agents.map((a) => a.key.accountId),
  );
  return {
    items: page.agents.map((a) =>
      agentShape(deps.origin, owner, a, stats.get(a.key.accountId)),
    ),
    next: page.next === null ? null : cursorOf("name", page.next),
  };
}

/** The built-in org, whose agents come from POST /acceptance/agents and which lists none. */
const ACCEPTANCE_ORG = "acceptance";

/**
 * `GET /orgs/:org/agents`: the org's agents, by name, with what each reaches and when it last
 * acted, for its members (the org's Account decides: anyone else 404, anonymous 401). Link-paged
 * by name. Calls: the org from the directory, its Account's list, its Tenant's stats (3).
 */
export async function listOrgAgents(
  deps: Deps,
  orgLogin: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof agentShape>>> {
  signedIn(deps);
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name") ?? null;
  if (orgLogin.toLowerCase() === ACCEPTANCE_ORG) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  let page: Agents.Page;
  try {
    page = await listAgents(
      deps.auth,
      { accountId: org.id },
      { after, limit, skip, creator: null },
    );
  } catch (e) {
    // Outside the org reads as no such org, as GitHub hides an org's private lists.
    if (e instanceof HttpError && e.status === 403) throw notFound();
    throw e;
  }
  const stats = await statsOf(
    deps,
    org.id,
    page.agents.map((a) => a.key.accountId),
  );
  const owner: Owner = { login: org.login, type: "Organization" };
  return {
    items: page.agents.map((a) =>
      agentShape(deps.origin, owner, a, stats.get(a.key.accountId)),
    ),
    next: page.next === null ? null : cursorOf("name", page.next),
  };
}

/**
 * One of the caller's own agents, by its name or `owner/name` (the owner the caller): its key at
 * their Account. A person only: 403 for an agent. 404 for another's. Calls: the caller's name in
 * the directory, auth's resolveAgent (2).
 */
async function ownAgent(
  deps: Deps,
  login: string,
): Promise<{ readonly owner: Owner; readonly key: Agents.Key }> {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "only people own agents here: an agent's are at its owner's",
    });
  const owner = await ownerNamed(deps, viewer.accountId);
  const parts = login.includes("/") ? splitAgentLogin(login) : undefined;
  if (
    parts !== undefined &&
    parts.owner.toLowerCase() !== owner.login.toLowerCase()
  )
    throw notFound();
  const name = parts?.name ?? login;
  if (name === "" || name.includes("/")) throw notFound();
  const key = await resolveAgent(
    deps.auth,
    { accountId: viewer.accountId },
    name,
  );
  return { owner, key };
}

/**
 * `DELETE /user/agents/:login`: revoke one of the caller's agents, and the agents it made, at its
 * Account, which decides. Calls: ownAgent (2), auth's POST /revoke (1).
 */
export async function revokeOwnAgent(deps: Deps, login: string): Promise<void> {
  const { key } = await ownAgent(deps, login);
  await revokeAccount(deps.auth, { accountId: key.accountId });
}

/**
 * `POST /user/agents/:login/restore`: restore one of the caller's revoked agents, answering it with
 * the new token auth issued it, shown once. Calls: ownAgent (2), auth's POST /restore (1).
 */
export async function restoreOwnAgent(deps: Deps, login: string) {
  const { owner, key } = await ownAgent(deps, login);
  const restored = await restoreAgent(deps.auth, { accountId: key.accountId });
  return {
    ...simpleUser(deps.origin, {
      id: key.accountId,
      login: key.login,
      type: "Bot",
    }),
    agent_owner: { login: owner.login, type: owner.type },
    revoked: false,
    token: restored.token.token,
  };
}

const invalidCaps = (message: string) =>
  new HttpError({ status: 422, type: "validation", message });

/**
 * The caps an owner sets on an agent, from a body's `rate_limit`: core and graphql only, each a
 * positive whole number or null (absent) for the default; null clears them. Any other field is
 * refused by name, so a cap misspelled, or one only an administrator sets, is never silently the
 * default. The org's form takes the same.
 */
export function ownerCapsOf(rateLimit: unknown): Caps | null {
  if (rateLimit === undefined)
    throw invalidCaps("rate_limit is required: {core, graphql} or null");
  if (rateLimit === null) return null;
  if (typeof rateLimit !== "object" || Array.isArray(rateLimit))
    throw invalidCaps("rate_limit must be {core, graphql} or null");
  const given = new Map<string, unknown>(Object.entries(rateLimit));
  for (const name of given.keys())
    if (name !== "core" && name !== "graphql")
      throw invalidCaps(
        "rate_limit has no field " + name + "; use core and graphql",
      );
  const cap = (name: string): number | null => {
    const v = given.get(name) ?? null;
    if (v === null) return null;
    if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
    throw invalidCaps(
      "rate_limit." + name + " must be a positive whole number",
    );
  };
  return {
    core: cap("core"),
    graphql: cap("graphql"),
    writesPerMinute: null,
    writesPerHour: null,
  };
}

/** The caps as an owner reads them back: null for the defaults, as a field is. */
export const ownerCapsShape = (login: string, caps: Caps | null) => ({
  login,
  rate_limit: caps === null ? null : { core: caps.core, graphql: caps.graphql },
});

/**
 * `PATCH /user/agents/:login {rate_limit: {core?, graphql?} | null}`: an owner caps one of their
 * agents' rate limits, up to the defaults (docs/api/rate-limits.md); null clears them. The agent's
 * Account decides (its person owner sets core and graphql; the secondary limits are an
 * administrator's, at PATCH /admin/users/:login/rate_limit). Calls: ownAgent (2), auth's PUT /rate
 * (1).
 */
export async function capOwnAgent(
  deps: Deps,
  login: string,
  rateLimit: unknown,
) {
  const caps = ownerCapsOf(rateLimit);
  const { key } = await ownAgent(deps, login);
  const view = await setRateCaps(
    deps.auth,
    { accountId: key.accountId },
    { caps },
  );
  return ownerCapsShape(key.login, view.caps);
}
