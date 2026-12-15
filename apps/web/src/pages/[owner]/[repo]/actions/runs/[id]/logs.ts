// A run's logs as one ZIP: what the run page's "Download all logs (ZIP)" links, its latest attempt's
// or, with ?attempt=<n>, an earlier one's. Two calls: the repository's name (the directory, 1), then
// repo's CI service with the viewer's seal (CiServiceClient.downloadRunLogs, 1), which builds the
// ZIP on its first download and answers as api's GET /api/v3/…/actions/runs/:id/logs does: a 302
// to a presigned download valid a minute, or the ZIP's bytes, which pass through unread (lib/code/
// shape.ts bodyOf); while another download builds it, 202 and when to try again. repo decides who
// reads it; a run nobody may read, or one still running, is "404: Not Found", an expired one 410.
// Served by web rather than api, which takes only a bearer: a browser's link carries the session
// cookie, which web turns into the seal.
import type { APIRoute } from "astro";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  downloadRunLogs,
  runLogsFilename,
} from "@githost/repo/ci-service-client";
import { download } from "../../../../../../lib/code/download";
import { bodyOf } from "../../../../../../lib/code/shape";

const notFound = () =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

export const GET: APIRoute = async ({ params, locals, url }) =>
  download(async () => {
    const runId = params.id ?? "";
    const attempt = url.searchParams.get("attempt");
    if (
      !/^[1-9]\d{0,15}$/.test(runId) ||
      (attempt !== null && !/^[1-9]\d{0,5}$/.test(attempt))
    )
      throw notFound();
    const s = locals.services;
    const [e, dir] = await Promise.all([s.env(), s.directory()]);
    s.budget.spend("directory repo by name");
    const repo = await repoByName(dir, params.owner ?? "", params.repo ?? "");
    if (repo === undefined || repo.redirected) throw notFound();
    const logs = await s.withSeal((on) => {
      s.budget.spend("repo ci run logs download");
      return downloadRunLogs(
        { RepoService: e.RepoService, token: on ?? undefined },
        repo.id,
        Number(runId),
        attempt === null ? undefined : Number(attempt),
      );
    });
    switch (logs.kind) {
      case "redirect":
        return new Response(null, {
          status: 302,
          headers: { location: logs.url, "cache-control": "no-store" },
        });
      case "building":
        return new Response(
          "202: The run's logs are being prepared; try again in a few seconds.\n",
          {
            status: 202,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "retry-after": String(logs.retryAfter),
              "cache-control": "no-store",
            },
          },
        );
      case "zip":
        return new Response(bodyOf(logs.body), {
          headers: {
            "content-type": "application/zip",
            "content-length": String(logs.size),
            "content-disposition":
              "attachment; filename=" + runLogsFilename(Number(runId)),
            "cache-control": "private, no-store",
          },
        });
    }
  });
