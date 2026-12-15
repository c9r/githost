import type { APIRoute } from "astro";
import { download } from "../../../../../lib/code/download";
import { repoParam } from "../../../../../lib/format";
import { readRepo } from "../../../../../lib/repo/read";
import {
  downloadRelease,
  downloadPath,
} from "../../../../../lib/repo/releases";

/**
 * A release's asset, `<tag>/<name>` (GitHub's browser_download_url: the tag may hold slashes, the
 * name is the last segment), streamed from RepoService with its attachment disposition. 4
 * subrequests at most: the repository (2), its release (1), the stream (1).
 */
export const GET: APIRoute = async ({ params, locals }) => {
  const segments = (params.path ?? "").split("/");
  const name = segments.pop() ?? "";
  const tag = segments.join("/");
  const s = locals.services;
  return download(async () => {
    const r = await readRepo(s, repoParam(params));
    if (r.moved)
      return new Response(null, {
        status: 301,
        headers: { location: downloadPath(r.fullName, tag, name) },
      });
    if (tag === "" || name === "")
      return new Response("404: Not Found\n", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    return downloadRelease(s, r.repoId, tag, name);
  });
};
