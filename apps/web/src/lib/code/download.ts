// The download routes' refusals (pages/[owner]/[repo]/raw.ts, archive/[...file].ts): bytes or a
// short plain-text answer, never the app's pages, a redirect or a cookie. A read the viewer may not
// make is "Not Found", as a page says it.

import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error";

export async function download(
  read: () => Promise<Response>,
): Promise<Response> {
  try {
    return await read();
  } catch (e) {
    const status =
      e instanceof ApiError || e instanceof HttpError ? e.status : undefined;
    if (status === undefined || status >= 500) throw e;
    const shown = status === 401 || status === 403 ? 404 : status;
    return new Response(
      shown === 404
        ? "404: Not Found\n"
        : `${shown}: ${e instanceof Error ? e.message : ""}\n`,
      {
        status: shown,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      },
    );
  }
}
