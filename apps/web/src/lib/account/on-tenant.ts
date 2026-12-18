// Reading what agents said they're on, at an agent's home (repo's status aspect, at the account it
// belongs to), as this viewer may read it.

import { HttpError } from "@githost/lib/http-error";
import type * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** A read of `tenantId`'s statuses with the viewer's seal; null where they aren't the viewer's to read. */
export async function onTenant<T>(
  s: Services,
  what: string,
  call: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T | null> {
  const { TenantDomain } = await s.env();
  return s
    .withSeal((on) => {
      s.budget.spend(what);
      return call({ TenantDomain, token: on ?? undefined });
    })
    .catch(refused);
}

/** Null where it isn't the viewer's to read; anything else is a failure. */
function refused(e: unknown): null {
  if (e instanceof HttpError && (e.status === 403 || e.status === 404))
    return null;
  throw e;
}
