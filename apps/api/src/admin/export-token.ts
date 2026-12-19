// A backup job's token (program#375): a fine-grained token whose one permission is
// `instance_export: read`, which a self-hoster's cron job, or an off-site copy, holds in place of a site
// administrator's whole power. auth makes one only for a site administrator, for themselves, signed
// in, with an end, no repositories and no other permission (credential-ops requireInstanceExportMaker).
//
// This module recognizes one and keeps it to the export. exportReader (instance-export.ts) is the one
// place it's taken: on the routes a backup reads, it asks auth again whether the token's person is a
// site administrator now (checkSiteAdmin) and acts for them, so a demoted administrator's token reads
// nothing more. Everywhere else it's refused outright, by construction rather than by each route's
// own check (rev-auth): auth seals it for api alone, so mcp, git and the rest never take it, and api
// refuses it where it opens the caller (exportTokenReader) on any route not a backup's. With
// no repositories it reaches none anyway; this stops what any credential may do for its person
// (messages, notifications, stars), which for a site administrator kept on a cron box matters.
import type { ExportedByToken } from "@githost/auth/credential";
import { recordTokenExport } from "@githost/auth/credential-client";
import { checkSiteAdmin } from "@githost/auth/service-client";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { isExportRead } from "./instance-export.ts";

/** The permission a backup job's token carries, by its wire name. */
const INSTANCE_EXPORT = "instance_export";

/**
 * The administrator an `instance_export` token was made by and for, or undefined for any other
 * principal. What it takes beyond the permission is what auth already made sure of, checked again here
 * so a seal that somehow lacked it is never read as one: a person's token, made signed in by its
 * person (`madeSignedIn`), with an end. Whether its person is a site administrator now is the
 * caller's to ask auth, since a seal never says.
 */
function exportTokenHolder(principal: Principal): number | undefined {
  const { token, credential } = principal;
  if (
    principal.kind !== "user" ||
    token === null ||
    token.scopes[INSTANCE_EXPORT] !== "read" ||
    token.expiresAt === null ||
    credential.kind !== "token" ||
    credential.id !== token.id ||
    credential.madeSignedIn !== true
  )
    return undefined;
  return principal.id;
}

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/**
 * A token carrying `instance_export`, as the site administrator who made it, on one of a backup's
 * reads (instance-export.ts EXPORT_READS, the scheduled backup's own list): auth's word that they
 * are an administrator now (1 call), then the request is served as the scheduled backup's is, acting
 * for them with no seal. Undefined for any other principal, which goes its own way. 403 for such a
 * token anywhere else, for one exportTokenHolder doesn't take (by the scope alone, so a token that
 * isn't a good backup token is kept out too), and for one whose person is no longer an administrator.
 * Called where api opens the caller (rest-ops callerOf, admin-ops adminCaller), before any route
 * sees it.
 */
async function exportTokenReader(
  env: Bindings,
  principal: Principal,
  req: { readonly rid: string; readonly now: number },
  request: Request,
): Promise<BackupHolder | undefined> {
  const { token } = principal;
  if (token === null || token.scopes[INSTANCE_EXPORT] === undefined)
    return undefined;
  const admin = exportTokenHolder(principal);
  if (
    admin === undefined ||
    !isExportRead(request.method, new URL(request.url).pathname)
  )
    throw forbidden("This token reads the instance's export only");
  try {
    await checkSiteAdmin({
      AuthService: env.AuthService,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "for", id: admin },
          rid: req.rid,
        },
        req.now,
      ),
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 403)
      throw forbidden(
        "This token's maker is no longer a site administrator, so it reads nothing",
      );
    throw error;
  }
  return { id: admin, login: principal.login, token: token.id };
}

/** Who a backup token reads as: its administrator, and the token, by id. */
interface BackupHolder {
  readonly id: number;
  readonly login: string;
  readonly token: string;
}

/**
 * Record an export a backup token started, in its administrator's audit log through that token
 * (auth's POST /tokens/:tokenId/exported, on S(api, instance-export) acting for them): the
 * repository or the Project by id, or a null repository for the accounts. 1 subrequest, on the routes
 * that start one.
 */
async function recordBackupExport(
  env: Bindings,
  backup: { readonly adminId: number; readonly token: string },
  what: ExportedByToken,
  req: { readonly rid: string; readonly now: number },
): Promise<void> {
  await recordTokenExport(
    {
      AccountDomain: env.AccountDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "instance-export",
          acting: { kind: "for", id: backup.adminId },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { accountId: backup.adminId },
    backup.token,
    what,
  );
}

export type { BackupHolder };
export {
  INSTANCE_EXPORT,
  exportTokenHolder,
  exportTokenReader,
  recordBackupExport,
};
