// "All of <owner>'s repositories" (MECHANISMS.md §2's agent_all row), read for a site administrator's
// backup and given back by a restore (scripts/backup.ts, each owner's account line):
//
//   GET /api/admin/accounts/<owner>/agents-all?after=n
//     → 200 {agents: [{login, role, giverRoot}], unnamed: [id], next}
//   PUT /api/admin/accounts/<owner>/agents/<owner%2Fname>/all {role, giverRoot?}
//     → 200 {name, role, restore: true}
//
// The read is each agent's row as it holds now, never the withdrawal marks (a restore makes none): the
// owner's Tenant leaves out a row a live mark withdraws and carries one it caps at its cap. giverRoot
// is the first agent of the agent's own tree that gave it, where one did, since only those count in
// a required review (RoleAnswer.countsAs), and a restore takes no other: 422 for a giver that isn't
// the agent or an agent above it. A row whose agent or giver has no name is in `unnamed`, so a backup
// can say what it lacks; a retired agent's is left out, since it can't be given back.
//
// Subrequests, after the caller's (CALLER_CALLS): auth's site-admin (1), the directory's primary for the
// owner (and the agent and giver) (1), then the Tenant (1); the read adds the names and the tree (2) at
// once, the write the tree (1) where a giver is named.
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  inOwnTreeQuery,
  namedByIds,
  primary,
  reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The most the Tenant gives on a page. */
const PAGE = 100;

/** The longest login asked for (the gateway's), an agent's `owner/name` included. */
const MAX_LOGIN = 201;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "contract", message });
};

const notFound = (message: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

/** An agent's `owner/name`, as a login asked for. */
const isAgentLogin = (v: string): boolean => {
  const slash = v.indexOf("/");
  return (
    v.length <= MAX_LOGIN &&
    slash > 0 &&
    slash === v.lastIndexOf("/") &&
    slash < v.length - 1
  );
};

/** The owner, a person or an organization that isn't retired; 404 otherwise. */
function ownerOf(
  found: readonly {
    readonly id: number;
    readonly type: string;
    readonly retired_at: unknown;
  }[],
): number {
  const owner = found[0];
  return owner === undefined || owner.retired_at !== null
    ? notFound("no such user or organization")
    : owner.id;
}

async function tenantAccess(
  call: AdminCall,
  adminId: number,
  rid: string,
  now: number,
): Promise<TenantClient.DomainAccess> {
  return {
    TenantDomain: call.env.TenantDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "admin",
        acting: { kind: "for", id: adminId },
        rid,
      },
      now,
    ),
  };
}

/**
 * @route GET /api/admin/accounts/:login/agents-all
 */
async function getAgentsAll(call: AdminCall, login: string): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const after = Number(
    new URL(call.request.url).searchParams.get("after") ?? "0",
  );
  if (!Number.isSafeInteger(after) || after < 0)
    return badRequest("after must be a whole number: the last page's next");
  if (login === "" || login.length > MAX_LOGIN || login.includes("/"))
    return notFound("no such user or organization");
  const directory = reads(call.env.directory);
  const [owners] = await primary(directory, [
    accountsByLoginsQuery([login]),
  ] as const);
  const ownerId = ownerOf(owners);
  const page = await TenantClient.agentsAll(
    await tenantAccess(call, caller.principal.id, req.rid, req.now),
    { tenantId: ownerId },
    { after, limit: PAGE },
  );
  const given = page.agents.flatMap((a): [number, number][] =>
    a.giverRoot === null ? [] : [[a.accountId, a.giverRoot]],
  );
  const [named, [ownTree]] = await Promise.all([
    namedByIds(directory, [
      ...page.agents.map((a) => a.accountId),
      ...given.map(([, root]) => root),
    ]),
    given.length === 0
      ? Promise.resolve([[]] as const)
      : batch(directory, [inOwnTreeQuery(given)] as const),
  ]);
  const own = new Set(
    ownTree.map((t) => `${String(t.agent)}:${String(t.root)}`),
  );
  const agents: {
    readonly login: string;
    readonly role: TenantClient.Reach.Role;
    readonly giverRoot: string | null;
  }[] = [];
  const unnamed: number[] = [];
  for (const { accountId, role, giverRoot } of page.agents) {
    const who = named.agents.get(accountId);
    const fromOwnTree =
      giverRoot !== null &&
      own.has(`${String(accountId)}:${String(giverRoot)}`);
    const root = fromOwnTree ? named.agents.get(giverRoot) : undefined;
    // As the grants page: one whose giver has no name can't be given back as it was, so it's left out
    // and said; a retired giver keeps its login, and the restore refuses that row rather than widen it.
    if (who === undefined || (fromOwnTree && root === undefined))
      unnamed.push(accountId);
    else if (who.retiredAt === undefined)
      agents.push({ login: who.login, role, giverRoot: root?.login ?? null });
  }
  return Response.json({ agents, unnamed, next: page.next });
}

