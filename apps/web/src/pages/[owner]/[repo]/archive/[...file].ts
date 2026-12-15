import type { APIRoute } from "astro";
import { download } from "../../../../lib/code/download";
import { repoParam } from "../../../../lib/format";

/** `<ref>.zip` or `<ref>.tar.gz`: the tree at the ref, as a download (HEAD answers its headers). */
const handle: APIRoute = async ({ params, request, locals }) => {
  const file = params.file ?? "";
  const m = /^(.+)\.(zip|tar\.gz)$/.exec(file);
  if (m === null)
    return new Response("404: Not Found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  const code = await locals.services.code();
  const method = request.method === "HEAD" ? "HEAD" : "GET";
  return download(() =>
    code.archive(
      repoParam(params),
      m[1]!,
      m[2] === "zip" ? "zip" : "tar.gz",
      method,
    ),
  );
};

export const GET = handle;
export const HEAD = handle;
