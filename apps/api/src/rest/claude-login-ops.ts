// The claude.ai sign-in an account's agents run on under Remote Control, over REST (docs/api/runners.md, "The
// Claude login under Remote Control"): a person's at `/api/v3/user/claude-login`, an organization's at
// `/api/v3/orgs/:org/claude-login`. Settings sets, sees and forgets it here too.
//
// auth's claude aspect decides who may (a site administrator who is the account, or an owner of its
// organization) and seals it to the engine at once (claude-login-ops.ts). It's never answered: GET says who set it
// and when, its generation, and which agent holds it now; PUT answers the same, never the login.
//
// Subrequests, past the caller's (CALLER_CALLS): an org's id from the directory (1), auth's route (1), and for GET
// and PUT the names of who set it and which agent holds it (1).
import * as ClaudeClient from "@githost/auth/claude-client";
import { namedByIds, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";
import { bodyOf, iso, resolve, type Owner } from "./runners-ops.ts";

/** Who set it and which agent holds it, by name: one directory batch. */
async function loginOut(
  call: RestCall,
  access: Parameters<typeof ClaudeClient.loginHolding>[0],
  ref: Parameters<typeof ClaudeClient.loginHolding>[1],
): Promise<Response> {
  const held = await ClaudeClient.loginHolding(access, ref);
  if (!held.kept) return json({ kept: false, holder: null });
  const named = await namedByIds(reads(call.env.directory), [
    held.setBy,
    ...(held.holder === null ? [] : [held.holder.agentId]),
  ]);
  return json({
    kept: true,
    set_by: named.accounts.get(held.setBy)?.login ?? null,
    set_at: iso(held.setAt),
    generation: held.generation,
    holder:
      held.holder === null
        ? null
        : {
            agent: named.agents.get(held.holder.agentId)?.login ?? null,
            until: iso(held.holder.until),
          },
  });
}

/**
 * @route GET /api/v3/user/claude-login
 * @route PUT /api/v3/user/claude-login
 * @route DELETE /api/v3/user/claude-login
 * @route GET /api/v3/orgs/:org/claude-login
 * @route PUT /api/v3/orgs/:org/claude-login
 * @route DELETE /api/v3/orgs/:org/claude-login
 */
async function claudeLoginRoute(
  call: RestCall,
  owner: Owner,
): Promise<Response> {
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
  if (method === "DELETE") {
    await ClaudeClient.forgetLogin(access, ref);
    return new Response(null, { status: 204 });
  }
  if (method === "PUT") {
    const { login } = await bodyOf(call.request);
    if (login === undefined || login === null)
      throw new HttpError({
        status: 422,
        type: "invalid",
        message:
          "login is required: Claude Code's .credentials.json, or its claudeAiOauth",
      });
    await ClaudeClient.setLogin(access, ref, { login });
  }
  return await loginOut(call, access, ref);
}

export { claudeLoginRoute };
