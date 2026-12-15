// What auth's three entries (the Account's fetch, the service scope, the public routes) answer for
// a thrown error. A directory or signin D1 write the schema guard refused ("upgrading": D1 has
// fewer migrations recorded than this code was built against) is a 503 that clears once the
// migrations run, never a 500: a caller retries it, and an operator sees what it is.
import { Refused } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** Seconds a caller waits before retrying a write refused while D1 upgrades. */
const UPGRADING_RETRY_AFTER = 5;

/** Is this the schema guard's refusal? A catch that answers other refusals rethrows it. */
function isUpgrading(error: unknown): boolean {
  return error instanceof Refused && error.reason === "upgrading";
}

/** The error as auth answers it: logged unless it's a client's, then a response. */
function errorResponse(error: unknown): Response {
  const answered = isUpgrading(error)
    ? new HttpError({
        status: 503,
        type: "upgrading",
        message: "githost is upgrading: try again shortly",
        retryAfter: UPGRADING_RETRY_AFTER,
      })
    : error;
  if (
    !(answered instanceof HttpError) ||
    answered.status === 500 ||
    answered.status === 503
  )
    console.error(error);
  return toHttpErrorResponse(answered);
}

export { errorResponse, isUpgrading };
