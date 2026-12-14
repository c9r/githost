// Push hooks (src/pushhooks/; githost's own, GitHub has none): what the repository's
// .githost/register.ts registered, and every hook run githost witnessed, newest first.
// docs/using/hooks.md. One Repo DO call, ≤ 100 runs.
import { iso } from "./shapes";
import { ghJson, type Route, type V3Ctx } from "./v3";

const R = "/repos/:owner/:repo";

/** `GET /repos/:owner/:repo/push-hooks?per_page=` (≤ 100, default 30). Repo DO 1. */
async function listPushHooks(c: V3Ctx): Promise<Response> {
  const per = Number(c.url.searchParams.get("per_page") ?? 30);
  const limit =
    Number.isFinite(per) && per >= 1 ? Math.min(Math.floor(per), 100) : 30;
  const got = await c.repo.pushHookRunList(limit);
  const reg = got.registration;
  return ghJson({
    registration:
      reg === null
        ? null
        : {
            githost_tree: reg.tree,
            register_sha: reg.bundle,
            hooks: reg.hooks,
            builtins: reg.builtins,
          },
    // New register.ts files registered today (UTC), of the day's limit (docs/using/hooks.md).
    registering: {
      today: got.registering.count,
      limit: got.registering.limit,
      resets_at: iso(got.registering.resets),
    },
    runs: got.runs.map((r) => ({
      id: r.seq,
      ref: r.ref,
      before: r.old,
      after: r.new,
      hook: r.hook,
      event: r.event,
      outcome: r.outcome,
      message: r.message,
      duration_ms: r.ms,
      register_sha: r.bundle,
      pusher: { login: r.agent },
      created_at: iso(r.at),
    })),
  });
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/push-hooks`,
    action: "contents:read",
    handler: listPushHooks,
  },
];
