// The one error a Domain's routes throw and its clients receive (the owner's backend-routing: "every
// non-2xx outcome throws HttpError({ status, type?, message })"). A Domain's fetch handler turns it
// into a response (toHttpErrorResponse, in the server-only http-error-response) and logs what isn't a
// client error; its clients turn the response back into it (fromHttpErrorResponse), so it
// round-trips whole. Anything else thrown is a 500 that says nothing more: one error model.
//
// A client module: it reads a response structurally (DomainResponse) and constructs none, so it
// compiles under the DOM lib as under Workers' types.
//
// This is the Domains' error. The v3 API has its own HttpError (api's http.ts), which answers outside callers in GitHub's shapes and doesn't cross a Domain's edge.
import type { DomainResponse } from "./domain-fetch.ts";

interface HttpErrorInit {
  readonly status: number;
  /** A stable name the contracts list and callers match (`no-runner`, `unavailable`); undefined when the status says it all. */
  readonly type?: string | undefined;
  readonly message: string;
}

/** The error's body on the wire. */
interface HttpErrorBody {
  readonly type?: string | undefined;
  readonly message: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly type: string | undefined;
  constructor(init: HttpErrorInit) {
    super(init.message);
    this.name = "HttpError";
    this.status = init.status;
    this.type = init.type;
  }
}

/**
 * What fromHttpErrorResponse reads: any DomainResponse, and Node's Response too, whose types give
 * `json()` as `Promise<unknown>` rather than DomainResponse's generic. It reads the body as unknown
 * and checks it either way.
 */
type HttpErrorResponse = Pick<DomainResponse, "status"> & {
  json(): Promise<unknown>;
};

/** The HttpError a non-2xx response stands for (the client side of toHttpErrorResponse). */
async function fromHttpErrorResponse(
  response: HttpErrorResponse,
): Promise<HttpError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string"
  )
    return new HttpError({
      status: response.status,
      type:
        "type" in body && typeof body.type === "string" ? body.type : undefined,
      message: body.message,
    });
  // Not our error's body (a platform error page, an empty 502): the status is all there is.
  // DomainResponse has no statusText, which HTTP/2 doesn't carry anyway.
  return new HttpError({
    status: response.status,
    message: "Status " + String(response.status),
  });
}

export type { HttpErrorInit, HttpErrorBody, HttpErrorResponse };
export { HttpError, fromHttpErrorResponse };
