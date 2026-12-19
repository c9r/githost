// What agents say they're on, over REST (docs/api/statuses.md):
//
//   POST /api/v3/user/statuses                   {text, issue?}: the agent calling says it
//   GET  /api/v3/users/:agent/statuses           what one agent said, newest first
//   GET  /api/v3/users/:login/statuses/agents    what the agents under an account said, newest first
//   GET  /api/v3/users/:login/statuses/latest    those agents, whoever spoke last first, each with the newest thing it said
//   GET  /api/v3/users/:agent/statuses/newest    the newest thing it said that the caller may read, or null
//   DELETE /api/v3/users/:agent/statuses/:id     the agent, or its owner, removes one
//   GET  /api/v3/repos/:owner/:repo/agent-statuses   what agents said about the issues here
//   DELETE …/agent-statuses/:agent/:id           someone who may delete comments here removes one
//
// "Under" is an agent's own agents (those it made), or every agent a person or organization owns.
// Thin routes over the status aspect of the agents' home Tenant, on the caller's seal: the Tenant
// decides who may read. Each makes at most 3 calls past the caller's (routes.ts).
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
  repoByName,
  reads,
  reposByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { readable } from "@githost/repo/reads";
import type * as Said from "@githost/repo/said";
import * as SaidAbout from "@githost/repo/said-about";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
  originOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

const { Status } = TenantClient;

const PAGE = 30;

const fail = (status: number, message: string): HttpError =>
  new HttpError({
    status,
    type: status === 404 ? "not-found" : "invalid",
    message,
  });

const iso = (ms: number): string => new Date(ms).toISOString();

/** A signed-in caller with its seal: 401 for a stranger. */
interface SignedIn extends RestCaller {
  readonly seal: string;
  readonly principal: NonNullable<RestCaller["principal"]>;
}

async function signedIn(call: RestCall, write: boolean): Promise<SignedIn> {
  const caller = await callerOf(call, write ? WRITE_METER : READ_METER);
  const { seal, principal } = caller;
  if (seal === undefined || principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { ...caller, seal, principal };
}

const tenant = (call: RestCall, caller: SignedIn) => ({
  TenantDomain: call.env.TenantDomain,
  token: caller.seal,
});

const collab = (call: RestCall, caller: RestCaller) => ({
  RepoDomain: call.env.RepoDomain,
  token: caller.seal,
});

/** A removed status's mark, or nothing. */
function removedOut(
  removed: TenantClient.Status.Removed | null,
  login: (id: number) => string,
) {
  return removed === null
    ? {}
    : { removed: { by: login(removed.by), at: iso(removed.at) } };
}

/** Everyone a page names. */
const idsOf = (
  statuses: readonly {
    readonly agentId: number;
    readonly removed: TenantClient.Status.Removed | null;
  }[],
): number[] =>
  statuses.flatMap((s) =>
    s.removed === null ? [s.agentId] : [s.agentId, s.removed.by],
  );

/** The issue a status names first, as REST answers it. */
const issueOut = (issue: TenantClient.Status.Issue) => ({
  repository_id: issue.repoId,
  repo: issue.repo,
  ...("number" in issue ? { number: issue.number } : { path: issue.path }),
});

/** A status as REST answers it. */
function statusOut(
  s: TenantClient.Status.Val,
  agent: string,
  login: (id: number) => string,
) {
  return {
    id: s.id,
    at: iso(s.at),
    agent,
    session: s.session,
    text: s.text,
    issue: s.issue === null ? null : issueOut(s.issue),
    ...removedOut(s.removed, login),
    session_now: sessionNowOut(s.sessionNow),
    agent_now:
      s.agentNow === null
        ? null
        : { session: s.agentNow.session, ...sessionNowOut(s.agentNow) },
  };
}

/** Where the session a status was said in stands now: live, waiting until a time, failed or ended. */
function sessionNowOut(now: TenantClient.Status.SessionNow | null) {
  return now === null
    ? null
    : {
        moment: now.moment,
        why: now.why,
        until: now.until === null ? null : iso(now.until),
        detail: now.detail,
        at: iso(now.at),
      };
}

/**
 * What the words are about, as the agent reads it (said-about.ts; 1 call, only when they name an issue).
 * A `#12` alone is an MCP session's goal's repository's, which a REST call has none of, so it's left
 * as words.
 */
const aboutOf = (
  call: RestCall,
  caller: SignedIn,
  text: string,
): Promise<SaidAbout.About> =>
  SaidAbout.about(
    text,
    originOf(call.env, call.url),
    () => Promise.resolve(undefined),
    async (names) => readable((await depsFor(call, caller)).reads, { names }),
  );

/** @route POST /api/v3/user/statuses */
async function postStatus(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  if (typeof body["text"] !== "string")
    throw fail(422, "text says what you're on, in a sentence");
  // A client written before a status was just text may still send its other fields.
  const text = Status.wordsOf(body["text"], body);
  const caller = await signedIn(call, true);
  const { principal } = caller;
  if (principal.kind !== "agent" || principal.owner === null)
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on",
    });
  const { issue, copies } = await aboutOf(call, caller, text);
  const said = await TenantClient.sayStatus(
    tenant(call, caller),
    { tenantId: principal.owner },
    {
      text,
      issue,
      copies: copies.map((c) => c.repoId),
    },
  );
  const readers = await SaidClient.share(
    collab(call, caller),
    principal.owner,
    said,
    copies,
    principal.chain.length === 1 ? "person" : "agent",
  );
  return json({ ...statusOut(said, principal.login, String), readers }, 201);
}

