// The instance's scheduled backup, reading as a site administrator without holding a credential.
//
// Why: the scheduled backup runs scripts/backup.ts's backupAll in a Container, and a Container holds
// no credential (keys-lead's rule: no site administrator's token in a container, where whatever runs
// beside it could read it). The engine's egress for that Container replaces each request's
// Authorization with its own service claim instead, signed with the engine's SERVICE_KEYS:
//
//   { iss: "engine", sub: { kind: "service", purpose: "instance-export", anonymous: true },
//     aud: ["api"], exp: now + CLAIMS_MS }
//
// What it allows: exactly the requests a backup makes (EXPORT_READS), each served as it is for a
// site administrator and acting `for` one: the instance's first site administrator by login, from
// the directory, whom auth confirms is one (GET /service/site-admin) on every request. Every other
// request with this claim is 403, decided here before any route runs (service.ts calls exportReader
// first), so no route needs to know of it to refuse it. That list is what keeps it read-only: the
// POSTs each start a snapshot of a repository or a Project, and the DELETEs end it; nothing
// with it restores, grants, or changes an account.
//
// What's recorded: downstream, each call acts `for` that administrator: S(api, admin) to repo for the
// export, and to auth S(api, instance-export) for the four Account reads (a purpose of its own, which
// no other api call mints: rev-auth) or S(api, tree), so auth's and repo's records show the backup as that administrator's reads
// (docs/selfhost/backup.md, "Scheduled backups").
//
// githost/program#375's `instance_export: read` token, for an operator's backup run outside a
// Container, is held to this same allowlist (isExportRead) and served the same way, acting for the
// administrator who made it rather than the first one (export-token.ts exportTokenReader, called
// where adminCaller and callerOf open a credential).
//
// Subrequests: the CredentialLimiter under one fixed key (1), the directory for the administrator
// (1), auth's site-admin (1): CALLER_CALLS, as a credential's own. Remembered per request, so the
// route's own call to exportReader (adminCaller, callerOf) makes none.
import { checkSiteAdmin } from "@githost/auth/service-client";
import { reads, siteAdminsBetween } from "@githost/directory/read";
import { unb64url } from "@githost/lib/bytes";
import {
  importIssuerKeys,
  isSeal,
  openClaims,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { CREDENTIAL_PERIOD_S, chargeCredential } from "@githost/lib/shed";
import type { CallerRequest } from "../caller/caller-ops.ts";
import { bearerOf } from "../caller/caller.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

/** The engine's purpose for a scheduled backup's requests. */
const INSTANCE_EXPORT = "instance-export";

/** Who may state it, for what: the engine's egress, and nobody else. */
const ACCEPT = { iss: ["engine"], purpose: INSTANCE_EXPORT } as const;

/** The CredentialLimiter's key for every scheduled backup's request: one bucket for the instance's. */
const LIMIT_KEY = "instance-export";

/** A segment: anything but a slash (a name the route looks up, never passes on as a path). */
const NAME = "[^/]+";
/** A repository as backup.ts names it, `owner%2Fname`: never the owner form, whose `:repo` slot is another route's. */
const REPO = "[A-Za-z0-9_-][A-Za-z0-9._-]*%2[Ff][A-Za-z0-9_-][A-Za-z0-9._-]*";
/** An export's id or a table's name: no dot first, so never `.` or `..` in RepoService's URL. */
const ID = "[A-Za-z0-9_-][A-Za-z0-9._-]*";
const EXPORT = "/api/repos/" + REPO + "/export";
const PROJECT_EXPORT = "/api/admin/projects/[0-9]+/export";

/**
 * The requests a backup makes (scripts/backup.ts backupAll, exportAccounts, exportRepo), by method
 * and whole path; any query. Nothing else: not /restore, not a grant, not /api/v3/user.
 */
const EXPORT_READS: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/api\/admin\/export\/accounts$/],
  ["GET", new RegExp("^/api/admin/accounts/" + NAME + "$")],
  ["GET", new RegExp("^/api/v3/admin/accounts/" + NAME + "/plan$")],
  // An owner's agents holding all of its repositories (admin-agents-all.ts), as each holds it now.
  ["GET", new RegExp("^/api/admin/accounts/" + NAME + "/agents-all$")],
  ["GET", /^\/api\/admin\/signin$/],
  ["GET", /^\/api\/admin\/repos$/],
  ["GET", new RegExp("^/api/orgs/" + NAME + "/(members|teams)$")],
  ["GET", new RegExp("^/api/orgs/" + NAME + "/teams/" + NAME + "/members$")],
  ["POST", new RegExp("^" + EXPORT + "$")],
  ["GET", new RegExp("^" + EXPORT + "/" + ID + "$")],
  ["DELETE", new RegExp("^" + EXPORT + "/" + ID + "$")],
  ["GET", new RegExp("^" + EXPORT + "/" + ID + "/tables/" + ID + "$")],
  [
    "GET",
    new RegExp(
      "^" +
        EXPORT +
        "/" +
        ID +
        "/(objects|object|collaborators|teams|shut-out)$",
    ),
  ],
  // The repository's saved keys (program#364, backup.ts exportKeys): each box still sealed to the
  // instance's engine, so the backup can't open one; `users`, `used` and its Codespaces secrets (`secrets`) a page at a time.
  [
    "GET",
    new RegExp("^" + EXPORT + "/" + ID + "/keys/(keys|users|used|secrets)$"),
  ],
  // Every Project on the instance (admin/admin-projects.ts), by its id: its export, and nothing else of it.
  ["GET", /^\/api\/admin\/projects$/],
  ["POST", new RegExp("^" + PROJECT_EXPORT + "$")],
  ["GET", new RegExp("^" + PROJECT_EXPORT + "/" + ID + "$")],
  ["DELETE", new RegExp("^" + PROJECT_EXPORT + "/" + ID + "$")],
  ["GET", new RegExp("^" + PROJECT_EXPORT + "/" + ID + "/tables/" + ID + "$")],
  // The version the instance runs, recorded in the backup so the way back names it (backupAll).
  // Anyone may read it; listed so the backup's own seal isn't the one caller refused it.
  ["GET", /^\/api\/instance$/],
];

