// What auth's typed clients share (backend-client): the call to an Account object or to the
// AuthService binding, the path segment and query helpers, and the errors as HttpError. Each
// function in an `<aspect>-client.ts` is one subrequest. A non-2xx answer is thrown as the
// HttpError it carries. The calls go through lib's server-side fetchDomainStream, not the
// structural fetchDomain, because a transcript part's body is bytes, which fetchDomain's
// string-only request leaves out.

import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  fetchDomainStream,
  type DomainStreamStub,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import * as Account from "./account/account.ts";

/** What a caller of an Account object passes: the namespace, and the credential the route takes. */
interface ClientAccountAccess {
  readonly AccountDomain: { getByName(name: string): DomainStreamStub };
  /** The seal (or, on the exchange routes, the raw credential); undefined for an anonymous call. */
  readonly token: string | undefined;
}

/** What a caller of auth's service scope passes: the AuthService binding and its service seal. */
interface ClientServiceAccess {
  readonly AuthService: DomainStreamStub;
  readonly token: string | undefined;
}

type ClientMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request body: JSON, raw bytes (a transcript part), or none. */
type ClientBody =
  | { readonly json: unknown }
  | { readonly bytes: Uint8Array }
  | null;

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
): RequestInit {
  if (body === null)
    return { method, headers: { ...formatAuthorization(token) } };
  if ("bytes" in body)
    return {
      method,
      headers: {
        ...formatAuthorization(token),
        "Content-Type": "application/octet-stream",
      },
      body: body.bytes,
    };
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
): Promise<Response> {
  const stub = access.AccountDomain.getByName(Account.objectName(ref));
  const response = await fetchDomainStream(
    stub,
    "https://account.local" + path,
    requestInit(access.token, method, body),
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
): Promise<Response> {
  const response = await fetchDomainStream(
    access.AuthService,
    "https://auth.local" + path,
    requestInit(access.token, method, body),
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

export type {
  ClientAccountAccess as AccountAccess,
  ClientServiceAccess as ServiceAccess,
  ClientMethod as Method,
  ClientBody as Body,
  ClientQueryValue as QueryValue,
};
export { callAccount, callService, query, segment };
