// Creating an organization (pages/organizations/new.astro): auth makes it, the viewer its first
// owner, through POST /service/accounts with web's `create` claim on the viewer's seal (1); the
// org's Tenant starts every member at read, so another base role is the Tenant's PUT /reach/base on
// the same seal, as its owner now (1). Bounds: 2 subrequests at most.

import { registerAccount } from "@githost/auth/service-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { BaseRole } from "../orgs";
import type { Services } from "../services/request";

/** What the form asks for: the login, an optional display name, and the base role. */
export interface NewOrg {
  readonly login: string;
  readonly fullName: string;
  readonly base: BaseRole;
}

/**
 * The org made (its login, and whether its base role was left at Read because the Tenant refused
 * the one asked for), or the form's error, and whether the name is what's wrong.
 */
export type NewOrgResult =
  | { readonly login: string; readonly baseLeftRead: boolean }
  | { readonly formError: string; readonly badName: boolean };

/**
 * Creates the organization `b.login`, owned by the viewer, with base role `b.base`. auth's refusal
 * (a bad or reserved name, a taken one, a session's token) is the form's error; a 5xx throws. When
 * the base role can't be set after the org is made, the org stands at Read: a success with one thing
 * left to do, which the org's page says.
 */
export async function createOrganization(
  s: Services,
  b: NewOrg,
): Promise<NewOrgResult> {
  if (b.login === "")
    return { formError: "Give the organization a name.", badName: true };
  const e = await s.env();
  let made: { readonly accountId: number; readonly login: string };
  try {
    s.budget.spend("auth create organization");
    made = await registerAccount(
      { AuthService: e.AuthService, token: await s.claim("auth", "create") },
      { login: b.login, type: "Organization", name: b.fullName },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    if (error.type === "already_exists")
      return {
        formError: `${b.login} is taken: choose another name.`,
        badName: true,
      };
    if (error.status === 422)
      return {
        formError: `${b.login} can't be an organization's name: ${error.message}.`,
        badName: true,
      };
    return {
      formError: `That wasn't allowed: ${error.message}.`,
      badName: false,
    };
  }
  if (b.base === "read") return { login: made.login, baseLeftRead: false };
  try {
    await s.withSeal(async (on) => {
      s.budget.spend("tenant base");
      await Tenant.putBase(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: made.accountId },
        { base: b.base === "none" ? null : b.base },
      );
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    return { login: made.login, baseLeftRead: true };
  }
  return { login: made.login, baseLeftRead: false };
}
