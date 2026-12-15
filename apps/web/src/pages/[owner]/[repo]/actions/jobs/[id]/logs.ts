// A job's whole log, as text: what the job page's "View the raw log" links. One call past the
// repository's name (the directory, 1): repo's CI service streams the stored log with the viewer's
// seal (CiServiceClient.downloadJobLog), and its body passes through (lib/code/shape.ts bodyOf),
// never read here. repo decides who reads it; a log nobody may read, or none, is "404: Not Found", an expired one 410.
// Served by web rather than api's GET /api/v3/…/actions/jobs/:id/logs, which takes only a bearer:
// a browser's link carries the session cookie, which web turns into the seal.
import type { APIRoute } from "astro";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { downloadJobLog } from "@githost/repo/ci-service-client";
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
    const log = await s.withSeal((on) => {
      s.budget.spend("repo ci job log download");
      return downloadJobLog(
        { RepoService: e.RepoService, token: on ?? undefined },
        repo.id,
        Number(jobId),
      );
    });
    return new Response(bodyOf(log.body), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(log.size),
        "content-disposition": "inline",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  });
