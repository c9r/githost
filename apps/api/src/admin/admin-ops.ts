// An administrator's sign-in links (the gateway's signin/api.ts):
// - `POST /api/admin/signin/links {login, hours?}` → 201 `{login, url, expiresAt}`: a one-time
//   sign-in link for an existing person, replacing any they had;
// - `DELETE /api/admin/signin/links/<login>` → 204: revoke it (404 when they have none).
// Both map onto auth's `/service/signin/links` routes. The caller authenticates once (caller-ops.ts:
// the shed, the seal cache, auth's verify); auth's route takes S(api, admin) acting `for` the
// caller's account id, asks that account whether it's a site administrator, and answers 403 when it
// isn't. api only refuses before asking what can't be an administrator's own full credential: an
// agent, a connector (an OAuth client acting for a person) or a fine-grained token.
//
// The instance's scheduled backup is a site administrator here too, for its reads only, on the
// engine's claim rather than a credential (instance-export.ts): adminCaller and siteAdmin answer it
// as the administrator it acts for, with no seal of theirs.
//
// Subrequests: the limiter (1, or 2 when a cached seal no longer opens), auth's verify on a cache
// miss (≤1), auth's route (1).
import { recordCredential } from "../rest/credential-http.ts";
import { recordRate, refuseRate } from "../rest/rate-http.ts";
import {
  checkSiteAdmin,
  createSignInLink,
  deleteSignInLink,
} from "@githost/auth/service-client";
import type { SignInLink } from "@githost/auth/service";
import { HttpError } from "@githost/lib/http-error";
import type { Meter } from "@githost/lib/ratelimit";
import { authenticate, type CallerRequest } from "../caller/caller-ops.ts";
import { bearerOf, type Caller } from "../caller/caller.ts";
import { ANON_PERIOD_S, chargeAddress } from "@githost/lib/shed";
import { exportTokenReader } from "./export-token.ts";
import { isRestoreCaller, restoreWriter } from "./instance-restore.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import {
  exportReader,
  isExportCaller,
  ownSeal,
  type ExportCaller,
} from "./instance-export.ts";

/** How long a sign-in link lasts unless the administrator says: a day (the gateway's, and auth's). */
const LINK_HOURS = 24;
/** The longest: a week. */
const MAX_LINK_HOURS = 7 * 24;
/** The longest login asked for (the gateway's). */
const MAX_LOGIN = 100;

/** What an administrator's call needs: the bindings and the request. */
interface AdminCall {
  readonly env: Bindings;
  readonly request: Request;
}

/** Who an administrator's call is: a person on their credential, or the scheduled backup acting for one. */
interface AdminWho {
  readonly caller: Caller | ExportCaller;
  readonly req: CallerRequest;
}

/**
 * What auth's meter charges a verify for an administrator's call: a write counts against the
 * secondary limit on writes, as GitHub's does, and a read (GET, HEAD) doesn't, so an operator
 * watching reclaim's state isn't refused their next write.
 */
const ADMIN_METER: Meter = {
  resource: "core",
  cost: 1,
  write: true,
  conditional: false,
};
const ADMIN_READ_METER: Meter = { ...ADMIN_METER, write: false };

const unauthenticated = (): never => {
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });
};

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/**
 * Who is calling, a person on their own full credential: 401 for no credential or a refused one,
 * 429 when shed, 403 for an agent, a connector or a fine-grained token. Or the scheduled backup, as
 * the site administrator it acts for (instance-export.ts), on one of its reads.
 */
