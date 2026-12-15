// The client side of a call to a Domain (the owner's backend-client), for the one thing every client
// function would otherwise repeat: a call that fails to arrive. Each client function addresses its
// Domain from its Ref (`access.AccountDomain.getByName(ref.accountId)`), spreads
// formatAuthorization(access.token) into its headers, checks `response.ok` and throws
// fromHttpErrorResponse, as the skill has it; it fetches through fetchDomain.
import { HttpError } from "./http-error.ts";

// Errors a Durable Object may throw, matched as they arrive from a stub. Workers RPC hands the
// caller a new error: its name, message and own fields (a `status`) cross, but its class doesn't, so
// `instanceof` is false for one thrown on the far side
// (developers.cloudflare.com/workers/runtime-apis/rpc/error-handling/, enhanced error serialization,
// on from compatibility date 2026-04-21). Match by name wherever an error may have crossed.

/** An error named `name`, thrown here or in a Durable Object behind a stub. */
function isNamed(
  e: unknown,
  name: string,
): e is { name: string; message: string } {
  return (
    typeof e === "object" &&
    e !== null &&
    "name" in e &&
    e.name === name &&
    "message" in e &&
    typeof e.message === "string"
  );
}

/** Its HTTP status, when it carries one in 400–599. */
function statusOf(e: unknown): number | undefined {
  return typeof e === "object" &&
    e !== null &&
    "status" in e &&
    typeof e.status === "number" &&
    Number.isInteger(e.status) &&
    e.status >= 400 &&
    e.status <= 599
    ? e.status
    : undefined;
}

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
export { fetchDomain, formatAuthorization, isNamed, statusOf };
