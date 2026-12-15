// The overlap aspect's HTTP surface: can() once at the edge (contents:read), then a read of the
// path index. Exactly one of ?ref=, ?path=, ?pull= says what's asked; anything else is a 400.
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as OverlapOps from "./overlap-ops.ts";
import { OVERLAP_ROUTES } from "./overlap-routes.ts";

async function routeOverlap(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(OVERLAP_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  await can(access, "contents:read");
  const q = (name: string): string | null => {
    const v = url.searchParams.get(name);
    return v === null || v === "" ? null : v;
  };
  const ref = q("ref");
  const path = q("path");
  const pull = Parse.queryInt(url, "pull");
  if (pull !== undefined && ref === null && path === null)
    return json(OverlapOps.forPull(access, pull));
  if (ref !== null && pull === undefined)
    return json(OverlapOps.byRef(access, ref, path));
  if (path !== null && ref === null && pull === undefined)
    return json(OverlapOps.byPath(access, path));
  return Parse.contract(
    "give exactly one of ref (with an optional path), path, pull",
  );
}

export { routeOverlap };
