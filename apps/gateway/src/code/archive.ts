// Archives (tar.gz, zip): the engine builds them with gix's worktree-archive and writes them to
// R2 under `tmp/<repo>/archive-<tree>-<prefix hash>.<ext>` (bounded bodies: never in its
// response); the Worker streams the object with one R2 get. The engine remembers what it
// uploaded, so a second request for the same tree and prefix costs no rebuild; `tmp/` expires
// (R2 lifecycle, docs/selfhost/deploy.md), and if the object is gone the engine rebuilds it (`force`).
// Cost: engine 1 + R2 get 1, or 2 + 2 when the object expired under a fresh marker.
import type { R2ObjectBody } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { packKey, sliced } from "../packstore";
import { bytesOf, codeJson } from "./engine";

export type ArchiveFormat = "tar.gz" | "zip";

export async function archiveResponse(
  env: Env,
  repo: string,
  packs: string[],
  commit: string,
  format: ArchiveFormat,
  name: string,
  method = "GET",
): Promise<Response> {
  const req = { commit, format, prefix: `${name}/` };
  let a = await codeJson<{ key: string; bytes: number; cached: boolean }>(
    env,
    repo,
    "archive",
    packs,
    req,
  );
  let obj =
    method === "HEAD"
      ? await env.packs.head(packKey(a.key))
      : await env.packs.get(packKey(a.key));
  if (obj === null) {
    a = await codeJson(env, repo, "archive", packs, { ...req, force: true });
    obj =
      method === "HEAD"
        ? await env.packs.head(packKey(a.key))
        : await env.packs.get(packKey(a.key));
    if (obj === null)
      return new Response("archive unavailable\n", { status: 503 });
  }
  const headers = {
    "content-type": format === "zip" ? "application/zip" : "application/x-gzip",
    "content-length": String(obj.size),
    "content-disposition": `attachment; filename=${name}.${format}`,
    etag: `"${a.key.split("/").pop()}"`,
    "x-githost-archive-cached": String(a.cached),
  };
  if (!("body" in obj)) return new Response(null, { headers });
  // R2 bodies arrive in small chunks, and each crosses every later hop on its own: a 1 GB archive
  // streamed at ~8.5 MB/s (#104). Re-sliced into 1 MiB BYOB reads, as the clone's packs are; a
  // FixedLengthStream keeps the content-length.
  const { readable, writable } = new FixedLengthStream(obj.size);
  void sliced(bytesOf((obj as R2ObjectBody).body))
    .pipeTo(writable)
    .catch(() => {});
  return new Response(readable, { headers });
}
