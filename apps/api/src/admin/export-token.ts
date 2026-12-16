// A backup job's token (program#375): a fine-grained token whose one permission is
// `instance_export: read`, which a self-hoster's cron job, or an off-site copy, holds in place of a site
// administrator's whole power. auth makes one only for a site administrator, for themselves, signed
// in, with an end, no repositories and no other permission (credential-ops requireInstanceExportMaker).
//
// This module only recognizes one. exportReader (instance-export.ts) is the one place it's taken: on
// the routes a backup reads, it asks auth again whether the token's person is a site administrator now
// (checkSiteAdmin) and acts for them, so a demoted administrator's token reads nothing more. Every
// other route sees a fine-grained token that reaches no repository.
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

export { INSTANCE_EXPORT, exportTokenHolder };
