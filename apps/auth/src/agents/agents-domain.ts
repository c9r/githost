// The agents aspect's routes (backend-routing): at an agent's own object, its grant; at an
// owner's, its agents.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import * as AgentsOps from "./agents-ops.ts";
import * as AgentsLeftOps from "./agents-left-ops.ts";

/** GET /grant: the agent itself, its owner, its chain or an administrator. */
async function getGrant(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getGrant(access));
}

/** PUT /grant: its owner sets it, wider or narrower; delivered to the home Tenant before this answers. */
async function putGrant(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const now = Date.now();
  const body = AgentsOps.parseGrantBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(await AgentsOps.setGrant(access, body, now));
}

/** POST /tokens/replace: at an agent, one new token in place of every one it had. */
async function postTokensReplace(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(
    await AgentsOps.replaceTokens(access, Date.now()),
    201,
  );
}

/** GET /tree: the agent's place in its tree; its grant to the near. */
async function getTree(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await AgentsOps.getTree(access));
}

/** POST /agents: a person makes an agent of their own. */
async function postAgents(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const now = Date.now();
  const body = AgentsOps.parseAgentCreateBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(await AgentsOps.createAgent(access, body, now), 201);
}

/** POST /agents/placeholders: at an organization, a placeholder for an identity from before githost. */
async function postPlaceholders(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const made = await AgentsOps.makePlaceholder(
    access,
    await AccountOps.readJson(request),
    Date.now(),
  );
  return AccountOps.json(made, made.created ? 201 : 200);
}

/** POST /agents/restore: at the owner, an agent rebuilt from a backup by a site administrator. */
async function postAgentRestore(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseRestoreBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await AgentsOps.restoreOwned(access, body, Date.now()),
    201,
  );
}

/** POST /acceptance/agents: at the acceptance org, an agent of the acceptance interface. */
async function postAcceptanceAgents(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = AgentsOps.parseAcceptanceAgentBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await AgentsOps.createAcceptanceAgent(access, body, Date.now()),
    201,
  );
}

/**
 * GET /agents: a page of the owner's agents by name; with ?tree, of a tree of them; with
 * ?sort=tree|changed, of their listing rows.
 */
async function getAgents(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    url.searchParams.has("tree")
      ? await AgentsOps.listTree(access, url.searchParams)
      : url.searchParams.has("sort")
        ? await AgentsOps.listListing(access, url.searchParams)
        : await AgentsOps.listAgents(access, url.searchParams),
  );
}

/** GET /agents/:name: the live agent with that name. */
function getAgent(access: Account.ContextAccess, name: string): Response {
  return AccountOps.json(AgentsOps.resolveAgent(access, name));
}

/** PUT /agents/listed, at the owner: an agent's row in the owner's list. */
async function putListed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const mark = AgentsOps.parseListedMark(await AccountOps.readJson(request));
  return AccountOps.json(await AgentsOps.markListed(access, mark));
}

/** POST /agents/member-left `{memberId, at}`: a member left this organization (agents-left-ops.ts). */
async function postMemberLeft(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const memberId: unknown = AccountOps.isRecord(body)
    ? body["memberId"]
    : undefined;
  const at: unknown = AccountOps.isRecord(body) ? body["at"] : undefined;
  if (
    typeof memberId !== "number" ||
    !Number.isSafeInteger(memberId) ||
    memberId <= 0 ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "memberId and at: an account id and a time",
    });
  AgentsLeftOps.memberLeft(access.context, memberId, at, Date.now());
  return new Response(null, { status: 204 });
}

export {
  postAgentRestore,
  postPlaceholders,
  postMemberLeft,
  getAgent,
  getAgents,
  getGrant,
  getTree,
  postAcceptanceAgents,
  postAgents,
  postTokensReplace,
  putGrant,
  putListed,
};
