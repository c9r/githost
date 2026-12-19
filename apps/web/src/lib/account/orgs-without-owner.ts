// Organizations nobody can run: those with no owner whose account still works. A site administrator
// lists them and names an owner. Who may is auth's word each time (the page's `me.admin` only
// decides whether its link shows), and whether an organization has an owner who can act is its
// Tenant's, which refuses to name another where one can.
//
// The directory's copy of who owns what is told by each Tenant when it wakes, and one nobody uses may
// not wake by itself, which is the kind this looks for. So while some haven't told, each look asks a few.
//
// A person's page warns before an administrator revokes them (githost/githost#295): which organizations
// they own alone, read the same way, and the revoke's own answer names those it left with none.
//
// Bounds, in subrequests: orgsWithoutOwner and ownsAlone 2 (auth, the directory), and while some haven't
// told, 2 + ASKED more (which they are, those few, the list again); nameOwner 3 (auth, the directory, the
// Tenant); revokePerson 3 (the directory, the caller's seal, the person's Account).
import * as ServiceClient from "@githost/auth/service-client";
import {
  orgsUntold,
  orgsWithoutOwner as listed,
  ownedAlone,
  type OrgsWithoutOwner,
} from "@githost/directory/org-owners";
import * as AgentsClient from "@githost/auth/agents-client";
import { accountByLogin, accountsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** Organizations a page. */
const PAGE = 50;
/** How many Tenants one look asks to tell their owners. */
const ASKED = 4;

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** auth's word that the viewer is a site administrator; its 403 throws. */
async function requireAdmin(s: Services): Promise<void> {
  s.budget.spend("auth site admin");
  await ServiceClient.checkSiteAdmin({
    AuthService: (await s.env()).AuthService,
    token: await s.claim("auth", "admin"),
  });
}

/** `read`'s answer, after asking a few of the organizations that haven't told their owners, if any. */
async function settled(
  s: Services,
  read: () => Promise<OrgsWithoutOwner>,
): Promise<OrgsWithoutOwner> {
  const first = await read();
  if (first.complete) return first;
  s.budget.spend("directory organizations that haven't told");
  const untold = await orgsUntold(await s.directory(), ASKED);
  const tenant = {
    TenantDomain: (await s.env()).TenantDomain,
    token: await s.claim("repo", "admin"),
  };
  const told = await Promise.allSettled(
    untold.map((tenantId) => {
      s.budget.spend("tenant tell owners");
      return TenantClient.tellOwners(tenant, { tenantId });
    }),
  );
  for (const t of told)
    if (t.status === "rejected")
      console.error("orgs-without-owner: an organization's owners", t.reason);
  return await read();
}

/** A page of them, newest first, with ids before `before` (null: from the newest). */
export async function orgsWithoutOwner(
  s: Services,
  before: string | null,
): Promise<OrgsWithoutOwner> {
  await requireAdmin(s);
  const directory = await s.directory();
  return settled(s, () => {
    s.budget.spend("directory organizations without an owner");
    return listed(directory, before === null ? null : Number(before), PAGE);
  });
}

/** The organizations revoking the person `personId` would leave with no owner who can act. */
export async function ownsAlone(
  s: Services,
  personId: number,
): Promise<OrgsWithoutOwner> {
  await requireAdmin(s);
  const directory = await s.directory();
  return settled(s, () => {
    s.budget.spend("directory organizations owned alone");
    return ownedAlone(directory, personId);
  });
}

/**
 * Revoke the person `login` and every agent they made, on the administrator's own sign-in (their
 * Account asks the caller's whether they administer, and records the revoke as an administrator's).
 * Its answer names the organizations it left with no owner who can act.
 */
export async function revokePerson(
  s: Services,
  login: string,
): Promise<OrgsWithoutOwner> {
  s.budget.spend("directory account by login");
  const person = await accountByLogin(await s.directory(), login);
  if (person === undefined || person.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such person",
    });
  const r = await s.withSeal(async (on) => {
    s.budget.spend("auth revoke account");
    return AgentsClient.revokeAccount(await accountAccess(s, on), {
      accountId: person.id,
    });
  });
  return r.withoutOwner ?? { organizations: [], more: false, complete: true };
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
