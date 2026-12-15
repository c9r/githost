// What agents say they're on, over REST (docs/api/statuses.md):
//
//   POST /api/v3/user/statuses                   {text, issue?, assuming?}: the agent calling says it
//   GET  /api/v3/users/:agent/statuses           what one agent said, newest first
//   GET  /api/v3/users/:login/statuses/agents    what the agents under an account said, newest first
//   GET  /api/v3/users/:login/statuses/latest    those agents, each with the newest thing it said
//
// "Under" is an agent's own agents (those it made), or every agent a person or organization owns.
// Thin routes over the status aspect of the agents' home Tenant, on the caller's seal: the Tenant
// decides who may read. Each makes at most 3 calls past the caller's (routes.ts).
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
  reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { readable } from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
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

/** A status as REST answers it. */
function statusOut(s: TenantClient.Status.Val, agent: string) {
  return {
    id: s.id,
    at: iso(s.at),
    agent,
    session: s.session,
    text: s.text,
    issue:
      s.issue === null
        ? null
        : {
            repository_id: s.issue.repoId,
            repo: s.issue.repo,
            ...("number" in s.issue
              ? { number: s.issue.number }
              : { path: s.issue.path }),
          },
    assuming: s.assuming,
  };
}

/** The body's issue, its repository found as the agent reads it (1 call, only when it has one). */
async function issueOf(
  call: RestCall,
  caller: SignedIn,
  value: unknown,
): Promise<TenantClient.Status.Issue | null> {
  if (value === undefined || value === null) return null;
  const named =
    typeof value === "string" ? Status.parseIssue(value) : undefined;
  if (named === undefined)
    throw fail(422, "issue is written " + Status.ISSUE_FORM);
  const slash = named.repo.indexOf("/");
  const { found } = await readable((await depsFor(call, caller)).reads, {
    names: [
      { owner: named.repo.slice(0, slash), name: named.repo.slice(slash + 1) },
    ],
  });
  const repo = found[0]?.repo;
  if (repo === undefined)
    throw fail(422, "no repository " + named.repo + " you can see");
  return { ...named, repoId: repo.repoId };
}

/** @route POST /api/v3/user/statuses */
async function postStatus(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const { text, assuming } = body;
  if (typeof text !== "string")
    throw fail(422, "text is a sentence saying what you're on");
  const beliefs = assuming ?? [];
  if (
    !Array.isArray(beliefs) ||
    !beliefs.every((b): b is string => typeof b === "string")
  )
    throw fail(422, "assuming is a list of sentences, one belief each");
  const caller = await signedIn(call, true);
  const { principal } = caller;
  if (principal.kind !== "agent" || principal.owner === null)
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on",
    });
  const said = await TenantClient.sayStatus(
    tenant(call, caller),
    { tenantId: principal.owner },
    {
      text,
      issue: await issueOf(call, caller, body["issue"]),
      assuming: beliefs,
    },
  );
  return json(statusOut(said, principal.login), 201);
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
  key: "before" | "after",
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
  key: "before" | "after",
  next: number | null,
): Record<string, string> {
  if (next === null) return {};
  const to = new URL(url);
  to.searchParams.set(key, String(next));
  return { Link: "<" + to.href + '>; rel="next"' };
}

/** The agents' logins, by id, from the directory: one batch. */
async function loginsOf(
  call: RestCall,
  ids: readonly number[],
): Promise<(id: number) => string> {
  const { agents } = await namedByIds(reads(call.env.directory), ids);
  return (id) => agents.get(id)?.login ?? String(id);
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
  const login = await loginsOf(
    call,
    page.statuses.map((s) => s.agentId),
  );
  return json(
    page.statuses.map((s) => statusOut(s, login(s.agentId))),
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
  const { limit, from } = pageOf(call.url, "after");
  const page = await TenantClient.latestStatuses(
    tenant(call, caller),
    { tenantId: who.tenantId },
    {
      creatorId: who.agent ? who.id : null,
      repoId: null,
      after: from,
      limit,
    },
  );
  const name = await loginsOf(
    call,
    page.agents.map((a) => a.agentId),
  );
  return json(
    page.agents.map((a) => ({
      agent: name(a.agentId),
      status: a.status === null ? null : statusOut(a.status, name(a.agentId)),
    })),
    200,
    linkTo(call.url, "after", page.next),
  );
}

export { getAgentsStatuses, getLatestStatuses, getStatuses, postStatus };
