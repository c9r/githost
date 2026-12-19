import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { uploadFile } from "@githost/repo/commits-service-client";
import { repoParam } from "../../../../lib/format";
import { MAX_FILE_BYTES } from "../../../../lib/repo/file-writes";
import { readRepo } from "../../../../lib/repo/read";

/**
 * One file chosen on "Upload files", sent by the page's script before its commit
 * (githost/githost#286): `?ref=<branch>`, the body its bytes. Streamed through to RepoService,
 * which stores it as a pack of its one blob, so nothing here or in the repository's object holds it
 * whole. Answers `{id, blob, size}`; the page's commit names the file by `id`. Signed in, a writer.
 *
 * Calls: the repository (2, its id), then RepoService's upload (1).
 */
export const POST: APIRoute = async ({ params, request, url, locals }) => {
  const said = (status: number, message: string) =>
    Response.json({ message }, { status });
  const s = locals.services;
  if (locals.me === null) return said(401, "Sign in again, then commit.");
  const ref = (url.searchParams.get("ref") ?? "").replace(/^refs\/heads\//, "");
  if (ref === "") return said(422, "Pick a branch to upload to.");
  const length = request.headers.get("Content-Length");
  const size =
    length !== null && /^\d{1,9}$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(size))
    return said(411, "The file's size didn't come with it. Try again.");
  if (size > MAX_FILE_BYTES)
    return said(
      413,
      "A file from the page is at most 25 MiB. Push larger files with git.",
    );
  try {
    const repo = await readRepo(s, repoParam(params));
    if (repo.moved)
      return said(409, "The repository has moved: upload from its new page.");
    const { RepoService } = await s.env();
    const body = request.body ?? new Response(new Uint8Array(0)).body!;
    const uploaded = await s.withSeal((on) => {
      if (on === null)
        throw new HttpError({
          status: 401,
          message: "Sign in again, then commit.",
        });
      s.budget.spend("repo upload file");
      return uploadFile(
        { RepoService, token: on },
        repo.repoId,
        ref,
        size,
        body,
      );
    });
    return Response.json(uploaded, { status: 201 });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return said(e.status, e.message);
    console.error("upload: a file didn't store", e);
    return said(502, "That file didn't upload. Try again in a moment.");
  }
};
