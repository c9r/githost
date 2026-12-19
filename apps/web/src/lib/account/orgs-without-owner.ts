// Organizations nobody can run: those with no owner whose account still works. A site administrator
// lists them and names an owner. Who may is auth's word each time (the page's `me.admin` only
// decides whether its link shows), and whether an organization has an owner who can act is its
// Tenant's, which refuses to name another where one can.
//
// Bounds, in subrequests: orgsWithoutOwner 2 (auth, the directory); nameOwner 3 (auth, the directory,
// the Tenant).
import * as ServiceClient from "@githost/auth/service-client";
import {
  orgsWithoutOwner as listed,
  type OrgsWithoutOwner,
} from "@githost/directory/org-owners";
import { accountsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** Organizations a page. */
const PAGE = 50;

/** auth's word that the viewer is a site administrator; its 403 throws. */
async function requireAdmin(s: Services): Promise<void> {
  s.budget.spend("auth site admin");
  await ServiceClient.checkSiteAdmin({
    AuthService: (await s.env()).AuthService,
    token: await s.claim("auth", "admin"),
  });
}

/** A page of them, newest first, with ids before `before` (null: from the newest). */
export async function orgsWithoutOwner(
  s: Services,
  before: string | null,
): Promise<OrgsWithoutOwner> {
  await requireAdmin(s);
  s.budget.spend("directory organizations without an owner");
  return await listed(
    await s.directory(),
    before === null ? null : Number(before),
    PAGE,
  );
}

/** What naming an owner came to: done, or why not, in words for the page. */
export type Named =
  | { readonly ok: true; readonly org: string; readonly owner: string }
  | { readonly ok: false; readonly why: string };

/** Make the person `login` an owner of the organization `orgLogin`, which has none who can act. */
export async function nameOwner(
  s: Services,
  orgLogin: string,
  login: string,
): Promise<Named> {
  await requireAdmin(s);
  s.budget.spend("directory accounts by login");
  const found = await accountsByLogins(await s.directory(), [orgLogin, login]);
  const org = found.get(orgLogin.toLowerCase());
  const person = found.get(login.toLowerCase());
  if (org === undefined || org.type !== "Organization")
    return { ok: false, why: `There's no organization ${orgLogin}.` };
  if (person === undefined || person.type !== "User")
    return {
      ok: false,
      why: `There's no person here called ${login}. An owner is a person, not an agent or an organization.`,
    };
  s.budget.spend("tenant name owner");
  try {
    await TenantClient.nameOwner(
      {
        TenantDomain: (await s.env()).TenantDomain,
        token: await s.claim("repo", "admin"),
      },
      { tenantId: org.id },
      person.id,
    );
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.type === "has-owner")
      return {
        ok: false,
        why: `${org.login} has an owner who can sign in, so it's theirs to run. Nothing changed.`,
      };
    if (e.type === "owners-changed")
      return {
        ok: false,
        why: `${org.login}'s owners changed just now. If it's still listed, try again.`,
      };
    if (e.type === "not-a-user")
      return {
        ok: false,
        why: `${person.login}'s account is revoked, so they couldn't run ${org.login} either. Choose someone who can sign in.`,
      };
    throw e;
  }
  return { ok: true, org: org.login, owner: person.login };
}
