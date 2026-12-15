// The client side of a call to a Domain (the owner's backend-client), for the one thing every client
// function would otherwise repeat: a call that fails to arrive. Each client function addresses its
// Domain from its Ref (`access.AccountDomain.getByName(ref.accountId)`), spreads
// formatAuthorization(access.token) into its headers, checks `response.ok` and throws
// fromHttpErrorResponse, as the skill has it; it fetches through fetchDomain.
import { isNamed } from "./crossed.ts";
import { HttpError } from "./http-error.ts";

/** A Domain's stub, as far as a client uses it. */
interface DomainStub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/**
 * `stub.fetch`, with a call that fails to arrive (a dropped connection, an overloaded or resetting
 * object) thrown as HttpError 503 `unavailable`, so a caller handles one error type. A subrequest
 * budget overrun is a design error, not a failure of the call, and propagates as itself.
 */
async function fetchDomain(
  stub: DomainStub,
  input: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await stub.fetch(input, init);
  } catch (error) {
    if (isNamed(error, "SubrequestBudgetExceeded")) throw error;
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        (init.method ?? "GET") +
        " " +
        input +
        ": " +
        (error instanceof Error ? error.message : String(error)),
    });
  }
}

/** The Authorization header for a token, or none (the owner's backend-client); spread into headers. */
function formatAuthorization(
  token: string | undefined,
): Record<string, string> {
  return token === undefined ? {} : { Authorization: "Bearer " + token };
}

export type { DomainStub };
export { fetchDomain, formatAuthorization };
