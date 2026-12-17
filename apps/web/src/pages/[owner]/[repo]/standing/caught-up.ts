import type { APIRoute } from "astro";
import { formText } from "../../../../lib/form";
import { markFeedSeen } from "../../../../lib/inbox/read";

/**
 * "I'm caught up" on a repository's standing: move the viewer's one marker (lib/standing/since.ts) to the
 * moment the page they read was drawn, so what happened while they read still shows next time. It
 * never moves back. One call; a stranger is sent back with nothing changed.
 */
export const POST: APIRoute = async ({ request, locals, params, redirect }) => {
  const form = await request.formData();
  const at = Number(formText(form, "at"));
  const back = `/${params.owner ?? ""}/${params.repo ?? ""}/standing`;
  if (
    locals.me === null ||
    !Number.isSafeInteger(at) ||
    at <= 0
  )
    return redirect(back, 303);
  await markFeedSeen(locals.services, at);
  return redirect(back, 303);
};
