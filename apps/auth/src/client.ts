// What auth's typed clients share (backend-client): the call to an Account object or to the
// AuthService binding, the path segment and query helpers, and the errors as HttpError. Each
// function in an `<aspect>-client.ts` is one subrequest. A non-2xx answer is thrown as the
// HttpError it carries. The calls go through lib's structural fetchDomain, so a client compiles
// under Workers' types, Node's or the DOM's; the one call whose body is bytes (a transcript part)
// goes through lib's server-side fetchDomainStream, and its caller passes a stub typed for that, as
// does the one whose answer is (a whole transcript, callAccountStream).

import type {
  RequestInit,
  Response as WorkersResponse,
} from "@cloudflare/workers-types";
import {
  fetchDomain,
  formatAuthorization,
  type DomainRequestInit,
  type DomainResponse,
  type DomainStub,
} from "@githost/lib/domain-fetch";
import {
  fetchDomainStream,
  type DomainStreamStub,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Account from "./account/account.ts";

/** What a caller of an Account object passes: the namespace, and the credential the route takes. */
interface ClientAccountAccess {
  readonly AccountDomain: { getByName(name: string): DomainStub };
  /** The seal (or, on the exchange routes, the raw credential); undefined for an anonymous call. */
  readonly token: string | undefined;
}

/** The same, for the call whose body is bytes: the namespace as Workers types it. */
interface ClientAccountStreamAccess {
  readonly AccountDomain: { getByName(name: string): DomainStreamStub };
  readonly token: string | undefined;
}

/** What a caller of auth's service scope passes: the AuthService binding and its service seal. */
interface ClientServiceAccess {
  readonly AuthService: DomainStub;
  readonly token: string | undefined;
}

type ClientMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request body: JSON, or none. */
type ClientBody = { readonly json: unknown } | null;

/** One path segment, encoded. */
function segment(value: string | number): string {
  return encodeURIComponent(String(value));
}

type ClientQueryValue = string | number | boolean | null;

/** `?a=1&b=x` from the parameters given, in order; null and false are left out; "" when none are left. */
function query(params: Readonly<Record<string, ClientQueryValue>>): string {
  const q = new URLSearchParams();
  for (const [name, value] of Object.entries(params))
    if (value !== null && value !== false) q.set(name, String(value));
  const text = q.toString();
  return text === "" ? "" : "?" + text;
}

function requestInit(
  token: string | undefined,
  method: ClientMethod,
  body: ClientBody,
): DomainRequestInit {
  if (body === null)
    return { method, headers: { ...formatAuthorization(token) } };
  return {
    method,
    headers: {
      ...formatAuthorization(token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body.json),
  };
}

/** One call to the Account at `ref`. */
async function callAccount(
  access: ClientAccountAccess,
  ref: Account.Ref,
  method: ClientMethod,
  path: string,
  body: ClientBody,
): Promise<DomainResponse> {
  const stub = access.AccountDomain.getByName(Account.objectName(ref));
  const response = await fetchDomain(
    stub,
    "https://account.local" + path,
    requestInit(access.token, method, body),
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/**
 * One call to the Account at `ref` whose body is text sent as it is (a transcript part from the
 * plugin, which is JSON lines): through the plain namespace, so a caller without a stream binding
 * (mcp's tools) can send it.
 */
async function callAccountText(
  access: ClientAccountAccess,
  ref: Account.Ref,
  method: ClientMethod,
  path: string,
  text: string,
): Promise<DomainResponse> {
  const stub = access.AccountDomain.getByName(Account.objectName(ref));
  const response = await fetchDomain(stub, "https://account.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/x-ndjson",
    },
    body: text,
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** One call to the Account at `ref` whose body is bytes. */
async function callAccountBytes(
  access: ClientAccountStreamAccess,
  ref: Account.Ref,
  method: ClientMethod,
  path: string,
  bytes: Uint8Array,
): Promise<DomainResponse> {
  const stub = access.AccountDomain.getByName(Account.objectName(ref));
  const init: RequestInit = {
    method,
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/octet-stream",
    },
    body: bytes,
  };
  const response = await fetchDomainStream(
    stub,
    "https://account.local" + path,
    init,
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** One GET of the Account at `ref` whose answer is read as a stream, never held whole. */
async function callAccountStream(
  access: ClientAccountStreamAccess,
  ref: Account.Ref,
  path: string,
): Promise<WorkersResponse> {
  const stub = access.AccountDomain.getByName(Account.objectName(ref));
  const response = await fetchDomainStream(
    stub,
    "https://account.local" + path,
    {
      method: "GET",
      headers: formatAuthorization(access.token),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** One call to auth's service scope. */
async function callService(
  access: ClientServiceAccess,
  method: ClientMethod,
  path: string,
  body: ClientBody,
): Promise<DomainResponse> {
  const response = await fetchDomain(
    access.AuthService,
    "https://auth.local" + path,
    requestInit(access.token, method, body),
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

export type {
  ClientAccountAccess as AccountAccess,
  ClientAccountStreamAccess as AccountStreamAccess,
  ClientServiceAccess as ServiceAccess,
  ClientMethod as Method,
  ClientBody as Body,
  ClientQueryValue as QueryValue,
};
export {
  callAccountStream,
  callAccount,
  callAccountBytes,
  callAccountText,
  callService,
  query,
  segment,
};
