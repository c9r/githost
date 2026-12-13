import type { APIRoute } from "astro";
import { formText } from "../lib/form";
import { SEEN_COOKIE } from "../lib/page";

/** "Mark all as seen": remember the feed cursor the person has caught up to. */
export const POST: APIRoute = async ({ request, cookies, redirect, url }) => {
  const cursor = formText(await request.formData(), "cursor");
  if (cursor)
    cookies.set(SEEN_COOKIE, cursor, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: url.protocol === "https:",
      maxAge: 60 * 60 * 24 * 365,
    });
  return redirect(
    `/?${new URLSearchParams({ done: "Marked as seen. New activity will show up here." })}`,
    303,
  );
};
