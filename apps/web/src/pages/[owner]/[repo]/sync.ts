import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { after, failure } from "../../../lib/collab-forms";
import { formText } from "../../../lib/form";
import { repoParam, repoPath } from "../../../lib/format";
import { syncFork } from "../../../lib/repo/forks";
import { readRepo } from "../../../lib/repo/read";
import { backPath } from "../../../lib/watch";

/**
 * Sync fork, from a fork's front pages: brings `branch` up to its parent's (repo's merge-upstream,
 * which decides who may) and goes back to the page with what happened.
 *
 * Calls: the repository (2, its id), then the sync (1).
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const form = await request.formData();
  const name = repoParam(params);
  const branch = formText(form, "branch").trim();
  const back = backPath(formText(form, "back")) ?? repoPath(name);
  // Without the last outcome, or the page would say both.
  const u = new URL(back, "http://page");
  u.searchParams.delete("done");
  u.searchParams.delete("failed");
  // What it did is said in the fork's card (ForkStanding), not above the page.
  u.searchParams.set("at", "sync");
  const here = u.pathname + u.search;
  if (locals.me === null)
    return redirect(`/signin?next=${encodeURIComponent(here)}`, 303);
  if (branch === "")
    return redirect(after(here, { failed: "Choose a branch to sync." }), 303);
  try {
    const repo = await readRepo(locals.services, name);
    if (repo.moved)
      return redirect(
        after(repoPath(repo.fullName), {
          failed: "The repository has moved: sync it from here.",
        }),
        303,
      );
    const done = await syncFork(locals.services, repo.repoId, branch);
    return redirect(after(here, { done }), 303);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return redirect(after(here, { failed: failure(e) }), 303);
  }
};
