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
import { restoreIdentity } from "@githost/auth/service-client";
import type { IdentityRestoreBody } from "@githost/auth/service";
import { HttpError } from "@githost/lib/http-error";
import { adminAccess, adminCaller, type AdminCall } from "./admin-ops.ts";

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

export { postAccountIdentity };
