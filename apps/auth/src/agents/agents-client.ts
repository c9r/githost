// The agents aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Agents from "./agents.ts";

/** `GET /agents/:name`: `owner/name` to the agent, at the owner's object. */
async function resolveAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  name: string,
): Promise<Agents.Key> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents/" + segment(name),
    null,
  );
  return response.json<Agents.Key>();
}

/** `GET /tree`: the agent's place in its tree; its grant and narrowings only for the near. */
async function getTree(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Tree> {
  const response = await Client.callAccount(access, ref, "GET", "/tree", null);
  return response.json<Agents.Tree>();
}

/** `GET /grant`: the agent's grant and its version, and what it covers (AgentsOps.coverOf). */
async function getGrant(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.GrantAnswer> {
  const response = await Client.callAccount(access, ref, "GET", "/grant", null);
  return response.json<Agents.GrantAnswer>();
}

/** `PUT /grant`: set the agent's grant, wider or narrower, on the version read (409 `grant-changed`); answers once its home Tenant has the new version. */
async function setGrant(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.GrantBody,
): Promise<Agents.GrantView> {
  const response = await Client.callAccount(access, ref, "PUT", "/grant", {
    json: body,
  });
  return response.json<Agents.GrantView>();
}

/** `POST /agents`: create an owned agent; its first token is shown once. */
async function createAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.CreateBody,
): Promise<Agents.Created> {
  const response = await Client.callAccount(access, ref, "POST", "/agents", {
    json: body,
  });
  return response.json<Agents.Created>();
}

/**
 * `POST /agents/placeholders`: at an organization, a placeholder agent for an identity from before
 * githost, made already retired (201), or the one there already (200). 409 names a real agent of
 * that name.
 */
async function makePlaceholder(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.PlaceholderBody,
): Promise<Agents.PlaceholderMade> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/agents/placeholders",
    { json: body },
  );
  return response.json<Agents.PlaceholderMade>();
}

/** `POST /acceptance/agents`: at the acceptance org, an agent of the acceptance interface (auth `acceptance`). */
async function createAcceptanceAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly name: string },
): Promise<Agents.Created> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/acceptance/agents",
    { json: body },
  );
  return response.json<Agents.Created>();
}

/** `GET /agents`: a page of the owner's agents by name. */
async function listAgents(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly after: string | null;
    readonly limit: number | null;
    readonly creator: number | null;
    /** Agents to pass over first. */
    readonly skip?: number | null;
  },
): Promise<Agents.Page> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents" + query(q),
    null,
  );
  return response.json<Agents.Page>();
}

/**
 * `GET /agents?sort=`: a page of the owner's listing rows, in tree order (or the subtree below
 * `below`, an account id) or newest change first (or only those ready for their owner).
 */
async function listListing(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly sort: "tree" | "changed";
    /** The subtree's root: an account id, or one of the owner's agents by name. */
    readonly below: number | string | null;
    readonly ready: boolean;
    readonly after: string | null;
    readonly limit: number | null;
  },
): Promise<Agents.ListingPage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents" +
      query({
        sort: q.sort,
        below: q.below,
        ready: q.ready ? 1 : null,
        after: q.after,
        limit: q.limit,
      }),
    null,
  );
  return response.json<Agents.ListingPage>();
}

/** `GET /agents?tree=1`: a page of the agents below `under` (or from the top), nested. */
async function agentTree(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly under: number | null;
    readonly depth: number | null;
    readonly after: string | null;
    readonly limit: number | null;
  },
): Promise<Agents.TreePage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/agents" + query({ tree: 1, ...q }),
    null,
  );
  return response.json<Agents.TreePage>();
}

/** `POST /revoke`: revoke this account and the agents it made. */
async function revokeAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Revoked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/revoke",
    null,
  );
  return response.json<Agents.Revoked>();
}

/** `POST /agents/restore`: at the owner, an agent rebuilt from a backup (S(api, admin)). */
async function restoreOwnedAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.RebuildBody,
): Promise<Agents.Rebuilt> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/agents/restore",
    { json: body },
  );
  return response.json<Agents.Rebuilt>();
}

/** `POST /restore`: restore a revoked agent, with a new token shown once. */
async function restoreAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Restored> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/restore",
    null,
  );
  return response.json<Agents.Restored>();
}

/** `POST /tokens/replace`: one new token in place of every one the agent had, shown once. */
async function replaceAgentTokens(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Agents.Replaced> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/replace",
    null,
  );
  return response.json<Agents.Replaced>();
}

/** `POST /retire`: retire an agent; the hand-back runs after. */
async function retireAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.RetireBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/retire", { json: body });
}

/** `PUT /creator`: adopt an agent; its new creator and chain. */
async function setCreator(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.CreatorBody,
): Promise<Agents.Adopted> {
  const response = await Client.callAccount(access, ref, "PUT", "/creator", {
    json: body,
  });
  return response.json<Agents.Adopted>();
}

/** `PUT /agents/listed`, at the owner: an agent's row in its owner's list (auth `tree`, for the agent). */
async function markAgentListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.ListedMark,
): Promise<Agents.ListedMarked> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/agents/listed",
    { json: body },
  );
  return response.json<Agents.ListedMarked>();
}

/** `POST /tree/children`: a creator records a child (auth `tree`). */
async function addChild(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.ChildBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tree/children", {
    json: body,
  });
}

/** `POST /tree/making`: the agent making a child checks and records it (auth `tree`). */
async function startMaking(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.MakingBody,
): Promise<Agents.Making> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tree/making",
    { json: body },
  );
  return response.json<Agents.Making>();
}

/** `DELETE /tree/making/:id`: a child that wasn't made after all (auth `tree`). */
async function cancelMaking(
  access: Client.AccountAccess,
  ref: Account.Ref,
  childId: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tree/making/" + segment(childId),
    null,
  );
}

/** `POST /tree/narrow`: a creator's narrower grant reaches the child (auth `tree`, for the creator). */
async function narrowAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.NarrowBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tree/narrow", {
    json: body,
  });
}

/** `POST /tree/rechain`: a retiring creator moves its child up (auth `tree`, for the creator). */
async function rechainAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.RechainBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tree/rechain", {
    json: body,
  });
}

/** `POST /tree/children/:id/reassign`: a creator hands a child to another of its own (202). */
async function reassignAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  childId: number,
  body: Agents.ReassignBody,
): Promise<Agents.Reassigned> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tree/children/" + segment(childId) + "/reassign",
    { json: body },
  );
  return response.json<Agents.Reassigned>();
}

/** `DELETE /tree/children/:id`: a creator drops a child (auth `tree`). */
async function dropChild(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tree/children/" + segment(id),
    null,
  );
}

/** `POST /agents/member-left` at an organization (`S(auth, member-left)`): its walk starts. */
async function memberLeft(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Agents.MemberLeftBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/agents/member-left", {
    json: body,
  });
}

export {
  reassignAgent,
  restoreOwnedAgent,
  listListing,
  memberLeft,
  getTree,
  resolveAgent,
  getGrant,
  setGrant,
  createAcceptanceAgent,
  createAgent,
  agentTree,
  listAgents,
  revokeAccount,
  markAgentListed,
  narrowAgent,
  rechainAgent,
  replaceAgentTokens,
  restoreAgent,
  makePlaceholder,
  retireAgent,
  setCreator,
  addChild,
  startMaking,
  cancelMaking,
  dropChild,
};