/** Whether `method` and `path` (the URL's pathname, as sent) are a request a backup makes. */
function isExportRead(method: string, path: string): boolean {
  return EXPORT_READS.some(([m, p]) => m === method && p.test(path));
}

/** The site administrator a scheduled backup's request acts for: no seal of theirs, their id. */
interface ExportCaller {
  readonly seal: undefined;
  readonly principal: { readonly id: number; readonly login: string };
  readonly instanceExport: true;
  /** A backup token's id (program#375, export-token.ts), whose exports are recorded; undefined for the scheduled backup. */
  readonly token: string | undefined;
}

/** What a route needs of a scheduled backup's request: who it acts for, and the request's own. */
interface ExportReader {
  readonly caller: ExportCaller;
  readonly req: CallerRequest;
}

interface ExportCall {
  readonly env: Bindings;
  readonly request: Request;
}

/**
 * Whether `token`'s payload, unverified, names this purpose: only what decides whether to open it
 * here or leave it to the job path (rest-ops.ts). Nothing in it is trusted until getAuthClaims.
 */
function namesInstanceExport(token: string): boolean {
  const body = unb64url(token.split(".")[1] ?? "");
  if (body === undefined) return false;
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(body));
    const sub: unknown =
      typeof payload === "object" && payload !== null
        ? Reflect.get(payload, "sub")
        : undefined;
    return (
      typeof sub === "object" &&
      sub !== null &&
      Reflect.get(sub, "purpose") === INSTANCE_EXPORT
    );
  } catch {
    return false;
  }
}

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** Opened, checked and resolved: what exportReader remembers for the request. */
async function readerOf(
  call: ExportCall,
  credential: string,
): Promise<ExportReader> {
  const { env, request } = call;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  // 401 for one that doesn't open (forged, expired), 403 for another issuer's.
  const opened = await openClaims(credential, {
    keys,
    self: "api",
    now: Date.now(),
  });
  const claims = requireService(opened, ACCEPT);
  if (claims.acting.kind !== "anonymous")
    throw forbidden("A scheduled backup's claim acts for no one");
  const path = new URL(request.url).pathname;
  if (!isExportRead(request.method, path))
    throw forbidden("outside a scheduled backup's reads");
  const ip = request.headers.get("cf-connecting-ip");
  const req: CallerRequest = {
    ip,
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    meter: null,
    now: Date.now(),
  };
  if (!(await chargeCredential(env.CredentialLimiter, LIMIT_KEY)))
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "API rate limit exceeded",
      retryAfter: CREDENTIAL_PERIOD_S,
    });
  const [admin] = await siteAdminsBetween(reads(env.directory), "", null, 1);
  if (admin === undefined)
    throw new HttpError({
      status: 409,
      type: "no-site-admin",
      message:
        "The instance has no site administrator for its scheduled backup to read as: make one",
    });
  // The directory's flag is a display copy: auth's Account row says (403 when it isn't one).
  try {
    await checkSiteAdmin({
      AuthService: env.AuthService,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "for", id: admin.id },
          rid: req.rid,
        },
        req.now,
      ),
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 403)
      throw new HttpError({
        status: 503,
        type: "no-site-admin",
        message:
          "The directory's first site administrator, " +
          admin.login +
          ", isn't one at auth yet; retry shortly",
        retryAfter: CREDENTIAL_PERIOD_S,
      });
    throw error;
  }
  return {
    caller: {
      seal: undefined,
      principal: { id: admin.id, login: admin.login },
      instanceExport: true,
      token: undefined,
    },
    req,
  };
}

const readers = new WeakMap<Request, Promise<ExportReader>>();

/**
 * The scheduled backup's reader for `call`, or undefined for any request whose bearer isn't a claim
 * for this purpose (a credential's, a job's, none: each goes its own way). For one that is: 401 when
 * it doesn't open, 403 when it isn't the engine's, acts for someone, or asks for anything outside
 * EXPORT_READS; 429 over the limit; 409 with no site administrator, 503 when auth doesn't confirm
 * the directory's. Once per request: a second call answers the first's.
 */
async function exportReader(
  call: ExportCall,
): Promise<ExportReader | undefined> {
  const credential = bearerOf(call.request.headers.get("authorization"));
  if (
    credential === undefined ||
    !isSeal(credential) ||
    !namesInstanceExport(credential)
  )
    return undefined;
  let reader = readers.get(call.request);
  if (reader === undefined) {
    reader = readerOf(call, credential);
    readers.set(call.request, reader);
  }
  return await reader;
}

/** Whether `caller` is a scheduled backup's, which holds no seal to act on. */
function isExportCaller(caller: {
  readonly seal: string | undefined;
}): caller is ExportCaller {
  return "instanceExport" in caller && caller.instanceExport === true;
}

/**
 * `caller`'s own seal, for a call made on it: a write, or a read that an administrator's id doesn't
 * open. A scheduled backup's has none, and EXPORT_READS never routes it here: 403 if one ever does.
 */
function ownSeal(caller: { readonly seal: string | undefined }): string {
  if (caller.seal === undefined)
    throw forbidden("outside a scheduled backup's reads");
  return caller.seal;
}

export type { ExportCaller, ExportReader };
export {
  EXPORT_READS,
  INSTANCE_EXPORT,
  exportReader,
  isExportCaller,
  isExportRead,
  ownSeal,
};
