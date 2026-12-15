// The merge queue's typed client (backend-client): one function per route in merge-queue-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { pathSegment as seg, queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as MergeQueue from "./merge-queue.ts";

function queuePath(number: number): string {
  return "/pulls/" + seg(number) + "/queue";
}

/** `PUT /pulls/:n/queue`. */
async function enqueue(
  access: CollabAccess,
  repoId: number,
  number: number,
  ask: MergeQueue.Enqueue,
): Promise<MergeQueue.EntryVal> {
  return (
    await callRepo(access, repoId, "PUT", queuePath(number), ask)
  ).json<MergeQueue.EntryVal>();
}

/** `DELETE /pulls/:n/queue`. */
async function dequeue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", queuePath(number));
}

/** `GET /merge-queue?branch=`. */
async function readQueue(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<MergeQueue.QueueVal> {
  return (
    await callRepo(access, repoId, "GET", "/merge-queue" + query({ branch }))
  ).json<MergeQueue.QueueVal>();
}

export { enqueue, dequeue, readQueue };
