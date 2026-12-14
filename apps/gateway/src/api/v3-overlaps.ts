// Overlaps (V3, githost's own; GitHub has none): who else is changing these files right now.
// docs/api/record.md "Overlaps". From the Repo DO's overlap index (overlap/store.ts): the paths each
// active branch and pull request changes, from their pushes. One Repo DO call, ≤ 50 rows.
import { repoHtmlUrl } from "../accounts/names";
import type { Hit } from "../overlap/store";
import { API_ROWS } from "../overlap/store";
import { query } from "../issues/http";
import { iso } from "./shapes";
import { ghFail, ghJson, routeRepo, type Route, type V3Ctx } from "./v3";

const R = "/repos/:owner/:repo";

/** A branch name or a full ref: `fix/x`, `refs/heads/fix/x`, `refs/pull/7/head`. */
const fullRef = (r: string) => (r.startsWith("refs/") ? r : `refs/heads/${r}`);

/**
 * `GET /repos/:owner/:repo/overlaps?ref=…` (other work sharing paths with that branch or pull
 * request) or `?path=…` (every active branch changing that path), or both (that path, other
 * than that ref). Newest push first, ≤ per_page (default and most 50), with
 * `x-githost-truncated: true` when more share the paths. Repo DO 1.
 */
async function listOverlaps(c: V3Ctx): Promise<Response> {
  const ref = query(c.url, "ref");
  const path = query(c.url, "path");
  if (ref === undefined && path === undefined)
    ghFail(422, "ref or path is required", {
      errors: [{ resource: "Overlap", field: "ref", code: "missing_field" }],
    });
  const per = Number(c.url.searchParams.get("per_page") ?? API_ROWS);
  const limit =
    Number.isFinite(per) && per >= 1
      ? Math.min(Math.floor(per), API_ROWS)
      : API_ROWS;
  const page = await c.repo.overlaps(
    {
      ...(ref === undefined ? {} : { ref: fullRef(ref) }),
      ...(path === undefined ? {} : { path }),
    },
    limit,
  );
  const html = repoHtmlUrl(c.origin, routeRepo(c));
  const res = ghJson(page.hits.map((h: Hit) => overlapShape(c, html, h)));
  // More work shares these paths than one answer holds: say so (docs/api/v3.md "Overlaps").
  if (page.more) res.headers.set("x-githost-truncated", "true");
  return res;
}

export function overlapShape(c: V3Ctx, html: string, h: Hit) {
  const branch = h.ref.startsWith("refs/heads/")
    ? h.ref.slice("refs/heads/".length)
    : null;
  const api = `${c.origin}/api/v3/repos/${encodeURIComponent(routeRepo(c).owner)}/${encodeURIComponent(routeRepo(c).name)}`;
  return {
    path: h.path,
    ref: h.ref,
    branch,
    pull_request:
      h.pr === null
        ? null
        : {
            number: h.pr,
            url: `${api}/pulls/${h.pr}`,
            html_url: `${html}/pull/${h.pr}`,
          },
    agent: { login: h.agent, type: h.agent_kind === "agent" ? "Bot" : "User" },
    on_behalf_of:
      h.agent_kind === "agent" && h.author !== h.agent
        ? { login: h.author }
        : null,
    pushed_at: iso(h.last_push_at),
  };
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: `${R}/overlaps`,
    action: "contents:read",
    handler: listOverlaps,
  },
];
