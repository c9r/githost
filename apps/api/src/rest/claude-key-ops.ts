// The Claude key an account's agents run on in githost's containers, over REST (docs/api/runners.md,
// "A Claude key"): a person's at `/api/v3/user/claude-key`, an organization's at
// `/api/v3/orgs/:org/claude-key`. Settings gives, sees and removes it here too.
//
// auth's claude aspect decides who may and seals the key (claude-ops.ts). It's never answered: GET says
// only that there is one, who gave it and when, and `containers`, whether this githost runs agents in its
// own containers at all (auth's AGENT_CONTAINERS): with it false, a key is refused (501).
//
// Subrequests, past the caller's (CALLER_CALLS): an org's id from the directory (1), auth's route (1),
// and for GET and PUT the giver's name (1).
import * as ClaudeClient from "@githost/auth/claude-client";
import type * as Claude from "@githost/auth/claude";
import { namedByIds, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";
import { bodyOf, iso, resolve, type Owner } from "./runners-ops.ts";

async function keyOut(
  call: RestCall,
  answer: Claude.KeyAnswer,
): Promise<Response> {
  const { key, containers, tokens } = answer;
  if (key === null) return json({ key: null, containers, tokens });
  const named = await namedByIds(reads(call.env.directory), [key.addedBy]);
  return json({
    key: {
      kind: key.kind,
      added_by: named.accounts.get(key.addedBy)?.login ?? null,
      added_at: iso(key.addedAt),
    },
    containers,
    tokens,
  });
}

/**
 * @route GET /api/v3/user/claude-key
 * @route PUT /api/v3/user/claude-key
 * @route DELETE /api/v3/user/claude-key
 * @route GET /api/v3/orgs/:org/claude-key
 * @route PUT /api/v3/orgs/:org/claude-key
 * @route DELETE /api/v3/orgs/:org/claude-key
 */
async function claudeKeyRoute(call: RestCall, owner: Owner): Promise<Response> {
  const { method } = call.request;
  if (method !== "GET" && method !== "PUT" && method !== "DELETE")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method Not Allowed",
    });
  const o = await resolve(call, owner, method !== "GET");
  const access = { AccountDomain: call.env.AccountDomain, token: o.seal };
  const ref = { accountId: o.accountId };
  if (method === "GET")
    return await keyOut(call, await ClaudeClient.getKey(access, ref));
  if (method === "DELETE") {
    await ClaudeClient.removeKey(access, ref);
    return new Response(null, { status: 204 });
  }
  const { key } = await bodyOf(call.request);
  if (typeof key !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "key is required: an Anthropic API key",
    });
  return await keyOut(call, await ClaudeClient.putKey(access, ref, { key }));
}

export { claudeKeyRoute };
