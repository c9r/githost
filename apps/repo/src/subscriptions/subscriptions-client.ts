// The subscriptions aspect's typed client (backend-client): one function per route in
// subscriptions-routes.ts, each one call to `r<repoId>`.
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Subscriptions from "./subscriptions.ts";

/** `GET /subscription`. */
async function readSubscription(
  access: CollabAccess,
  repoId: number,
): Promise<Subscriptions.Val> {
  return (
    await callRepo(access, repoId, "GET", "/subscription")
  ).json<Subscriptions.Val>();
}

/** `PUT /subscription`: the caller watches. */
async function subscribe(
  access: CollabAccess,
  repoId: number,
): Promise<Subscriptions.Val> {
  return (
    await callRepo(access, repoId, "PUT", "/subscription")
  ).json<Subscriptions.Val>();
}

/** `DELETE /subscription`: the caller stops watching. */
async function unsubscribe(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/subscription");
}

/** `GET /subscribers`: watchers after account `after`. */
async function listSubscribers(
  access: CollabAccess,
  repoId: number,
  q: { readonly after: number; readonly limit: number; readonly skip: number },
): Promise<Subscriptions.Page> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/subscribers" +
        query({
          after: q.after,
          limit: q.limit,
          skip: q.skip === 0 ? null : q.skip,
        }),
    )
  ).json<Subscriptions.Page>();
}

export { listSubscribers, readSubscription, subscribe, unsubscribe };
