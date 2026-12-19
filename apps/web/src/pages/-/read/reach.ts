// What a comment box shows about an agent the draft mentions, same origin:
// `GET /-/read/reach?agent=<owner/name>&repo=<owner/name>` answers {login, state, goal, owner,
// funder, manage} (@githost/rest/reach, as api's GET /api/v3/users/:agent/reach), judged for the
// viewer on the repository the comment is in, or {login, state: "uncertain", owner} for someone
// outside. The comment form's script
// (components/collab/Reach.astro) asks once for each agent mentioned.
//
// `agent` may be a bare name: the repository owner's agent, as a comment's mention reads it.
// A repository the viewer can't read, an agent they may not see there, and a name that isn't an
// agent's all answer the same 404;
// signed out, 401 (the middleware).
//
// Bounds, in subrequests: 5 (rest's REACH_CALLS: the directory twice, the agent's Account, the
// repository's Tenant, and the goal's issue).
import { HttpError } from "@githost/lib/http-error";
import { agentReach } from "@githost/rest/reach";
import type { APIRoute } from "astro";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const agent = url.searchParams.get("agent") ?? "";
  const [owner = "", name = "", ...more] = (
    url.searchParams.get("repo") ?? ""
  ).split("/");
  if (agent === "" || owner === "" || name === "" || more.length > 0)
    return json(400, { message: "agent and repo (owner/name) are required" });
  const s = locals.services;
  try {
    const read = await s.withSeal(async (on) => {
      const e = await s.env();
      for (const what of [
        "directory repo and agent",
        "auth agent reach",
        "directory owner and tenant",
        "repo reach mentioned",
        "repo goal title",
      ])
        s.budget.spend(what);
      return agentReach(
        await s.rest(on),
        {
          auth: async () => ({
            AccountDomain: e.AccountDomain,
            token: await s.claimOn("auth", "reach", on),
          }),
          tenant: async () => ({
            TenantDomain: e.TenantDomain,
            token: await s.claimOn("repo", "reach", on),
          }),
        },
        { owner, name },
        agent,
      );
    });
    return json(200, read);
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
