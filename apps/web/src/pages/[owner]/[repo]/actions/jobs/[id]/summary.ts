// A job's step summary as the Markdown it wrote: what the job page links when it's too long to draw.
// As ./logs.ts: the repository's name (the directory, 1), then repo's CI service with the viewer's
// seal (CiServiceClient.downloadJobSummary, 1), its body passed through. One nobody may read, or
// none, is "404: Not Found". As plain text, so a browser shows it and runs nothing in it.
import type { APIRoute } from "astro";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { downloadJobSummary } from "@githost/repo/ci-service-client";
import { download } from "../../../../../../lib/code/download";
import { bodyOf } from "../../../../../../lib/code/shape";

const notFound = () =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

export const GET: APIRoute = async ({ params, locals }) =>
  download(async () => {
    const jobId = params.id ?? "";
    if (!/^[1-9]\d{0,15}$/.test(jobId)) throw notFound();
    const s = locals.services;
    const [e, dir] = await Promise.all([s.env(), s.directory()]);
    s.budget.spend("directory repo by name");
    const repo = await repoByName(dir, params.owner ?? "", params.repo ?? "");
    if (repo === undefined || repo.redirected) throw notFound();
    const summary = await s.withSeal((on) => {
      s.budget.spend("repo ci job summary");
      return downloadJobSummary(
        { RepoService: e.RepoService, token: on ?? undefined },
        repo.id,
        Number(jobId),
      );
    });
    return new Response(bodyOf(summary.body), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(summary.size),
        "content-disposition": "inline",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  });
