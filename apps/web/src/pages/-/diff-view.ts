import type { APIRoute } from "astro";
import {
  DIFF_SPLIT_COOKIE,
  DIFF_WS_COOKIE,
  DIFF_WS_MAX_AGE,
  chosenBack,
} from "../../lib/diff-view";
import { formText } from "../../lib/form";

/**
 * A diff's switches (components/DiffOptions.astro): remember the reader's choices, whitespace and
 * split, and send them back to the page they were on, its address saying the choices
 * (lib/diff-view.ts). No calls.
 */
export const POST: APIRoute = async ({ request, cookies, redirect, url }) => {
  const form = await request.formData();
  const choice = {
    hidden: formText(form, "w") === "1",
    split: formText(form, "diff") === "split",
  };
  const keep = (name: string, on: boolean) =>
    cookies.set(name, on ? "1" : "0", {
      path: "/",
      maxAge: DIFF_WS_MAX_AGE,
      sameSite: "lax",
      secure: url.protocol === "https:",
      httpOnly: true,
    });
  keep(DIFF_WS_COOKIE, choice.hidden);
  keep(DIFF_SPLIT_COOKIE, choice.split);
  return redirect(chosenBack(formText(form, "back"), choice), 303);
};
