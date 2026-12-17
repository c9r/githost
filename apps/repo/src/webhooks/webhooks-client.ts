// The webhooks aspect's typed client (backend-client): one function per front-facing route in
// webhooks-routes.ts, each one call to the repository's object `r<repoId>` on the caller's seal.
// Every route is hooks:admin; anyone else gets the 404 a missing hook gets.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Webhooks from "./webhooks.ts";

const hookPath = (webhookId: number): string => "/webhooks/" + seg(webhookId);

const deliveryPath = (webhookId: number, deliveryId: number): string =>
  hookPath(webhookId) + "/deliveries/" + seg(deliveryId);

/** `GET /webhooks`: every hook, oldest first. */
async function listHooks(
  access: CollabAccess,
  repoId: number,
): Promise<Webhooks.Val[]> {
  return (await callRepo(access, repoId, "GET", "/webhooks")).json<
    Webhooks.Val[]
  >();
}

/** `POST /webhooks`: a new hook, pinged when active. */
async function createHook(
  access: CollabAccess,
  repoId: number,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return (
    await callRepo(access, repoId, "POST", "/webhooks", write)
  ).json<Webhooks.Val>();
}

/** `GET /webhooks/:id`. */
async function getHook(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
): Promise<Webhooks.Val> {
  return (
    await callRepo(access, repoId, "GET", hookPath(webhookId))
  ).json<Webhooks.Val>();
}

/** `PATCH /webhooks/:id`: absent fields kept. */
async function updateHook(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return (
    await callRepo(access, repoId, "PATCH", hookPath(webhookId), write)
  ).json<Webhooks.Val>();
}

/** `DELETE /webhooks/:id`: the hook and its deliveries. */
async function deleteHook(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", hookPath(webhookId));
}

/** `POST /webhooks/:id/pings`. */
async function pingHook(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", hookPath(webhookId) + "/pings");
}

/** `GET /webhooks/:id/deliveries`: a page, newest first, after `cursor` (a page's `next`). */
async function listDeliveries(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
  page: { readonly limit: number; readonly cursor: string | null },
): Promise<Repo.Page<Webhooks.DeliverySummary>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      hookPath(webhookId) +
        "/deliveries" +
        query({ limit: page.limit, cursor: page.cursor }),
    )
  ).json<Repo.Page<Webhooks.DeliverySummary>>();
}

/** `GET /webhooks/:id/deliveries/:delivery_id`: with its request and response. */
async function getDelivery(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
  deliveryId: number,
): Promise<Webhooks.DeliveryVal> {
  return (
    await callRepo(access, repoId, "GET", deliveryPath(webhookId, deliveryId))
  ).json<Webhooks.DeliveryVal>();
}

/** `POST /webhooks/:id/deliveries/:delivery_id/attempts`: send it again. */
async function redeliver(
  access: CollabAccess,
  repoId: number,
  webhookId: number,
  deliveryId: number,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "POST",
    deliveryPath(webhookId, deliveryId) + "/attempts",
  );
}

export {
  listHooks,
  createHook,
  getHook,
  updateHook,
  deleteHook,
  pingHook,
  listDeliveries,
  getDelivery,
  redeliver,
};
