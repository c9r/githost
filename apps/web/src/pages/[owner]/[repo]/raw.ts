import type { APIRoute } from "astro";
import { download } from "../../../lib/code/download";
import { repoParam } from "../../../lib/format";

/**
 * A file's raw bytes at `?ref=` (the default branch when absent) and `?path=`, streamed as nothing
 * that can run (lib/code/shape.ts rawHeaders): what the file page's Raw and a README's images link.
 */
export const GET: APIRoute = async ({ params, url, locals }) => {
  const path = url.searchParams.get("path") ?? "";
  const asked = url.searchParams.get("ref") ?? "";
  const ref = asked === "" ? undefined : asked;
  const code = await locals.services.code();
  return download(() => code.raw(repoParam(params), { ref, path }));
};
