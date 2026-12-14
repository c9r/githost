// The Inbox Domain's client (backend-client): each function takes Inbox.DomainAccess first and
// addresses the object from the Ref in its params, so one Domain can't be called with another's.
import { fetchDomain, formatAuthorization } from "../util/domain-fetch";
import { fromHttpErrorResponse } from "../util/http-error";
import type * as Inbox from "./inbox";
import { objectName } from "./inbox";

const BASE = "https://inbox.local/";

/** Construct an Inbox (service claims for `construct`): its entity. 409 if it exists. */
async function createInbox(
  access: Inbox.DomainAccess,
  params: Inbox.Def,
): Promise<Inbox.Val> {
  const domain = access.InboxDomain.getByName(objectName(params));
  const response = await fetchDomain(domain, BASE, {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(params),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Inbox.Val>();
}

/** An Inbox's entity. 404 if it was never constructed. */
async function getInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.Val> {
  const domain = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, BASE, {
    method: "GET",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Inbox.Val>();
}

/** Delete an Inbox (service claims for `delete`). 404 if there's none. */
async function deleteInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  const domain = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, BASE, {
    method: "DELETE",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
}

export { createInbox as create, getInbox as get, deleteInbox as delete };
