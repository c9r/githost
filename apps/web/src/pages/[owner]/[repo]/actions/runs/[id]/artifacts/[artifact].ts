// An artifact's ZIP: what the run page's Artifacts list links. Two calls: the repository's name
// (the directory, 1), then repo's CI service with the viewer's seal (CiServiceClient.
// downloadArtifact, 1), whose body passes through unread (lib/code/shape.ts bodyOf). repo decides
// who reads it; one nobody may read is "404: Not Found", an expired one 410. The run in the URL is
// GitHub's shape: the artifact's id alone names it.
// Served by web rather than api's GET /api/v3/…/actions/artifacts/:id/zip, which takes only a
// bearer: a browser's link carries the session cookie, which web turns into the seal.
import type { APIRoute } from "astro";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { downloadArtifact } from "@githost/repo/ci-service-client";
import { download } from "../../../../../../../lib/code/download";
import { bodyOf } from "../../../../../../../lib/code/shape";

const notFound = () =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

export const GET: APIRoute = async ({ params, locals }) =>
  download(async () => {
    const artifactId = params.artifact ?? "";
    if (!/^[1-9]\d{0,15}$/.test(artifactId)) throw notFound();
    const s = locals.services;
    const [e, dir] = await Promise.all([s.env(), s.directory()]);
    s.budget.spend("directory repo by name");
    const repo = await repoByName(dir, params.owner ?? "", params.repo ?? "");
    if (repo === undefined || repo.redirected) throw notFound();
    const zip = await s.withSeal((on) => {
      s.budget.spend("repo ci artifact download");
      return downloadArtifact(
        { RepoService: e.RepoService, token: on ?? undefined },
        repo.id,
        Number(artifactId),
      );
    });
    if (zip.body === null) throw notFound();
    const headers = new Headers({
      "content-type": "application/zip",
      "cache-control": "private, no-store",
    });
    for (const h of ["content-length", "content-disposition"]) {
      const v = zip.headers.get(h);
      if (v !== null) headers.set(h, v);
    }
    return new Response(bodyOf(zip.body), { headers });
  });
