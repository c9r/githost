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
import {
  accountsByIds,
  isAgentId,
  namedByIds,
  type Named,
} from "@githost/directory/read";
import { simpleUser } from "@githost/github-shapes/users";
import { iso, textOrNull } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type { Caps } from "@githost/lib/ratelimit";
import { setRateCaps } from "@githost/auth/ratelimit-client";
import * as Tenant from "@githost/repo/tenant";
import { invalid } from "./body.ts";
import { codespaceName, stateOf } from "./codespaces.ts";
import type { Deps } from "./deps.ts";
import { notFound, orgNamed, signedIn, splitAgentLogin } from "./names.ts";
import {
  cursorOf,
  keyOf,
  limitOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listOwnAgents: 3,
  listOrgAgents: 3,
  listOwnListing: 4,
  listOrgListing: 4,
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

// ---- The listing (MECHANISMS.md §1, "Reading agents as a team")

/**
 * What a listing page asks, from `?sort=tree|changed|status&below=&creator=&ready_for_you=true`: the
 * tree in path order (or the subtree below an agent, by name), newest change first (or only those ready
 * for their owner), or by when each last spoke, the retired that said something among them (or only the
 * live ones one agent made).
 */
export interface ListingAsk {
  readonly sort: "tree" | "changed" | "status" | "incident";
  /** What stopped them, as GET /user/home/stops names it (`cause`, `about`). Incident order only. */
  readonly incident: { readonly cause: string; readonly about: string } | null;
  /** One of the owner's agents, by name: those below it, without it. Tree order only. */
  readonly below: string | null;
  /** Only those waiting on their owner: suspended for a cause the owner can undo. Changed order only. */
  readonly readyForYou: boolean;
  /** One of the owner's agents, by name: those it made itself. Status order only. */
  readonly creator: string | null;
}

/** A page of listing rows; `total` only with `creator`: how many live agents it made. */
export type ListingItems = Page<ReturnType<typeof listedShape>>;

/** The listing's ask from a URL's query, or null when it asks none (`sort` absent or `name`). */
export function listingAskOf(params: URLSearchParams): ListingAsk | null {
  const sort = params.get("sort");
  const below = params.get("below");
  const creator = params.get("creator");
  const ready = params.get("ready_for_you");
  const cause = params.get("cause");
  const about = params.get("about");
  if (sort === null || sort === "name") {
    if (
      below !== null ||
      creator !== null ||
      ready !== null ||
      cause !== null ||
      about !== null
    )
      throw invalid(
        "below, creator, ready_for_you, cause and about take sort=tree, changed, status or incident",
      );
    return null;
  }
  if (
    sort !== "tree" &&
    sort !== "changed" &&
    sort !== "status" &&
    sort !== "incident"
  )
    throw invalid("sort: name, tree, changed, status or incident");
  if ((sort === "incident") !== (cause !== null && about !== null))
    throw invalid("cause and about: both, with sort=incident");
  if (ready !== null && ready !== "true" && ready !== "false")
    throw invalid("ready_for_you: true or false");
  const readyForYou = ready === "true";
  if (below !== null && sort !== "tree") throw invalid("below: with sort=tree");
  if (readyForYou && sort !== "changed")
    throw invalid("ready_for_you: with sort=changed");
  if (creator !== null && sort !== "status")
    throw invalid("creator: with sort=status");
  const nameIn = (login: string | null) =>
    login === null ? null : (login.split("/").at(-1) ?? "");
  const name = nameIn(below);
  const maker = nameIn(creator);
  if (name === "") throw invalid("below: an agent's name");
  if (maker === "") throw invalid("creator: an agent's name");
  return {
    sort,
    incident: cause === null || about === null ? null : { cause, about },
    below: name,
    readyForYou,
    creator: maker,
  };
}

/** Micro-dollars as US dollars. */
const usd = (micro: number): number => micro / 1_000_000;

/** GitHub's run statuses, for an agent's session (agent-life's shape, MECHANISMS.md §7). */
const RUN_STATUS = {
  starting: "queued",
  running: "in_progress",
  unheard: "in_progress",
  stopping: "in_progress",
  asleep: "waiting",
  ended: "completed",
} as const;

/**
 * Its run in agent-life's shape, from today's compact state: an ended one's conclusion, cause and
 * message aren't on the row yet (null), until step 5's run transitions replace this mapping. None:
 * null.
 */
function runOf(r: Tenant.Listing.Run) {
  if (r.state === "none" || r.session === null) return null;
  return {
    id: r.session,
    status: RUN_STATUS[r.state],
    conclusion: null,
    cause: null,
    until: null,
    message: null,
    since: iso(r.since),
  };
}

/** Whether what's sent to it is reaching it (liveness.md): today's `unheard` is `not-taking`. */
function unreachableOf(r: Tenant.Listing.Run) {
  return r.state === "unheard"
    ? { cause: "not-taking" as const, since: iso(r.since) }
    : null;
}

/** Who made a listed agent, by name: a person, or another agent as `owner/name`. */
export function creatorIn(
  names: Named,
  creatorId: number | null,
): { readonly login: string; readonly type: string } | undefined {
  if (creatorId === null) return undefined;
  const agent = names.agents.get(creatorId);
  return agent === undefined
    ? names.accounts.get(creatorId)
    : { login: agent.login, type: "Bot" };
}

/** The accounts a row names besides its creator: who set its goal, and who last called it. */
export function namedIn(a: Tenant.Listing.Listed): number[] {
  const h = a.held;
  if (h === null) return [];
  return h.lastCall === null ? [h.setBy] : [h.setBy, h.lastCall.by];
}

/**
 * The goal it was set, for whoever reads its statuses (the Tenant withholds it otherwise): its
 * sentence, who set it and when, the agent's claim, the last call, and whether the reader may call it.
 * Never the brief, which is GET …/goal's for its chain. Who set and called it by login, from the
 * page's one directory batch (namedIn).
 */
function heldGoalOf(names: Named, a: Tenant.Listing.Listed) {
  const h = a.held;
  if (h === null) return null;
  const login = (id: number): string =>
    creatorIn(names, id)?.login ?? String(id);
  return {
    state: h.state,
    sentence: h.sentence,
    set_by: login(h.setBy),
    set_at: iso(h.setAt),
    claim:
      h.claim === null
        ? null
        : { at: iso(h.claim.at), evidence: h.claim.evidence },
    last_call:
      h.lastCall === null
        ? null
        : {
            verdict: h.lastCall.verdict,
            by: login(h.lastCall.by),
            at: iso(h.lastCall.at),
            reason: h.lastCall.reason,
          },
    may_call: a.mayCall,
    // What a call names (GET …/goal's `version`), so it never settles a goal set since; null until the
    // row hears it.
    version: h.version,
  };
}

/** An agent as the listing answers it: main's list shape, and its home Tenant's listing row. */
export function listedShape(
  origin: string,
  owner: Owner,
  a: Tenant.Listing.Listed,
  stats: Tenant.Feed.AgentStats | undefined,
  names: Named,
) {
  const creator = creatorIn(names, a.creatorId);
  const b = a.spend;
  const s = a.status;
  return {
    ...simpleUser(origin, {
      id: a.accountId,
      login: owner.login + "/" + a.login,
      type: "Bot",
    }),
    name: textOrNull(a.name),
    agent_owner: { login: owner.login, type: owner.type },
    created_at: iso(a.createdAt),
    revoked: a.revokedAt !== null,
    // For good: it's here for what it last said (status order). Null for a live one.
    retired_at: iso(a.retiredAt),
    // An organization's agent whose creator left it (as its user says, agentTree).
    stopped: a.creatorLeft
      ? { reason: "creator_left", org: owner.login }
      : null,
    ...(stats === undefined
      ? {}
      : {
          repos_count: stats.repos,
          pushed_at: iso(stats.lastPushAt),
          last_active_at: iso(stats.lastAt),
          // Where its newest session stands, as main's list says it (agentShape).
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
    // Who made it: the owner, one of its members, or one of its agents.
    creator:
      a.creatorId === null || creator === undefined
        ? null
        : simpleUser(origin, {
            id: a.creatorId,
            login: creator.login,
            type: creator.type === "Bot" ? "Bot" : "User",
          }),
    depth: a.depth,
    agents_count: a.created,
    // Suspended for a cause (agent-life's causes): a stop stands, or its budget is spent.
    suspended:
      a.stop !== null
        ? {
            at: iso(a.stop.at),
            cause: "suspended" as const,
            by: a.stop.by,
            reason: a.stop.why === "" ? null : a.stop.why,
          }
        : b !== null && b.exhaustedAt !== null
          ? {
              at: iso(b.exhaustedAt),
              cause: "budget" as const,
              by: null,
              reason: null,
            }
          : null,
    run: runOf(a.run),
    // What stopped it that nobody chose, as GET /user/home/stops counts it; null when nothing did.
    stopped_by:
      a.incident === null
        ? null
        : {
            cause: a.incident.cause,
            about: a.incident.about,
            since: iso(a.incident.since),
            until: iso(a.incident.until),
          },
    unreachable: unreachableOf(a.run),
    // Its codespace (MECHANISMS.md §8): GitHub's state, and the name GET /user/codespaces/{name} opens it
    // by; null while it has none.
    machine:
      a.machine === null
        ? null
        : {
            codespace: codespaceName({
              id: a.accountId,
              owner: owner.login,
              name: a.login,
            }),
            state: stateOf(a.run, a.machine.state),
            since: iso(a.machine.since),
            size: a.machine.size,
            idle_timeout_minutes: a.machine.idleMinutes,
            repository_id: a.machine.repoId,
            may_open: a.machine.mayOpen,
          },
    // What it's on, for whoever may read its repository; withheld otherwise.
    goal: a.goal,
    goal_withheld: a.goalWithheld,
    // The goal it was set, for whoever reads its statuses (null with status_withheld).
    held_goal: heldGoalOf(names, a),
    // What was chosen for it, null where nobody chose; what runs is its session's to say.
    model: a.choice.model,
    effort: a.choice.effort,
    cap:
      a.choice.modelsAllowed === null && a.choice.effortMax === null
        ? null
        : { models: a.choice.modelsAllowed, effort: a.choice.effortMax },
    spend:
      b === null
        ? null
        : {
            spent_usd: usd(b.spent),
            budget_usd: b.budget === null ? null : usd(b.budget),
            allotted_usd: usd(b.allotted),
            remaining_usd:
              b.budget === null
                ? null
                : usd(Math.max(0, b.budget - b.spent - b.allotted)),
          },
    // What it last said it's on, for whoever reads its statuses; withheld otherwise.
    status:
      s === null
        ? null
        : {
            body: s.text,
            issue:
              s.issue === null
                ? null
                : "number" in s.issue
                  ? { repository: s.issue.repo, number: s.issue.number }
                  : { repository: s.issue.repo, path: s.issue.path },
            at: iso(s.at),
          },
    status_withheld: a.statusWithheld,
    ready_for_you: a.readyForYou,
    changed_at: iso(a.changedAt === 0 ? null : a.changedAt),
  };
}

/**
 * A page of an owner's listing rows (GET /user/agents or /orgs/:org/agents with ?sort=), Link-paged
 * by the listing's own cursor. Calls (3, whatever the page): the owner's Tenant's listing (1: one
 * index range of the page), the names of the owner and each row's creator (1, one directory query),
 * and the Tenant's activity counts for the page's agents (1).
 */
async function listingPage(
  deps: Deps,
  ownerId: number,
  ask: ListingAsk,
  q: PageQuery,
  /** An agent asking for its own: `below` and `creator` where it names none. */
  self: number | null,
): Promise<ListingItems> {
  const limit = limitOf(q);
  const page = await Tenant.listing(
    deps.tenant,
    { tenantId: ownerId },
    {
      sort: ask.sort,
      incident: ask.incident,
      below: ask.below ?? (ask.sort === "tree" ? self : null),
      ready: ask.readyForYou,
      creator: ask.creator ?? (ask.sort === "status" ? self : null),
      repo: null,
      after: keyOf(q, "agents") ?? null,
      limit,
    },
  );
  const creators = page.agents.flatMap((a) => [
    ...(a.creatorId === null ? [] : [a.creatorId]),
    ...namedIn(a),
  ]);
  const [names, stats] = await Promise.all([
    namedByIds(deps.directory, [ownerId, ...creators]),
    statsOf(
      deps,
      ownerId,
      page.agents.map((a) => a.accountId),
    ),
  ]);
  const o = names.accounts.get(ownerId);
  if (o === undefined || o.type === "Bot") throw notFound();
  const owner: Owner = { login: o.login, type: o.type };
  return {
    items: page.agents.map((a) =>
      listedShape(deps.origin, owner, a, stats.get(a.accountId), names),
    ),
    next: page.next === null ? null : cursorOf("agents", page.next),
    total: page.total ?? undefined,
  };
}

/**
 * `GET /user/agents?sort=tree|changed|status`: a person's agents' listing rows; an agent's, those
 * below it (the subtree it made in tree order; in status order, the live ones it made itself). Calls:
 * listingPage's (3); an agent's own Account first (4).
 */
export async function listOwnListing(
  deps: Deps,
  ask: ListingAsk,
  q: PageQuery,
): Promise<ListingItems> {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId)) {
    if (ask.sort !== "tree" && ask.sort !== "status")
      throw invalid(
        "an agent lists those below it (sort=tree) or those it made (sort=status)",
      );
    const view = await getAccount(deps.auth, { accountId: viewer.accountId });
    if (view.ownerId === null) throw notFound();
    return await listingPage(deps, view.ownerId, ask, q, viewer.accountId);
  }
  return await listingPage(deps, viewer.accountId, ask, q, null);
}

/**
 * `GET /orgs/:org/agents?sort=tree|changed|status`: the org's agents' listing rows, for its members (the
 * org's Account decides: anyone else 404). Calls: the org from the directory, then listingPage's (4).
 */
export async function listOrgListing(
  deps: Deps,
  orgLogin: string,
  ask: ListingAsk,
  q: PageQuery,
): Promise<ListingItems> {
  signedIn(deps);
  if (orgLogin.toLowerCase() === ACCEPTANCE_ORG) throw notFound();
  const org = await orgNamed(deps, orgLogin);
  try {
    return await listingPage(deps, org.id, ask, q, null);
  } catch (e) {
    // Outside the org reads as no such org, as GitHub hides an org's private lists.
    if (e instanceof HttpError && e.status === 403) throw notFound();
    throw e;
  }
}
