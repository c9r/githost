import type { APIRoute } from "astro";
import { formText } from "../../../../lib/form";
import { markSeen } from "../../../../lib/inbox/read";
import { standingMark } from "../../../../lib/standing/since";

/**
 * "I'm caught up" on a repository's standing: move the viewer's marker (lib/standing/since.ts) to the
 * moment the page they read was drawn, so what happened while they read still shows next time. It
 * never moves back. One call; a stranger is sent back with nothing changed.
 */
export const POST: APIRoute = async ({ request, locals, params, redirect }) => {
  const form = await request.formData();
  const at = Number(formText(form, "at"));
  const repoId = Number(formText(form, "repo"));
  const back = `/${params.owner ?? ""}/${params.repo ?? ""}/standing`;
  if (
    locals.me === null ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    !Number.isSafeInteger(repoId) ||
    repoId <= 0
  )
    return redirect(back, 303);
  await markSeen(locals.services, standingMark(repoId), at);
  return redirect(back, 303);
};
