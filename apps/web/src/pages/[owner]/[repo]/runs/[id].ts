// GitHub's check run URL, `/<owner>/<repo>/runs/<id>` (the API's html_url for a check run that
// isn't a job's): the commit it reports on, whose page lists its checks. On repo's CI client: the
// repository (2) and the check (1).
import { HttpError } from "@githost/lib/http-error";
import * as CiClient from "@githost/repo/ci-client";
import type { APIRoute } from "astro";
import { commitPath, repoParam, repoPath } from "../../../../lib/format";
import { onRepo } from "../../../../lib/repo/collab";
import { readRepo } from "../../../../lib/repo/read";

const notFound = (): Response =>
  new Response("Not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

export const GET: APIRoute = async ({ params, locals }) => {
  const repo = repoParam(params);
  const id = params.id ?? "";
  if (!/^\d+$/.test(id)) return notFound();
  const s = locals.services;
  try {
    const found = await readRepo(s, repo);
    // A renamed or transferred repository: the same check run at its new name.
    if (found.moved)
      return new Response(null, {
        status: 301,
        headers: { location: `${repoPath(found.fullName)}/runs/${id}` },
      });
    const check = await onRepo(s, "repo ci check", (a) =>
      CiClient.getCheck(a, found.repoId, Number(id)),
    );
    return new Response(null, {
      status: 302,
      headers: { location: commitPath(repo, check.headOid) },
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return notFound();
    throw e;
  }
};
