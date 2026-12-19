import type { APIRoute } from "astro";
import {
  DIFF_WS_COOKIE,
  DIFF_WS_MAX_AGE,
  chosenBack,
} from "../../lib/diff-view";
import { formText } from "../../lib/form";

/**
 * A diff's whitespace switch (components/DiffOptions.astro): remember the reader's choice and send
 * them back to the page they were on, its address saying the choice (lib/diff-view.ts). No calls.
 */
export const POST: APIRoute = async ({ request, cookies, redirect, url }) => {
  const form = await request.formData();
  const hidden = formText(form, "w") === "1";
  cookies.set(DIFF_WS_COOKIE, hidden ? "1" : "0", {
    path: "/",
    maxAge: DIFF_WS_MAX_AGE,
    sameSite: "lax",
    secure: url.protocol === "https:",
    httpOnly: true,
  });
  return redirect(chosenBack(formText(form, "back"), hidden), 303);
};