/** The asked row: a role, and the giver's login or null. */
async function readAllOf(request: Request): Promise<{
  readonly role: TenantClient.Reach.Role;
  readonly giverRoot: string | null;
}> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return badRequest("body must be a JSON object");
  const body = v as Readonly<Record<string, unknown>>;
  const unknown = unknownFields(body, ["role", "giverRoot"]);
  if (unknown !== undefined) return badRequest(unknown);
  const role = body["role"];
  if (!TenantClient.Reach.isRole(role))
    return badRequest(
      "role must be one of read, triage, write, maintain, admin",
    );
  const giver = body["giverRoot"];
  if (giver === undefined || giver === null) return { role, giverRoot: null };
  return typeof giver === "string" && isAgentLogin(giver)
    ? { role, giverRoot: giver }
    : badRequest("giverRoot must be an agent's owner/name, or null");
}

/**
 * @route PUT /api/admin/accounts/:login/agents/:agent/all
 */
async function putRestoredAgentAll(
  call: AdminCall,
  login: string,
  agentLogin: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const asked = await readAllOf(call.request);
  if (login === "" || login.length > MAX_LOGIN || login.includes("/"))
    return notFound("no such user or organization");
  if (!isAgentLogin(agentLogin)) return notFound("no such agent");
  const directory = reads(call.env.directory);
  const giverLogin = asked.giverRoot;
  const [owners, agents] = await primary(directory, [
    accountsByLoginsQuery([login]),
    agentsByLoginsQuery(
      giverLogin === null ? [agentLogin] : [agentLogin, giverLogin],
    ),
  ] as const);
  const ownerId = ownerOf(owners);
  const lower = (s: string): string => s.toLowerCase();
  const agent = agents.find((g) => lower(g.asked) === lower(agentLogin));
  if (agent === undefined) return notFound("no such agent");
  const giver =
    giverLogin === null
      ? undefined
      : agents.find((g) => lower(g.asked) === lower(giverLogin));
  if (giverLogin !== null && giver === undefined)
    return unprocessable("giverRoot names no agent here");
  if (giver !== undefined) {
    const [inTree] = await primary(directory, [
      inOwnTreeQuery([[agent.id, giver.id]]),
    ] as const);
    if (inTree.length === 0)
      return unprocessable(
        "giverRoot must be the agent or an agent above it, by who made each",
      );
  }
  await TenantClient.restoreAgentAll(
    await tenantAccess(call, caller.principal.id, req.rid, req.now),
    { tenantId: ownerId },
    agent.id,
    {
      role: asked.role,
      ...(giver !== undefined ? { giverRoot: giver.id } : {}),
    },
  );
  return Response.json({
    name: agent.owner + "/" + agent.name,
    role: asked.role,
    restore: true,
  });
}

export { getAgentsAll, putRestoredAgentAll };
