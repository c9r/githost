// The client side of a call to a Domain (the owner's backend-client), for the one thing every client
// function would otherwise repeat: a call that fails to arrive. Each client function addresses its
// Domain from its Ref (`access.AccountDomain.getByName(ref.accountId)`), spreads
// formatAuthorization(access.token) into its headers, checks `response.ok` and throws
// fromHttpErrorResponse, as the skill has it; it fetches through fetchDomain.
import { isNamed } from "@githost/lib/domain-fetch";
import { HttpError } from "./http-error.ts";

/**
 * A response as a client reads it: structural, so a client typechecks in Workers and in a DOM build
 * (web's) alike, with no ambient types and no casts. Both runtimes' Response satisfy it.
 */
interface DomainResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json<T>(): Promise<T>;
  text(): Promise<string>;
}

/** What a client sends: a method, headers and a JSON body. */
interface DomainInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** A Domain's stub, as far as a client uses it. */
interface DomainStub {
  fetch(input: string, init?: DomainInit): Promise<DomainResponse>;
}

/**
 * `stub.fetch`, with a call that fails to arrive (a dropped connection, an overloaded or resetting
 * object) thrown as HttpError 503 `unavailable`, so a caller handles one error type. A subrequest
 * budget overrun is a design error, not a failure of the call, and propagates as itself.
 */
async function fetchDomain(
  stub: DomainStub,
  input: string,
  init: DomainInit,
): Promise<DomainResponse> {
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

export type { DomainInit, DomainResponse, DomainStub };
export { fetchDomain, formatAuthorization };
