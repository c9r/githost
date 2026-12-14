// The Inbox's mutes client (backend-client): each function takes Inbox.DomainAccess first and
// addresses the Inbox from the account id in its params.
import { fetchDomain, formatAuthorization } from "../../util/domain-fetch";
import { fromHttpErrorResponse } from "../../util/http-error";
import type * as Inbox from "../inbox";
import { objectName } from "../inbox";
import type * as Mute from "./mutes";

const BASE = "https://inbox.local/mutes";

/** A mute's path: its kind and target, each escaped. */
function mutePath(ref: Mute.Ref): string {
  return (
    BASE +
    "/" +
    encodeURIComponent(ref.kind) +
    "/" +
    encodeURIComponent(ref.target)
  );
}

/** A page of the Inbox's mutes, newest first, after `after` (the first page when undefined). */
async function listMutes(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  after: Mute.Cursor | undefined,
): Promise<Mute.Page> {
  const domain = access.InboxDomain.getByName(objectName(ref));
  const query =
    after === undefined
      ? ""
      : "?afterAt=" +
        encodeURIComponent(String(after.createdAt)) +
        "&afterKind=" +
        encodeURIComponent(after.kind) +
        "&afterTarget=" +
        encodeURIComponent(after.target);
  const response = await fetchDomain(domain, BASE + query, {
    method: "GET",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Mute.Page>();
}

/** One mute. 404 when it isn't muted. */
async function getMute(
  access: Inbox.DomainAccess,
  ref: Mute.Ref,
): Promise<Mute.Val> {
  const domain = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, mutePath(ref), {
    method: "GET",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Mute.Val>();
}

/** Mute: the mute as it stands (muting again keeps the first). */
async function putMute(
  access: Inbox.DomainAccess,
  params: Mute.Def,
): Promise<Mute.Val> {
  const domain = access.InboxDomain.getByName(objectName(params));
  const body: Mute.PutBody = { repo: params.repo, label: params.label };
  const response = await fetchDomain(domain, mutePath(params), {
    method: "PUT",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Mute.Val>();
}

/** Unmute. 404 when it wasn't muted. */
async function deleteMute(
  access: Inbox.DomainAccess,
  ref: Mute.Ref,
): Promise<void> {
  const domain = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(domain, mutePath(ref), {
    method: "DELETE",
    headers: formatAuthorization(access.token),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
}

export {
  listMutes as list,
  getMute as get,
  putMute as put,
  deleteMute as delete,
};
