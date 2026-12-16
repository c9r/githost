// A running job's log as it grows, for the job page's island (islands/JobLog.tsx), same origin:
// `GET …/actions/jobs/<id>/live?after=<part>` answers a JobLogTick (lib/ci/read.ts): the job's
// state and steps, the log's text since that part, and where the log stands. Served by web, not
// api's GET /api/v3/…/logs/live, for the reason ./logs.ts gives: api takes only a bearer, and a
// page has only its session cookie.
//
// repo decides who reads it; a job the viewer can't read, or none, is 404.
//
// Bounds, in subrequests: 3 (the directory's repository by name, the job, its live log's page).
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { jobLogTick } from "../../../../../../lib/ci/read";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
const notFound = () => json(404, { message: "Not Found" });

export const GET: APIRoute = async ({ params, url, locals }) => {
  const jobId = params.id ?? "";
  const after = url.searchParams.get("after") ?? "0";
  if (!/^[1-9]\d{0,15}$/.test(jobId)) return notFound();
  if (!/^\d{1,6}$/.test(after))
    return json(400, { message: "after is a part's number" });
  const s = locals.services;
  try {
    const dir = await s.directory();
    s.budget.spend("directory repo by name");
    const repo = await repoByName(dir, params.owner ?? "", params.repo ?? "");
    if (repo === undefined || repo.redirected) return notFound();
    const tick = await jobLogTick(s, repo.id, Number(jobId), Number(after));
    return tick === null ? notFound() : json(200, tick);
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return e.status === 401 || e.status === 403
        ? notFound()
        : json(e.status, { message: e.message });
    throw e;
  }
};
