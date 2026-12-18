// Creating and deleting branches from the repository's pages (the branches page's New branch and
// delete, the branch picker's "Create branch"), as GitHub's do, on repo's clients as the signed-in
// person. A deletion keeps the branch's tip (docs/api/archived-refs.md), so the branches page's
// Deleted branches restores it.
//
// Bounds, in subrequests: create 2 (the source's tip, then the ref); delete 1.

import { HttpError } from "@githost/lib/http-error";
import * as ObjectsClient from "@githost/repo/objects-client";
import * as RefsClient from "@githost/repo/refs-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import { badBranchName } from "./file-writes";

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "contract", message });

/** A new branch `name` at the tip of branch `from` (or at the commit `from` names): its tip. */
export async function createBranch(
  s: Services,
  repoId: number,
  name: string,
  from: string,
): Promise<string> {
  const branch = name.trim().replace(/^refs\/heads\//, "");
  const why = badBranchName(branch);
  if (why !== undefined) throw refused(why === "Name the new branch." ? "Name the branch." : why);
  const source = from.trim().replace(/^refs\/heads\//, "");
  const oid = /^[0-9a-f]{40}$/.test(source)
    ? source
    : await onRepo(s, "repo branch tip", (a) => RefsClient.branchTip(a, repoId, source));
  if (oid === undefined) throw refused(`There's no branch “${source}” to start from.`);
  try {
    await onRepo(s, "repo create branch", (a) =>
      ObjectsClient.point(a, repoId, { ref: `refs/heads/${branch}`, oid, create: true, force: false }),
    );
  } catch (e) {
    // The Repo's words for a taken name are a push's; the page's say which branch.
    if (e instanceof HttpError && (e.status === 409 || e.status === 422) && /exist/i.test(e.message))
      throw refused(`A branch named “${branch}” already exists.`);
    throw e;
  }
  return oid;
}

/** Delete branch `name` (its tip is kept, to restore); the default branch is refused by the Repo. */
export async function deleteBranch(
  s: Services,
  repoId: number,
  name: string,
): Promise<void> {
  const branch = name.replace(/^refs\/heads\//, "");
  if (branch === "") throw refused("Name the branch to delete.");
  await onRepo(s, "repo delete branch", (a) => RefsClient.deleteRef(a, repoId, `refs/heads/${branch}`));
}