async function adminCaller(call: AdminCall): Promise<AdminWho> {
  const reader = await exportReader(call);
  if (reader !== undefined) return reader;
  // A restore's request, as the administrator who started it (instance-restore.ts).
  const writer = await restoreWriter(call);
  if (writer !== undefined) return writer;
  const { env, request } = call;
  const ip = request.headers.get("cf-connecting-ip");
  const credential = bearerOf(request.headers.get("authorization"));
  if (credential === undefined) {
    // No credential is one that hasn't verified: the address is charged.
    if (!(await chargeAddress(env.AnonLimiter, ip)))
      throw new HttpError({
        status: 429,
        type: "rate-limited",
        message: "API rate limit exceeded",
        retryAfter: ANON_PERIOD_S,
      });
    return unauthenticated();
  }
  const req: CallerRequest = {
    ip,
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    meter:
      request.method === "GET" || request.method === "HEAD"
        ? ADMIN_READ_METER
        : ADMIN_METER,
    now: Date.now(),
  };
  const who = await authenticate(env, credential, req);
  if (who.kind === "refused")
    throw new HttpError({
      status: 401,
      type: "bad_credentials",
      message: who.message,
    });
  if (who.kind === "limited")
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "API rate limit exceeded",
      retryAfter: who.retryAfter,
    });
  if (who.kind === "over")
    refuseRate(
      request,
      {
        kind: "account",
        id: who.principal?.id,
        login: who.principal?.login,
        owner: who.principal?.owner,
      },
      who.rate,
    );
  recordCredential(request, who.caller.principal);
  const backup = await exportTokenReader(
    env,
    who.caller.principal,
    req,
    request,
  );
  if (who.caller.rate !== null)
    recordRate(
      request,
      {
        kind: "account",
        id: who.caller.principal.id,
        login: who.caller.principal.login,
        owner: who.caller.principal.owner,
      },
      who.caller.rate,
    );
  // A backup's token (#375): read as the scheduled backup is, for the administrator who made it.
  if (backup !== undefined)
    return {
      caller: {
        seal: undefined,
        principal: { id: backup.id, login: backup.login },
        instanceExport: true,
        token: backup.token,
      },
      req,
    };
  const { principal } = who.caller;
  if (principal.kind !== "user" || principal.token !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must be a site administrator",
    });
  return { caller: who.caller, req };
}

/** S(api, admin) for auth, acting for the caller's account (or the administrator a backup acts for). */
async function adminAccess(
  env: Bindings,
  caller: { readonly principal: { readonly id: number } },
  req: { readonly rid: string; readonly now: number },
): Promise<{
  readonly AuthService: Bindings["AuthService"];
  readonly token: string;
}> {
  return {
    AuthService: env.AuthService,
    token: await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "admin",
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    ),
  };
}

/**
 * A site administrator's call: who is calling (adminCaller: a person on their own full credential),
 * then auth's word that they are an administrator (GET /service/site-admin: 403 when not). For an
 * administrator's route another Worker serves, which takes api's purpose seal on this check's
 * strength. One auth call, after the caller's own. The scheduled backup's administrator was
 * confirmed already (exportReader), so it isn't asked again.
 */
async function siteAdmin(call: AdminCall): Promise<AdminWho> {
  const who = await adminCaller(call);
  if (isExportCaller(who.caller) || isRestoreCaller(who.caller)) return who;
  await checkSiteAdmin(await adminAccess(call.env, who.caller, who.req));
  return who;
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{login, hours?}`, checked as the gateway did: 400 for anything else. */
async function readLinkBody(
  request: Request,
): Promise<{ readonly login: string; readonly hours: number }> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const login = v["login"];
  if (typeof login !== "string" || login.length > MAX_LOGIN)
    return badRequest("login must be a string");
  const hours = v["hours"];
  if (hours === undefined) return { login, hours: LINK_HOURS };
  if (
    typeof hours !== "number" ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > MAX_LINK_HOURS
  )
    return badRequest(
      "hours must be a whole number from 1 to " + String(MAX_LINK_HOURS),
    );
  return { login, hours };
}

/**
 * @route POST /api/admin/signin/links
 */
async function postSignInLink(call: AdminCall): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const body = await readLinkBody(call.request);
  // On the caller's own seal, not for their id: only the seal says they signed in, which auth asks.
  const link: SignInLink = await createSignInLink(
    {
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "on", seal: ownSeal(caller) },
          rid: req.rid,
        },
        req.now,
      ),
    },
    body,
  );
  return new Response(JSON.stringify(link), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * @route DELETE /api/admin/signin/links/:login
 */
async function deleteSignInLinkOf(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  await deleteSignInLink(await adminAccess(call.env, caller, req), login);
  return new Response(null, { status: 204 });
}

export type { AdminCall, AdminWho };
export {
  adminAccess,
  adminCaller,
  deleteSignInLinkOf,
  postSignInLink,
  siteAdmin,
};
