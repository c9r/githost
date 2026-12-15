import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import { formText } from "../../../lib/form";
import { repoParam } from "../../../lib/format";
import { gap } from "../../../lib/gaps";
import { readRepo } from "../../../lib/repo/read";
import { backPath, findWatch, watchId } from "../../../lib/watch";

/** How many of the viewer's watches Unwatch looks through (one page of the Inbox's). */
const WATCHES_READ = 100;

/**
 * Watch or Unwatch, from the button on a file, folder, project or board page: `glob` is what the
 * page shows, `ref` the branch when it isn't the default. Watching makes a watch of its own for
 * that glob; unwatching takes the glob out of whichever of the person's watches has it (a watch
 * made elsewhere with more paths keeps the rest). Back to the page either way; a refusal comes back
 * as `watch_error` for the page to say.
 *
 * Calls: the repository (2, its id); then Watch's put (1), or Unwatch's read of the viewer's
 * watches (1) and its put or delete (1). At most 4.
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
    const e = await s.env();
    const inbox = <T>(
      what: string,
      call: (access: InboxClient.DomainAccess) => Promise<T>,
    ) =>
      s.withSeal((seal) => {
        s.budget.spend(what);
        return call({ InboxDomain: e.InboxDomain, token: seal ?? undefined });
      });
    const put = (id: string, paths: readonly string[], at: string | null) =>
      inbox("inbox watch", (a) =>
        InboxClient.putWatch(a, { accountId }, id, {
          repoId: repo.repoId,
          ref: at,
          paths,
        }),
      );
    if (act === "watch") {
      await put(watchId(glob, on), [glob], on ?? null);
      return to();
    }
    // The viewer's watches here, from the first page of all of theirs: past it, one isn't found
    // until the Inbox reads watches by repository (watches).
    const page = await inbox("inbox watches", (a) =>
      InboxClient.watches(
        a,
        { accountId },
        { cursor: null, limit: WATCHES_READ },
      ),
    );
    const here = gap(
      "watches",
      page.watches.filter((x) => x.repoId === repo.repoId),
    );
    const w = findWatch(
      here.map((x) => ({ id: x.watchId, paths: x.paths, ref: x.ref })),
      glob,
      on,
      base !== "" ? base : "main",
    );
    if (w !== undefined) {
      const rest = w.paths.filter((p) => p !== glob && p !== `${glob}**`);
      if (rest.length === 0)
        await inbox("inbox unwatch", (a) =>
          InboxClient.deleteWatch(a, { accountId }, w.id),
        );
      else await put(w.id, rest, w.ref);
    }
    return to();
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return to(e.message);
  }
};
