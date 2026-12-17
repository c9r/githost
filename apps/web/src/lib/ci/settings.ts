// A repository's Actions secrets and variables, and whether pull_request_target runs, for its
// settings page (pages/[owner]/[repo]/settings/actions.astro), on repo's CI client with the viewer's
// seal.
//
// Bounds, in subrequests: actionsSettings 2 (the secrets' names, a page of variables); pullTarget 1;
// variable 1; each write 1.
import * as CiClient from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";

/** Every secret a repository may keep (MAX_SECRETS), so one read lists them all. */
const SECRETS_LISTED = 100;
/** How many variables a page lists; a repository keeps at most 500. */
export const VARIABLES_LISTED = 100;

/** Secrets by name, never their values, and page `page` (from 1) of the variables. */
export async function actionsSettings(
  s: Services,
  repoId: number,
  page: number,
): Promise<{ secrets: Ci.Secrets; variables: Ci.Variables }> {
  const [secrets, variables] = await Promise.all([
    onRepo(s, "repo ci secrets", (a) =>
      CiClient.listSecrets(a, repoId, SECRETS_LISTED, 0),
    ),
    onRepo(s, "repo ci variables", (a) =>
      CiClient.listVariables(
        a,
        repoId,
        VARIABLES_LISTED,
        (page - 1) * VARIABLES_LISTED,
      ),
    ),
  ]);
  return { secrets, variables };
}

/** One variable, whole, for its form. 404 when there's none. */
export const variable = (
  s: Services,
  repoId: number,
  name: string,
): Promise<Ci.VariableVal> =>
  onRepo(s, "repo ci variable", (a) => CiClient.getVariable(a, repoId, name));

/** Set a secret, new or not. */
export async function saveSecret(
  s: Services,
  repoId: number,
  name: string,
  value: string,
): Promise<void> {
  await onRepo(s, "repo ci secret put", (a) =>
    CiClient.putSecret(a, repoId, name, { value }),
  );
}

export const deleteSecret = (
  s: Services,
  repoId: number,
  name: string,
): Promise<void> =>
  onRepo(s, "repo ci secret delete", (a) =>
    CiClient.deleteSecret(a, repoId, name),
  );

/** Make a variable (`was` undefined), or change the one named `was`, its name included. */
export const saveVariable = (
  s: Services,
  repoId: number,
  was: string | undefined,
  name: string,
  value: string,
): Promise<void> =>
  onRepo(s, "repo ci variable write", (a) =>
    CiClient.writeVariable(a, repoId, was, { name, value }),
  );

export const deleteVariable = (
  s: Services,
  repoId: number,
  name: string,
): Promise<void> =>
  onRepo(s, "repo ci variable delete", (a) =>
    CiClient.deleteVariable(a, repoId, name),
  );

/** Whether pull_request_target runs here, and which workflow files ask for it (an admin's read). */
export const pullTarget = (
  s: Services,
  repoId: number,
): Promise<Ci.PullTarget> =>
  onRepo(s, "repo ci pull target", (a) => CiClient.getPullTarget(a, repoId));

/** Allow pull_request_target, or stop allowing it. */
export async function setPullTarget(
  s: Services,
  repoId: number,
  allowed: boolean,
): Promise<void> {
  await onRepo(s, "repo ci pull target put", (a) =>
    CiClient.setPullTarget(a, repoId, { allowed }),
  );
}
