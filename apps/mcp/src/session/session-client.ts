// The Session Domain's typed client (backend-client): one function per route in routes.ts
// SESSION_ROUTES, each one DO subrequest. The caller passes mcp's service claim for `session`, on
// the request's seal, as the token.
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
  type DomainStub,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Session from "./session.ts";

type Method = "GET" | "POST" | "PUT";

/** One call to the session at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callSession(
  access: Session.DomainAccess,
  ref: Session.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub: DomainStub = access.SessionDomain.getByName(ref.sessionId);
  const response = await fetchDomain(stub, "https://session.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** `POST /`: open the session at initialize. 409 `constructed` once it's open. */
async function openSession(
  access: Session.DomainAccess,
  ref: Session.Ref,
  open: Session.Open,
): Promise<Session.Val> {
  return (
    await callSession(access, ref, "POST", "/", { ...ref, ...open })
  ).json<Session.Val>();
}

/** `POST /seen`: a request's read of its session. 404 `session-not-found` when it isn't the caller's. */
async function seeSession(
  access: Session.DomainAccess,
  ref: Session.Ref,
): Promise<Session.Val> {
  return (await callSession(access, ref, "POST", "/seen")).json<Session.Val>();
}

/** `PUT /bindings/:bindingId`. */
async function putSessionBinding(
  access: Session.DomainAccess,
  ref: Session.BindingRef,
  put: Session.BindingPut,
): Promise<Session.BindingVal> {
  return (
    await callSession(
      access,
      ref,
      "PUT",
      "/bindings/" + encodeURIComponent(ref.bindingId),
      put,
    )
  ).json<Session.BindingVal>();
}

/** `GET /bindings/:bindingId`. 404 `binding-not-found` when absent or expired. */
async function getSessionBinding(
  access: Session.DomainAccess,
  ref: Session.BindingRef,
): Promise<Session.BindingVal> {
  return (
    await callSession(
      access,
      ref,
      "GET",
      "/bindings/" + encodeURIComponent(ref.bindingId),
    )
  ).json<Session.BindingVal>();
}

export {
  openSession as open,
  seeSession as seen,
  putSessionBinding as putBinding,
  getSessionBinding as binding,
};
