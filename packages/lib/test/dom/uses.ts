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

/** The page's fetch as a DomainStub. DOM's RequestInit takes no explicit undefined, so it's rebuilt. */
const pageStub: DomainStub = {
  fetch: (input: string, init?: DomainRequestInit): Promise<Response> => {
    const request: RequestInit = {};
    if (init?.method !== undefined) request.method = init.method;
    if (init?.headers !== undefined) request.headers = init.headers;
    if (init?.body !== undefined) request.body = init.body;
    return fetch(input, request);
  },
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
