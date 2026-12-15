import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as WatchesClient from "@githost/repo/watches-client";
import { formText } from "../../../lib/form";
import { repoParam } from "../../../lib/format";
import { onRepo } from "../../../lib/repo/collab";
import { readRepo } from "../../../lib/repo/read";
import { backPath, findWatch, watchId } from "../../../lib/watch";

/**
 * Watch or Unwatch, from the button on a file, folder, project or board page: `glob` is what the
 * page shows, `ref` the branch when it isn't the default. Watching makes a watch of its own for
 * that glob; unwatching takes the glob out of whichever of the person's watches has it (a watch
 * made elsewhere with more paths keeps the rest). Back to the page either way; a refusal comes back
 * as `watch_error` for the page to say.
 *
 * Calls: the repository (2, its id); then Watch's put (1), or Unwatch's read of the viewer's
 * watches there (1) and its put or delete (1), each the repository's. At most 4.
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const form = await request.formData();
  const name = repoParam(params);
  const glob = formText(form, "glob").trim();
  const ref = formText(form, "ref").trim();
  // The default branch as the page knew it: Unwatch matches a watch on it by name or by default.
  const base = formText(form, "base").trim();
  const act = formText(form, "action");
  const back = backPath(formText(form, "back")) ?? "/";
  const to = (error?: string) =>
    redirect(
      error === undefined
        ? back
        : `${back}${back.includes("?") ? "&" : "?"}${new URLSearchParams({ watch_error: error })}`,
      303,
    );
  const s = locals.services;
  const accountId = s.viewerId;
  if (locals.me === null || accountId === null)
    return redirect(`/signin?next=${encodeURIComponent(back)}`, 303);
  if (glob === "" || (act !== "watch" && act !== "unwatch"))
    return to("That isn't something to watch.");
  const on = ref !== "" ? ref : undefined;
  try {
    const repo = await readRepo(s, name);
    if (repo.moved)
      return to("The repository has moved: watch it from its new page.");
    // Watches are the repository's: it keeps them, rings them, and gives the Inbox its copy.
    const put = (id: string, paths: readonly string[], at: string | null) =>
      onRepo(s, "repo watch", (a) =>
        WatchesClient.putWatch(a, repo.repoId, id, { ref: at, paths }),
      );
    if (act === "watch") {
      await put(watchId(glob, on), [glob], on ?? null);
      return to();
    }
    // The viewer's watches here: the repository's own list of them (at most its cap).
    const here = (
      await onRepo(s, "repo watches", (a) =>
        WatchesClient.listWatches(a, repo.repoId),
      )
    ).watches;
    const w = findWatch(
      here.map((x) => ({ id: x.watchId, paths: x.paths, ref: x.ref })),
      glob,
      on,
      base !== "" ? base : "main",
    );
    if (w !== undefined) {
      const rest = w.paths.filter((p) => p !== glob && p !== `${glob}**`);
      if (rest.length === 0)
        await onRepo(s, "repo unwatch", (a) =>
          WatchesClient.deleteWatch(a, repo.repoId, w.id),
        );
      else await put(w.id, rest, w.ref);
    }
    return to();
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return to(e.message);
  }
};
