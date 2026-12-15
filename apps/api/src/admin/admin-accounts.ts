// A site administrator restores an account's pieces from a backup, at main's paths (scripts/backup.ts;
// program tests/parity/backup.ts B-21):
//
//   POST /api/admin/accounts/:login/identities {provider, issuer, subject, email?, createdAt?, lastUsedAt?}
//     → 201 {provider, subject, status: "linked"}, or 200 with status "already"
//
// A restored identity is a way into the person's account: whoever holds it at the provider signs in
// as them. So only a site administrator may link one, as on main. api refuses on sight what can't be
// one's own full credential (adminCaller: an agent, a connector, a fine-grained token: stricter than
// main, which took an administrator's fine-grained token too), and auth asks the caller's own Account
// whether they administer before it writes. The body is checked here first, with main's 400s, so a
// malformed one costs auth nothing.
//
// Subrequests: the caller's (CALLER_CALLS), auth's route (1), which makes three of its own: the
// administrator check, the person by login, the identity in signin.
//
//   DELETE /api/principals/:name/token → 204   (B-24)
//
// A site administrator revokes an account and the agents it made (main's revokeTree; backup.ts
// restores an account that was revoked so). Administrators only, as main: siteAdmin asks auth first,
// since the Account's own POST /revoke also admits an agent's owner. The name is a person's login or
// an agent's `owner/name` (one segment, `owner%2Fname`), read from the directory's primary, as
// backup.ts made it just before; 404 for no such live account. Then the Account's POST /revoke on
// the caller's seal, where the Account asks the caller's own Account once more and marks the revoke
// an administrator's, which only an administrator undoes. Subrequests: the caller's
// (CALLER_CALLS), auth's site-admin (1), the directory (1), the Account (1).
import { revokeAccount } from "@githost/auth/agents-client";
import { restoreIdentity } from "@githost/auth/service-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
  reads,
} from "@githost/directory/read";
import type { IdentityRestoreBody } from "@githost/auth/service";
import { HttpError } from "@githost/lib/http-error";
import {
  adminAccess,
  adminCaller,
  siteAdmin,
  type AdminCall,
} from "./admin-ops.ts";

/** The sign-in providers an identity may be from: auth's. */
const PROVIDERS = ["github", "google", "oidc"] as const;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A string within `max` characters, never empty (main's `str`). */
function text(v: unknown, what: string, max: number): string {
  return typeof v === "string" && v !== "" && v.length <= max
    ? v
    : badRequest(what + " must be a string of at most " + String(max));
}

/** Milliseconds since 1970, or undefined when absent (main's). */
function time(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : badRequest(what + " must be milliseconds since 1970");
}

/** The email, trimmed and lowercased, or null; auth checks its domain. */
function email(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  const at = s.lastIndexOf("@");
  return at > 0 && at < s.length - 1 && s.length <= 254
    ? s
    : badRequest("not an email address");
}

async function readIdentity(request: Request): Promise<IdentityRestoreBody> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const provider = PROVIDERS.find((p) => p === v["provider"]);
  if (provider === undefined)
    return badRequest("provider must be one of " + PROVIDERS.join(", "));
  return {
    provider,
    issuer: text(v["issuer"], "issuer", 500),
    subject: text(v["subject"], "subject", 255),
    email: email(v["email"]),
    createdAt: time(v["createdAt"], "createdAt"),
    lastUsedAt: time(v["lastUsedAt"], "lastUsedAt"),
  };
}

/**
 * @route POST /api/admin/accounts/:login/identities
 */
async function postAccountIdentity(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const body = await readIdentity(call.request);
  const made = await restoreIdentity(
    await adminAccess(call.env, caller, req),
    login,
    body,
  );
  return new Response(JSON.stringify(made), {
    status: made.status === "linked" ? 201 : 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** The longest name asked for: an agent's `owner/name` (main's 100 for each). */
const MAX_NAME = 201;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A live account's id by a person's login or an agent's `owner/name`: one primary read. */
async function liveAccountId(call: AdminCall, name: string): Promise<number> {
  if (name === "" || name.length > MAX_NAME) return notFound();
  const isAgent = name.includes("/");
  const [accounts, agents] = await primary(reads(call.env.directory), [
    accountsByLoginsQuery(isAgent ? [] : [name]),
    agentsByLoginsQuery(isAgent ? [name] : []),
  ] as const);
  const account = accounts[0];
  if (account !== undefined && account.retired_at === null) return account.id;
  return agents[0]?.id ?? notFound();
}

/**
 * @route DELETE /api/principals/:name/token
 */
async function deletePrincipalToken(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const { caller } = await siteAdmin(call);
  const accountId = await liveAccountId(call, name);
  await revokeAccount(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId },
  );
  return new Response(null, { status: 204 });
}

export { deletePrincipalToken, postAccountIdentity };
