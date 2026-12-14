// Who may call an Inbox route (carrier.md): the checks every aspect's endpoint handlers share, and
// reading a request's body. The claims come from the edge (inbox-auth.ts); these decide.
import { HttpError } from "../util/http-error";
import type * as Inbox from "./inbox";
import type { Claims } from "./inbox-auth";

/** Service claims for `purpose`, or 401 (none) / 403 (anything else). */
function requireService(claims: Claims | undefined, purpose: string): void {
  if (claims === undefined)
    throw new HttpError({ status: 401, message: "Unauthorized" });
  if (claims.kind !== "service" || claims.purpose !== purpose)
    throw new HttpError({
      status: 403,
      message: "Only a service call for " + purpose + " may do this",
    });
}

/**
 * The principal this Inbox is for, or any service call: 401 without claims, 403 for anyone else.
 * An Inbox is read by its owner and written to by the Domains that deliver to it; nobody else.
 */
function requireOwnerOrService(access: Inbox.ContextAccess): void {
  const claims = access.claims;
  if (claims === undefined)
    throw new HttpError({ status: 401, message: "Unauthorized" });
  if (claims.kind === "service") return;
  if (claims.id === access.context.entity.accountId) return;
  throw new HttpError({ status: 403, message: "Not your Inbox" });
}

/** A request's JSON body; 400 if it isn't JSON. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad-body",
      message: "The body must be JSON",
    });
  }
}

export { requireService, requireOwnerOrService, readJson };
