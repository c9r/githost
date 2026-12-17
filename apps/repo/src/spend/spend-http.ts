// The spend aspect's HTTP surface (spend-routes.ts): auth's tell of an agent's spend on an issue here.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { SPEND_ROUTES } from "./spend-routes.ts";
import * as SpendOps from "./spend-ops.ts";

async function routeSpend(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(SPEND_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const body = SpendOps.parseGoal(await request.json());
  if (body === null)
    throw new HttpError({ status: 400, message: "Not an agent's spend" });
  return json(await SpendOps.tellGoal(access, body));
}

export { routeSpend };
