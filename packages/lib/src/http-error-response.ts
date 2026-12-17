// The server side of HttpError's round trip: a Domain's fetch handler turns what it caught into a
// response. Server-only, apart from http-error.ts, because it constructs a Response: a client module
// (web's pages among them) imports http-error and never reaches this, so its import graph holds no
// Response constructor (test/client-types.test.ts checks that).
import {
  ACCEPTED_HEADER,
  HttpError,
  type HttpErrorBody,
} from "./http-error.ts";

/** An error as a response: an HttpError as itself; anything else a 500 that says nothing more. */
function toHttpErrorResponse(error: unknown): Response {
  const body: HttpErrorBody =
    error instanceof HttpError
      ? {
          ...(error.type === undefined ? {} : { type: error.type }),
          message: error.message,
          ...(error.code === undefined ? {} : { code: error.code }),
          ...(error.planLimit === undefined
            ? {}
            : { planLimit: error.planLimit }),
          ...(error.errors === undefined ? {} : { errors: error.errors }),
        }
      : { message: "Internal error" };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (error instanceof HttpError && error.retryAfter !== undefined)
    headers["Retry-After"] = String(error.retryAfter);
  if (error instanceof HttpError && error.accepted !== undefined)
    headers[ACCEPTED_HEADER] = error.accepted;
  return new Response(JSON.stringify(body), {
    status: error instanceof HttpError ? error.status : 500,
    headers,
  });
}

export { toHttpErrorResponse };
