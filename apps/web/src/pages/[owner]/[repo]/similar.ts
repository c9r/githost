import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import { repoParam } from "../../../lib/format";
import { onRepo } from "../../../lib/repo/collab";
import { readRepo } from "../../../lib/repo/read";

/**
 * New issue's hint (islands/SimilarIssues): `GET …/similar?similar=<title>` answers
 * `{similar: [{number, title, pull}]}`, the open issues and pull requests whose titles are like it,
 * the most alike first (repo's /issues/similar, at most 5). A repository moved or unreadable answers as repo does.
 *
 * Calls: the repository (2, its id), then its similar read (1). At most 3.
 */
export const GET: APIRoute = async ({ params, url, locals }) => {
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  const title = (url.searchParams.get("similar") ?? "").trim().slice(0, 256);
  if (title === "") return json(200, { similar: [] });
  const s = locals.services;
  try {
    const repo = await readRepo(s, repoParam(params));
    if (repo.moved) return json(404, { message: "the repository has moved" });
    const found = await onRepo(s, "repo similar issues", (a) =>
      IssuesClient.similar(a, repo.repoId, { title }),
    );
    return json(200, {
      similar: found.items.map((f) => ({
        number: f.number,
        title: f.title,
        pull: f.isPull,
      })),
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
