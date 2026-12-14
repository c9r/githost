// The Tenant Domain's client (backend-client): each function takes Tenant.DomainAccess first and
// addresses the object from the Ref in its params, so one Domain can't be called with another's.
import { fetchDomain, formatAuthorization } from "../util/domain-fetch";
import { fromHttpErrorResponse } from "../util/http-error";
import type * as Tenant from "./tenant";
import { objectName } from "./tenant";

const BASE = "https://tenant.local/";

/** Construct a Tenant (service claims for `construct`): its entity. 409 if it exists. */
async function createTenant(
  access: Tenant.DomainAccess,
  params: Tenant.Def,
): Promise<Tenant.Val> {
  const domain = access.TenantDomain.getByName(objectName(params));
  const response = await fetchDomain(domain, BASE, {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(params),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Tenant.Val>();
}

/** A Tenant's entity. 404 if it was never constructed. */
async function getTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Tenant.Val> {
  const domain = access.TenantDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, BASE, {
    method: "GET",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Tenant.Val>();
}

/** Delete a Tenant (service claims for `delete`). 404 if there's none. */
async function deleteTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  const domain = access.TenantDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, BASE, {
    method: "DELETE",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
}

export { createTenant as create, getTenant as get, deleteTenant as delete };
