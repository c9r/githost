import type { APIRoute } from "astro";
import { ApiError } from "../../../lib/api";
import { formText } from "../../../lib/form";
import { repoParam } from "../../../lib/format";
import { backPath, findWatch, watchId } from "../../../lib/watch";

/**
 * Watch or Unwatch, from the button on a file, folder, project or board page: `glob` is what the
 * page shows, `ref` the branch when it isn't the default. Watching makes a watch of its own for
 * that glob; unwatching takes the glob out of whichever of the person's watches has it (a watch
 * made elsewhere with more paths keeps the rest). Back to the page either way; a refusal comes back
 * as `watch_error` for the page to say.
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
  if (locals.me === null)
    return redirect(`/signin?next=${encodeURIComponent(back)}`, 303);
  if (glob === "" || (act !== "watch" && act !== "unwatch"))
    return to("That isn't something to watch.");
  const on = ref !== "" ? ref : undefined;
  try {
    if (act === "watch") {
      await locals.api.putWatch(
        name,
        watchId(glob, on),
        on !== undefined ? { paths: [glob], ref: on } : { paths: [glob] },
      );
      return to();
    }
    const w = findWatch(
      await locals.api.watches(name),
      glob,
      on,
      base !== "" ? base : "main",
    );
    if (w !== undefined) {
      const rest = w.paths.filter((p) => p !== glob && p !== `${glob}**`);
      if (rest.length === 0) await locals.api.unwatch(name, w.id);
      else
        await locals.api.putWatch(
          name,
          w.id,
          w.ref !== null ? { paths: rest, ref: w.ref } : { paths: rest },
        );
    }
    return to();
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return to(e.message);
  }
};
