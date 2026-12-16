// What agents say they're on, over REST (docs/api/statuses.md):
//
//   POST /api/v3/user/statuses                   {text, issue?, assuming?}: the agent calling says it
//   POST /api/v3/user/statuses/settled           {settle: [{status, n, as, how?}]}: how beliefs it dropped turned out
//   GET  /api/v3/users/:agent/statuses           what one agent said, newest first
//   GET  /api/v3/users/:login/statuses/agents    what the agents under an account said, newest first
//   GET  /api/v3/users/:login/statuses/latest    those agents, whoever spoke last first, each with the newest thing it said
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
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { readable } from "@githost/repo/reads";
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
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

/** Its guesses someone answered, and the decision file when it's in the repository the status named. */
const answeredOut = (
  answered: readonly {
    readonly n: number;
    readonly at: number;
    readonly path?: string | null | undefined;
  }[],
) => answered.map((a) => ({ n: a.n, at: iso(a.at), decision: a.path ?? null }));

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
    answered: answeredOut(s.answered),
    settled: s.settled.map((m) => ({
      n: m.n,
      as: m.as,
      how: m.how,
      at: iso(m.at),
    })),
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
  const readers = await SaidClient.share(
    collab(call, caller),
    principal.owner,
    said,
    principal.chain.length === 1 ? "person" : "agent",
  );
  return json(
    {
      ...statusOut(said, principal.login, String),
      readers,
      dropped: said.dropped.map((d) => ({
        status: d.status,
        n: d.n,
        belief: d.belief,
      })),
    },
    201,
  );
}

/** One of `settle`'s entries; the Tenant checks the rest (how long `how` is, whose the status is). */
function settleOf(v: unknown): TenantClient.Status.Settle {
  const wrong = () =>
    fail(
      422,
      "settle is a list of {status, n, as: confirmed | wrong | moot, how}",
    );
  if (typeof v !== "object" || v === null) throw wrong();
  const status: unknown = Reflect.get(v, "status");
  const n: unknown = Reflect.get(v, "n");
  const how: unknown = Reflect.get(v, "how");
  const as = Status.SETTLED_AS.find((x) => x === Reflect.get(v, "as"));
  if (
    typeof status !== "number" ||
    typeof n !== "number" ||
    as === undefined ||
    (how !== undefined && how !== null && typeof how !== "string")
  )
    throw wrong();
  return { status, n, as, how: typeof how === "string" ? how : null };
}

/** @route POST /api/v3/user/statuses/settled */
async function settleStatuses(call: RestCall): Promise<Response> {
  const { settle } = await bodyOf(call.request);
  if (!Array.isArray(settle))
    throw fail(422, "settle is a list of {status, n, as, how}");
  const settles = settle.map(settleOf);
  const caller = await signedIn(call, true);
  const { principal } = caller;
  if (principal.kind !== "agent" || principal.owner === null)
    throw fail(404, "Not Found");
  const changed = await TenantClient.settleStatuses(
    tenant(call, caller),
    { tenantId: principal.owner },
    settles,
  );
  return json(changed.map((s) => statusOut(s, principal.login, String)));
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
  key: "before" | "after",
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
      earlier:
        a.earlier === null ? null : statusOut(a.earlier, name(a.agentId), name),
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
    issue: s.issue,
    assuming: s.assuming,
    answered: answeredOut(s.answered),
    ...removedOut(s.removed, login),
  });
  return json(
    page.statuses.map((s) => ({
      ...out(s),
      ...(s.earlier === undefined
        ? {}
        : { earlier: s.earlier === null ? null : out(s.earlier) }),
    })),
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
  fail,
  find,
  linkTo,
  loginsOf,
  signedIn,
  statusOut,
  tenant,
  deleteRepoStatus,
  deleteStatus,
  settleStatuses,
  getAgentsStatuses,
  getLatestStatuses,
  getRepoStatuses,
  getStatuses,
  postStatus,
};
