// A payer's plan refusing new storage or a repository (tenant-port.ts), as the error a route throws:
// the Tenant's words, and the numbers the API answers as `plan_limit`.
import { HttpError } from "@githost/lib/http-error";
import type * as TenantPort from "./tenant-port.ts";

function overLimit(held: TenantPort.OverLimit): HttpError {
  return new HttpError({
    status: 403,
    type: "over-limit",
    message: held.message,
    planLimit: held.limit,
  });
}

/**
 * The refusal for someone reading plain words with no `hint` beside them (git's `remote:` lines, a
 * check's summary): where to raise the plan comes last.
 */
function overLimitWords(held: TenantPort.OverLimit): string {
  return held.limit === undefined
    ? held.message
    : held.message + " Billing: " + held.limit.page;
}

export { overLimit, overLimitWords };
