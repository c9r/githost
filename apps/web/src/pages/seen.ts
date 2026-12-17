import type { APIRoute } from "astro";
import { formText } from "../lib/form";
import { markFeedSeen } from "../lib/inbox/read";

/** "I'm caught up": move the person's feed marker to the newest event they were shown (one call). */
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const at = Number(formText(await request.formData(), "at"));
  if (locals.me !== null && Number.isFinite(at) && at > 0)
    await markFeedSeen(locals.services, at);
  return redirect(
    `/?${new URLSearchParams({ done: "You’re caught up. What happens from now shows here next time." })}`,
    303,
  );
};
