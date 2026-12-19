// The merge aspect's typed client (backend-client): one function per route in merge-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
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
 * A merge the gate refused (405): its HttpError, with what blocks it and the conflicting paths,
 * which a caller shows (GitHub's `merge_blockers`, `conflicts`) rather than "protected branch" alone.
 */
class MergeRefusedError extends HttpError {
  readonly blockers: readonly Merge.Blocker[];
  readonly conflicts: readonly string[] | undefined;
  constructor(
    error: HttpError,
    blockers: readonly Merge.Blocker[],
    conflicts: readonly string[] | undefined,
  ) {
    super({
      status: error.status,
      type: error.type,
      message: error.message,
      code: error.code,
      accepted: error.accepted,
    });
    this.name = "MergeRefusedError";
    this.blockers = blockers;
    this.conflicts = conflicts;
  }
}

/**
 * `PUT /pulls/:n/merge`: merge it now (MergePath). A refusal is thrown as its HttpError: 405 not
 * mergeable (a MergeRefusedError, with its blockers and conflicts), 409 the head or base moved,
 * 403 path grants or the plan.
 */
async function mergePull(
  access: CollabAccess,
  repoId: number,
  number: number,
  req: Merge.Request,
): Promise<Merge.Done> {
  const stub = access.RepoDomain.getByName("r" + String(repoId));
  const response = await fetchDomain(
    stub,
    "https://repo.local" + pullPath(number) + "/merge",
    {
      method: "PUT",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    },
  );
  if (response.ok) {
    // A Repo on code from before `bypass` was answered leaves it out: it said nothing skipped.
    const done = await response.json<
      Omit<Merge.Done, "bypass"> & Partial<Pick<Merge.Done, "bypass">>
    >();
    return { ...done, bypass: done.bypass ?? null };
  }
  if (response.status !== 405) throw await fromHttpErrorResponse(response);
  // Read once, for both the error and what it carries (merge-http.ts mergeAnswer's body).
  const body = await response.json<Partial<Merge.Refused>>();
  const error = await fromHttpErrorResponse({
    status: response.status,
    headers: response.headers,
    json: async () => body,
  });
  throw new MergeRefusedError(
    error,
    Array.isArray(body.blockers) ? body.blockers : [],
    Array.isArray(body.conflicts) ? body.conflicts : undefined,
  );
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

/** `PUT /pulls/:n/update-branch`: the base's tip into the head branch. */
async function updateBranch(
  access: CollabAccess,
  repoId: number,
  number: number,
  req: Merge.UpdateBranch,
): Promise<Merge.UpdatedBranch> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      pullPath(number) + "/update-branch",
      req,
    )
  ).json<Merge.UpdatedBranch>();
}

/** `DELETE /pulls/:n/auto-merge`. */
async function disableAutoMerge(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", pullPath(number) + "/auto-merge");
}

export {
  readMergeBox,
  mergePull,
  enableAutoMerge,
  disableAutoMerge,
  updateBranch,
  MergeRefusedError,
};
