// The client side of a call to a Domain (the owner's backend-client), for the one thing every client
// function would otherwise repeat: a call that fails to arrive. Each client function addresses its
// Domain from its Ref (`access.AccountDomain.getByName(ref.accountId)`), spreads
// formatAuthorization(access.token) into its headers, checks `response.ok` and throws
// fromHttpErrorResponse, as the skill has it; it fetches through fetchDomain.
//
// Typed structurally, not with the runtime's Request and Response (platform-lead, design/lib.md): a
// client module compiles under the DOM lib (web's pages) as under Workers' types, and its import
// graph never reaches a Response constructor (test/client-types.test.ts holds both). So bodies here
// are strings: a binary or streamed body goes through the server-only domain-fetch-stream.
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

/**
 * A call's request options, as far as a client sets them: a string body only. Each may be absent
 * but never undefined: Workers' and the DOM's RequestInit take no undefined under
 * exactOptionalPropertyTypes, so with `| undefined` here a real binding isn't a DomainStub.
 */
interface DomainRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** A Domain's answer, as far as a client reads it: what Workers' and the DOM's Response both have. */
interface DomainResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json<T>(): Promise<T>;
  text(): Promise<string>;
}

/** A Domain's stub (or a Service binding), as far as a client uses it. */
interface DomainStub {
  fetch(input: string, init?: DomainRequestInit): Promise<DomainResponse>;
}

/**
 * What to throw for a call to `input` that failed with `error` before an answer came: the error
 * itself for a subrequest budget overrun (a design error, not the call's), else HttpError 503
 * `unavailable`. Shared with domain-fetch-stream, so both map failures alike.
 */
function arrivalFailure(
  method: string | undefined,
  input: string,
  error: unknown,
): unknown {
  if (isNamed(error, "SubrequestBudgetExceeded")) return error;
  return new HttpError({
    status: 503,
    type: "unavailable",
    message:
      (method ?? "GET") +
      " " +
      input +
      ": " +
      (error instanceof Error ? error.message : String(error)),
  });
}

/**
 * `stub.fetch`, with a call that fails to arrive (a dropped connection, an overloaded or resetting
 * object) thrown as HttpError 503 `unavailable`, so a caller handles one error type. A subrequest
 * budget overrun is a design error, not a failure of the call, and propagates as itself.
 */
async function fetchDomain(
  stub: DomainStub,
  input: string,
  init: DomainRequestInit,
): Promise<DomainResponse> {
  try {
    return await stub.fetch(input, init);
  } catch (error) {
    throw arrivalFailure(init.method, input, error);
  }
}

/** The Authorization header for a token, or none (the owner's backend-client); spread into headers. */
function formatAuthorization(
  token: string | undefined,
): Record<string, string> {
  return token === undefined ? {} : { Authorization: "Bearer " + token };
}

export type { DomainRequestInit, DomainResponse, DomainStub };
export { arrivalFailure, fetchDomain, formatAuthorization, isNamed, statusOf };
