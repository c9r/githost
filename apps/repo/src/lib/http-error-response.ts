// The server side of HttpError (http-error.ts): a Domain's fetch handler turns what it threw into
// a response. Server-only, since it builds a Response; clients import http-error.ts, never this.

import { HttpError, type HttpErrorBody } from "./http-error.ts";

/** An error as a response: an HttpError as itself; anything else a 500 that says nothing more. */
function toHttpErrorResponse(error: unknown): Response {
  const body: HttpErrorBody =
    error instanceof HttpError
      ? error.type === undefined
        ? { message: error.message }
        : { type: error.type, message: error.message }
      : { message: "Internal error" };
  return new Response(JSON.stringify(body), {
    status: error instanceof HttpError ? error.status : 500,
    headers: { "Content-Type": "application/json" },
  });
}

export { toHttpErrorResponse };
