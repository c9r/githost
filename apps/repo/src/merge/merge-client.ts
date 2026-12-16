// The merge aspect's typed client (backend-client): one function per route in merge-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { pathSegment as seg } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Merge from "./merge.ts";

function pullPath(number: number): string {
  return "/pulls/" + seg(number);
}

/** `GET /pulls/:n/merge`: the merge box for the caller. */
async function readMergeBox(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Merge.MergeBox> {
  return (
    await callRepo(access, repoId, "GET", pullPath(number) + "/merge")
  ).json<Merge.MergeBox>();
}

/**
 * `PUT /pulls/:n/merge`: merge it now (MergePath). A refusal is thrown as its HttpError: 405 not
 * mergeable (the merge box says why), 409 the head or base moved, 403 path grants or the plan.
 */
async function mergePull(
  access: CollabAccess,
  repoId: number,
  number: number,
  req: Merge.Request,
): Promise<Merge.Done> {
  // A Repo on code from before `bypass` was answered leaves it out: it said nothing skipped.
  const done = await (
    await callRepo(access, repoId, "PUT", pullPath(number) + "/merge", req)
  ).json<Omit<Merge.Done, "bypass"> & Partial<Pick<Merge.Done, "bypass">>>();
  return { ...done, bypass: done.bypass ?? null };
}

/** `PUT /pulls/:n/auto-merge`. */
async function enableAutoMerge(
  access: CollabAccess,
  repoId: number,
  number: number,
  enable: Merge.AutoMergeEnable,
): Promise<Pulls.AutoMerge> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      pullPath(number) + "/auto-merge",
      enable,
    )
  ).json<Pulls.AutoMerge>();
}

/** `DELETE /pulls/:n/auto-merge`. */
async function disableAutoMerge(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", pullPath(number) + "/auto-merge");
}

export { readMergeBox, mergePull, enableAutoMerge, disableAutoMerge };
