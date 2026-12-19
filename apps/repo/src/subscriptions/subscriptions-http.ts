// The subscriptions aspect's HTTP surface: can() once at the edge (metadata:read: whoever sees the
// repository may watch it), then SubscriptionsOps.
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { actingOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Subscriptions from "./subscriptions.ts";
import * as SubscriptionsOps from "./subscriptions-ops.ts";
import { SUBSCRIPTIONS_ROUTES } from "./subscriptions-routes.ts";

async function routeSubscriptions(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(
    SUBSCRIPTIONS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const answer = await can(access, "metadata:read");
  if (route.path === "/subscribers")
    return json(
      await SubscriptionsOps.list(access, {
        after: Parse.queryInt(url, "after") ?? 0,
        limit: Parse.queryLimit(url, Subscriptions.MAX_PAGE),
        skip: skipParam(url),
      }),
    );
  const acting = actingOf(access, answer);
  if (route.method === "GET")
    return json(SubscriptionsOps.read(access, acting));
  if (route.method === "PUT")
    return json(SubscriptionsOps.subscribe(access, acting, now));
  SubscriptionsOps.unsubscribe(access, acting, now);
  return new Response(null, { status: 204 });
}

export { routeSubscriptions };