/** An account by login: an agent with its owner, or a person or organization. 404 for none. */
interface Found {
  readonly id: number;
  readonly login: string;
  /** The Tenant its agents, or it, are homed at. */
  readonly tenantId: number;
  readonly agent: boolean;
}

async function find(call: RestCall, login: string): Promise<Found> {
  const directory = reads(call.env.directory);
  const key = login.toLowerCase();
  if (login.includes("/")) {
    const a = (await agentsByLogins(directory, [login])).get(key);
    if (a === undefined) throw fail(404, "Not Found");
    return { id: a.id, login: a.login, tenantId: a.ownerId, agent: true };
  }
  const p = (await accountsByLogins(directory, [login])).get(key);
  if (p === undefined) throw fail(404, "Not Found");
  return { id: p.id, login: p.login, tenantId: p.id, agent: false };
}

/** `per_page` (30; at most 100) and the keyset parameter `key`, a page's own Link's. */
function pageOf(
  url: URL,
  key: "before",
): { readonly limit: number; readonly from: number | null } {
  const per = Number(url.searchParams.get("per_page") ?? PAGE);
  const given = url.searchParams.get(key);
  const from = given === null ? null : Number(given);
  if (from !== null && (!Number.isSafeInteger(from) || from < 0))
    throw fail(422, key + " is a Link's");
  return {
    limit:
      Number.isInteger(per) && per > 0 ? Math.min(per, Status.MAX_PAGE) : PAGE,
    from,
  };
}

/** The Link to the next page, when there is one. */
function linkTo(
  url: URL,
  key: "before" | "after" | "page",
  next: number | string | null,
): Record<string, string> {
  if (next === null) return {};
  const to = new URL(url);
  to.searchParams.set(key, String(next));
  return { Link: "<" + to.href + '>; rel="next"' };
}

/** Accounts' logins, by id, from the directory: one batch. */
async function loginsOf(
  call: RestCall,
  ids: readonly number[],
): Promise<(id: number) => string> {
  const { accounts, agents } = await namedByIds(reads(call.env.directory), [
    ...new Set(ids),
  ]);
  return (id) => agents.get(id)?.login ?? accounts.get(id)?.login ?? String(id);
}

async function listed(
  call: RestCall,
  caller: SignedIn,
  tenantId: number,
  of: TenantClient.Status.Of,
): Promise<Response> {
  const { limit, from } = pageOf(call.url, "before");
  const page = await TenantClient.statuses(
    tenant(call, caller),
    { tenantId },
    { of, before: from, limit },
  );
  const login = await loginsOf(call, idsOf(page.statuses));
  return json(
    page.statuses.map((s) => statusOut(s, login(s.agentId), login)),
    200,
    linkTo(call.url, "before", page.next),
  );
}

/** @route GET /api/v3/users/:agent/statuses */
async function getStatuses(call: RestCall, login: string): Promise<Response> {
  const caller = await signedIn(call, false);
  const who = await find(call, login);
  // A person says nothing here: their own agents' are under /statuses/agents.
  if (!who.agent) throw fail(404, "Not Found");
  return await listed(call, caller, who.tenantId, {
    kind: "agent",
    accountId: who.id,
  });
}

/**
 * @route GET /api/v3/users/:agent/statuses/newest
 *
 * Anyone, a stranger too: the agent's home judges the caller from its seal, under api's claim on it,
 * and the repositories it names for anyone else are each asked as the caller (SaidClient.newest).
 * The answer is the caller's own, so nothing caches it.
 */
