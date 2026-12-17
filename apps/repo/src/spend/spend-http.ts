// The spend aspect's HTTP surface (spend-routes.ts): auth's tell of an agent's spend on an issue here, and
// the read of it for the standing page and the issue sidebar.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { can } from "../repo/can.ts";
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
  if (route.path === "/spend/rules") {
    await can(access, "issues:read");
    const limit = SpendOps.parseRulesLimit(url.searchParams);
    if (limit === null)
      throw new HttpError({ status: 400, message: "Not a spend query" });
    return json(SpendOps.listRules(access, limit));
  }
  if (route.path === "/spend/rule") {
    const body = SpendOps.parseRule(await request.json());
    if (body === null)
      throw new HttpError({ status: 400, message: "Not an agent's spend" });
    SpendOps.tellRule(access, body);
    return new Response(null, { status: 204 });
  }
  if (route.path === "/spend/spent") {
    const body = SpendOps.parseSpent(await request.json());
    if (body === null)
      throw new HttpError({ status: 400, message: "Not a budget used up" });
    await SpendOps.tellSpent(access, body, Date.now());
    return new Response(null, { status: 204 });
  }
  if (route.method === "GET") {
    await can(access, "issues:read");
    const q = SpendOps.parseList(url.searchParams);
    if (q === null)
      throw new HttpError({ status: 400, message: "Not a spend query" });
    return json(SpendOps.listSpend(access, q));
  }
  const body = SpendOps.parseGoal(await request.json());
  if (body === null)
    throw new HttpError({ status: 400, message: "Not an agent's spend" });
  return json(await SpendOps.tellGoal(access, body));
}

export { routeSpend };
