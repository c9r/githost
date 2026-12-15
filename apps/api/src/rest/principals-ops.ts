// Making people, organizations and agents over REST (program design/api.md: the gateway's legacy
// /api/principals isn't ported; these replace it):
// - `POST /api/v3/admin/users {login, name?}` and `POST /api/v3/admin/organizations {login,
//   profile_name?, admin?}`: GitHub Enterprise's site-administrator routes, onto auth's
//   POST /service/accounts with S(api, create) on the caller's seal. auth decides: a person only
//   for a site administrator, an organization for any person, who becomes its first owner.
// - `POST /api/v3/user/agents` and `POST /api/v3/orgs/:org/agents {name, display_name?}`: an owned
//   agent, made by its owner's Account object on the caller's seal, its token answered once.
//   GitHub has no agents; these are ours.
// - `POST /api/v3/agents/:owner/:name/revoke` and `/restore`: at the agent's Account object, on the
//   caller's seal; a restore answers a new token, once.
//
// Subrequests: the caller (CALLER_CALLS), then at most 3 (routes.ts has each).
import {
  createAgent,
  resolveAgent,
  restoreAgent,
  revokeAccount,
} from "@githost/auth/agents-client";
import { registerAccount } from "@githost/auth/service-client";
import { accountByLogin, reads } from "@githost/directory/read";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "./rest-http.ts";
import {
  WRITE_METER,
  bodyOf,
  callerOf,
  originOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The caller, who must have a credential: 401 for a stranger. */
async function signedIn(
  call: RestCall,
): Promise<RestCaller & { readonly seal: string }> {
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { ...caller, seal: caller.seal };
}

/** A string field, or undefined when absent; 422 for any other type. */
function optionalText(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

function requiredText(body: Record<string, unknown>, key: string): string {
  const v = optionalText(body, key);
  if (v === undefined || v === "") throw invalid(key + " is required");
  return v;
}

/** auth's service scope with S(api, create) on the caller's seal. */
async function createAccess(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
) {
  return {
    AuthService: call.env.AuthService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "create",
        acting: { kind: "on", seal: caller.seal },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** @route POST /api/v3/admin/users */
async function postAdminUser(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "name") ?? "";
  const caller = await signedIn(call);
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "User",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "User",
    }),
    201,
  );
}

/** @route POST /api/v3/admin/organizations */
async function postAdminOrganization(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "profile_name") ?? "";
  const admin = optionalText(body, "admin");
  const caller = await signedIn(call);
  // auth makes the caller the first owner; naming anyone else would be a promise it can't keep.
  if (
    admin !== undefined &&
    admin.toLowerCase() !== (caller.principal?.login ?? "").toLowerCase()
  )
    throw invalid("admin must be you: the caller becomes the first owner");
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "Organization",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "Organization",
    }),
    201,
  );
}

/** An owned agent as these routes answer it, with its token when one was just made. */
function agentAnswer(
  call: RestCall,
  agent: { accountId: number; login: string; name: string; revoked: boolean },
  token: string | undefined,
) {
  return {
    ...simpleUser(originOf(call.env, call.url), {
      id: agent.accountId,
      login: agent.login,
      type: "Bot",
    }),
    name: agent.name,
    revoked: agent.revoked,
    ...(token === undefined ? {} : { token }),
  };
}

/**
 * @route POST /api/v3/user/agents
 * @route POST /api/v3/orgs/:org/agents
 * `org` undefined: the caller's own.
 */
async function postAgent(
  call: RestCall,
  org: string | undefined,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const name = requiredText(body, "name");
  const displayName = optionalText(body, "display_name") ?? null;
  const caller = await signedIn(call);
  let ownerId = caller.principal?.id ?? 0;
  if (org !== undefined) {
    const o = await accountByLogin(reads(call.env.directory), org);
    if (o?.type !== "Organization") throw notFound();
    ownerId = o.id;
  }
  const made = await createAgent(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: ownerId },
    { name, displayName, budget: null, grant: null },
  );
  return json(agentAnswer(call, made.agent, made.token.token), 201);
}

/**
 * @route POST /api/v3/agents/:owner/:name/revoke
 * @route POST /api/v3/agents/:owner/:name/restore
 */
async function postAgentState(
  call: RestCall,
  owner: string,
  name: string,
  act: "revoke" | "restore",
): Promise<Response> {
  const caller = await signedIn(call);
  const o = await accountByLogin(reads(call.env.directory), owner);
  if (o === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const key = await resolveAgent(access, { accountId: o.id }, name);
  const ref = { accountId: key.accountId };
  if (act === "revoke") {
    await revokeAccount(access, ref);
    return json(agentAnswer(call, { ...key, revoked: true }, undefined));
  }
  const restored = await restoreAgent(access, ref);
  return json(
    agentAnswer(call, { ...key, revoked: false }, restored.token.token),
  );
}

export { postAdminOrganization, postAdminUser, postAgent, postAgentState };
