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
// refuses it where it opens the caller (refuseExportTokenElsewhere) on any route not a backup's. With
// no repositories it reaches none anyway; this stops what any credential may do for its person
// (messages, notifications, stars), which for a site administrator kept on a cron box matters.
import { HttpError } from "@githost/lib/http-error";
import type { Principal } from "@githost/lib/claims";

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

/** A repository as an export route names it: `owner/name`, or one segment, `owner%2Fname`. */
const REPO = String.raw`(?:[^/]+/[^/]+|[^/]+)`;

/**
 * What a backup sends (scripts/backup.ts's backupAll, as port-backup-auth listed it), by method and
 * path: the accounts, the sign-in settings, the repositories, organizations' people, and each
 * repository's export, which it starts (POST), reads and ends (DELETE). Never a restore or any other
 * write.
 */
const EXPORT_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/api\/admin\/export\/accounts\/?$/],
  ["GET", /^\/api\/admin\/accounts\/[^/]+\/?$/],
  ["GET", /^\/api\/v3\/admin\/accounts\/[^/]+\/plan\/?$/],
  ["GET", /^\/api\/admin\/signin\/?$/],
  ["GET", /^\/api\/admin\/repos\/?$/],
  ["GET", /^\/api\/orgs\/[^/]+\/(?:members|teams|teams\/[^/]+\/members)\/?$/],
  ["POST", new RegExp(String.raw`^/api/repos/${REPO}/export/?$`)],
  [
    "GET",
    new RegExp(
      String.raw`^/api/repos/${REPO}/export/[^/]+(?:/tables/[^/]+|/collaborators|/teams|/shut-out|/objects|/object)?/?$`,
    ),
  ],
  ["DELETE", new RegExp(String.raw`^/api/repos/${REPO}/export/[^/]+/?$`)],
];

/** Whether a backup reads `method path`: the only routes an `instance_export` token is taken on. */
function exportRoute(method: string, path: string): boolean {
  return EXPORT_ROUTES.some(([m, re]) => m === method && re.test(path));
}

/**
 * 403 for a token carrying `instance_export` on any route a backup doesn't read: where api opens the
 * caller (rest-ops callerOf, admin-ops adminCaller), before any route sees it. By the scope alone,
 * wider than exportTokenHolder, so one that isn't a good backup token is kept out too.
 */
function refuseExportTokenElsewhere(
  method: string,
  path: string,
  principal: Principal,
): void {
  const scope = principal.token?.scopes[INSTANCE_EXPORT];
  if (scope === undefined || exportRoute(method, path)) return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "This token reads the instance's export only",
  });
}

export {
  INSTANCE_EXPORT,
  exportRoute,
  exportTokenHolder,
  refuseExportTokenElsewhere,
};