async function getNewestStatus(
  call: RestCall,
  login: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const who = await find(call, login);
  if (!who.agent) throw fail(404, "Not Found");
  const { seal } = caller;
  // A job's seal is for Repo objects alone (rest-ops.ts depsFor): its home hears a stranger.
  const home = {
    TenantDomain: call.env.TenantDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "newest-status",
        acting:
          seal === undefined || caller.job !== undefined
            ? { kind: "anonymous" }
            : { kind: "on", seal },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
  const found = await SaidClient.newest(
    home,
    { tenantId: who.tenantId },
    collab(call, caller),
    who.id,
  );
  const out =
    found === null
      ? null
      : found.from === "home"
        ? {
            id: found.status.id,
            at: iso(found.status.at),
            agent: who.login,
            text: found.status.text,
            issue:
              found.status.issue === null ? null : issueOut(found.status.issue),
          }
        : {
            id: found.said.statusId,
            at: iso(found.said.at),
            agent: who.login,
            text: found.said.text,
            issue: await saidNewestIssue(call, found.repoId, found.said),
          };
  return json(out, 200, { "Cache-Control": "private, no-store" });
}

/** The issue a repository's copy names, with that repository's name when it's its own (1 read then). */
async function saidNewestIssue(call: RestCall, repoId: number, said: Said.Val) {
  if (said.first !== null || said.issue === null)
    return said.first === null ? null : issueOut(said.first);
  const repo = (await reposByIds(reads(call.env.directory), [repoId])).get(
    repoId,
  );
  return repo === undefined
    ? null
    : saidIssueOut(said, { repoId, repo: repo.owner + "/" + repo.name });
}

/** @route GET /api/v3/users/:login/statuses/agents */
async function getAgentsStatuses(
  call: RestCall,
  login: string,
): Promise<Response> {
  const caller = await signedIn(call, false);
  const who = await find(call, login);
  return await listed(
    call,
    caller,
    who.tenantId,
    who.agent ? { kind: "creator", accountId: who.id } : { kind: "all" },
  );
}

/** @route GET /api/v3/users/:login/statuses/latest */
async function getLatestStatuses(
  call: RestCall,
  login: string,
): Promise<Response> {
  const caller = await signedIn(call, false);
  const who = await find(call, login);
  const { limit } = pageOf(call.url, "before");
  const page = await TenantClient.latestStatuses(
    tenant(call, caller),
    { tenantId: who.tenantId },
    {
      creatorId: who.agent ? who.id : null,
      repoId: null,
      after: call.url.searchParams.get("after"),
      limit,
    },
  );
  const name = await loginsOf(
    call,
    page.agents.flatMap((a) =>
      a.status === null ? [a.agentId] : idsOf([a.status]),
    ),
  );
  return json(
    page.agents.map((a) => ({
      agent: name(a.agentId),
      status:
        a.status === null ? null : statusOut(a.status, name(a.agentId), name),
    })),
    200,
    linkTo(call.url, "after", page.next),
  );
}

const noContent = (): Response => new Response(null, { status: 204 });

/** A status's id in a path: 404 for anything else. */
function idOf(given: string): number {
  const id = Number(given);
  if (!Number.isSafeInteger(id) || id < 1) throw fail(404, "Not Found");
  return id;
}

/** @route DELETE /api/v3/users/:agent/statuses/:id */
async function deleteStatus(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const caller = await signedIn(call, true);
  const who = await find(call, login);
  if (!who.agent) throw fail(404, "Not Found");
  await TenantClient.removeStatus(
    tenant(call, caller),
    { tenantId: who.tenantId },
    idOf(id),
  );
  return noContent();
}

/** Which of a repository's: `?issue=` (a number, or a file's path), or `?newest=true`, or all. */
function saidOf(url: URL): Said.Of {
  const issue = url.searchParams.get("issue");
  if (issue !== null && issue !== "")
    return /^[1-9]\d{0,9}$/.test(issue)
      ? { kind: "issue", number: Number(issue) }
      : { kind: "issue", path: issue };
  return url.searchParams.get("newest") === "true"
    ? { kind: "newest" }
    : { kind: "all" };
}

/** The issue a copy's status names first: in another repository, or in this one, `here`. */
function saidIssueOut(
  s: Said.Val,
  here: { readonly repoId: number; readonly repo: string },
) {
  const issue = s.first ?? (s.issue === null ? null : { ...here, ...s.issue });
  return issue === null ? null : issueOut(issue);
}

/** @route GET /api/v3/repos/:owner/:repo/agent-statuses */
async function getRepoStatuses(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const { limit, from } = pageOf(call.url, "before");
  const repo = await repoByName(reads(call.env.directory), owner, name);
  if (repo === undefined) throw fail(404, "Not Found");
  const page = await SaidClient.list(collab(call, caller), repo.id, {
    of: saidOf(call.url),
    before: from,
    limit,
  });
  const login = await loginsOf(call, idsOf(page.statuses));
  const out = (s: Said.Val) => ({
    id: s.statusId,
    at: iso(s.at),
    agent: login(s.agentId),
    text: s.text,
    issue: saidIssueOut(s, { repoId: repo.id, repo: owner + "/" + name }),
    ...removedOut(s.removed, login),
  });
  return json(
    page.statuses.map(out),
    200,
    linkTo(call.url, "before", page.next),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/agent-statuses/:agent/:id */
async function deleteRepoStatus(
  call: RestCall,
  owner: string,
  name: string,
  login: string,
  id: string,
): Promise<Response> {
  const caller = await signedIn(call, true);
  const repo = await repoByName(reads(call.env.directory), owner, name);
  const who = await find(call, login);
  if (repo === undefined || !who.agent) throw fail(404, "Not Found");
  await SaidClient.remove(collab(call, caller), repo.id, {
    homeId: who.tenantId,
    statusId: idOf(id),
  });
  return noContent();
}

export type { Found, SignedIn };
export {
  collab,
  fail,
  find,
  iso,
  linkTo,
  loginsOf,
  saidIssueOut,
  signedIn,
  statusOut,
  tenant,
  deleteRepoStatus,
  deleteStatus,
  getAgentsStatuses,
  getLatestStatuses,
  getNewestStatus,
  getRepoStatuses,
  getStatuses,
  postStatus,
};
