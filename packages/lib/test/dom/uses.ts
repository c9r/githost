// What a browser-side client does with lib's client types, checked under the DOM lib: the DOM's
// own Response is a DomainResponse, a stub over the page's fetch is a DomainStub, and
// fromHttpErrorResponse takes either.
import {
  type DomainRequestInit,
  type DomainResponse,
  type DomainStub,
  fetchDomain,
} from "../../src/domain-fetch.ts";
import { fromHttpErrorResponse, type HttpError } from "../../src/http-error.ts";

/** The page's fetch as a DomainStub, as it is. */
const pageStub: DomainStub = {
  fetch: (input: string, init?: DomainRequestInit): Promise<Response> =>
    fetch(input, init),
};

async function readOrThrow(input: string): Promise<unknown> {
  const response: DomainResponse = await fetchDomain(pageStub, input, {
    method: "GET",
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<unknown>();
}

declare const domResponse: Response;
const asDomain: DomainResponse = domResponse;
const fromDom: Promise<HttpError> = fromHttpErrorResponse(domResponse);

export { asDomain, fromDom, readOrThrow };
