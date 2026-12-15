// The one error a Domain's routes throw and its clients receive (the owner's backend-routing: "every
// non-2xx outcome throws HttpError({ status, type?, message })"). A Domain's fetch handler turns it
// into a response (toHttpErrorResponse) and logs what isn't a client error; its clients turn the
// response back into it (fromHttpErrorResponse), so it round-trips whole. Anything else thrown is a
// 500 that says nothing more: one error model. The server side (toHttpErrorResponse, which builds a
// Response) is http-error-response.ts, so a client's imports never reach a Response constructor.
//
// This is the Domains' error. The v3 API's own HttpError (api/http.ts) answers outside callers in
// GitHub's shapes and doesn't cross a Domain's edge.
//
// HttpError itself is lib's, one class, so `instanceof` holds for what lib throws. This file keeps
// only the client side, fromHttpErrorResponse over the structural DomainResponse that web's DOM
// typecheck needs, until lib-3 carries it.

import { HttpError } from "@githost/lib/http-error";
import type { DomainResponse } from "./domain-fetch.ts";

async function fromHttpErrorResponse(
  response: DomainResponse,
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
  return new HttpError({
    status: response.status,
    message: "Status " + String(response.status),
  });
}

export type { HttpErrorBody, HttpErrorInit } from "@githost/lib/http-error";
export { HttpError, fromHttpErrorResponse };
