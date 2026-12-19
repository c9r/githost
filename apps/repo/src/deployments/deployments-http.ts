// The deployments aspect's handlers: every route of DEPLOYMENTS_ROUTES, matched within its own table.
// A body this deploy can't read is a 400 contract error; a value out of range is 422 validation
// (deployments-ops.ts).
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { STATES } from "./deployments.ts";
import type * as Deployments from "./deployments.ts";
import * as DeploymentsOps from "./deployments-ops.ts";
import { DEPLOYMENTS_ROUTES } from "./deployments-routes.ts";

/** How many a page answers when the caller doesn't say. */
const DEFAULT_LIMIT = 30;

function payloadOf(v: unknown): Deployments.Payload | undefined {
  if (v === undefined || typeof v === "string") return v;
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    return Parse.record(v);
  return Parse.contract("payload must be an object or a string");
}

function parseCreate(body: unknown): Deployments.Create {
  const b = Parse.record(body);
  return {
    ref: Parse.str(b["ref"], "ref"),
    task: Parse.optStr(b["task"], "task"),
    autoMerge: Parse.optBool(b["autoMerge"], "autoMerge"),
    requiredContexts: Parse.optStrs(b["requiredContexts"], "requiredContexts"),
    payload: payloadOf(b["payload"]),
    environment: Parse.optStr(b["environment"], "environment"),
    description: Parse.nullableStr(b["description"], "description"),
    transientEnvironment: Parse.optBool(
      b["transientEnvironment"],
      "transientEnvironment",
    ),
    productionEnvironment: Parse.optBool(
      b["productionEnvironment"],
      "productionEnvironment",
    ),
  };
}

function parseStatus(body: unknown): Deployments.StatusCreate {
  const b = Parse.record(body);
  return {
    state: Parse.oneOf(STATES, b["state"], "state"),
    targetUrl: Parse.optStr(b["targetUrl"], "targetUrl"),
    logUrl: Parse.optStr(b["logUrl"], "logUrl"),
    description: Parse.optStr(b["description"], "description"),
    environment: Parse.optStr(b["environment"], "environment"),
    environmentUrl: Parse.optStr(b["environmentUrl"], "environmentUrl"),
    autoInactive: Parse.optBool(b["autoInactive"], "autoInactive"),
  };
}

function parsePut(body: unknown): Deployments.EnvironmentPut {
  const b = Parse.record(body);
  return { rules: Parse.optStrs(b["rules"], "rules") ?? [] };
}

/** A filter from the query string: undefined when absent. */
const filter = (url: URL, name: string): string | undefined =>
  url.searchParams.get(name) ?? undefined;

async function routeDeployments(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    DEPLOYMENTS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const deploymentId = (): number => Parse.numberParam(params, "deploymentId");
  const name = (): string => Parse.param(params, "name");
  switch (route.method + " " + route.path) {
    case "GET /deployments":
      return json(
        await DeploymentsOps.listDeployments(access, {
          sha: filter(url, "sha"),
          ref: filter(url, "ref"),
          task: filter(url, "task"),
          environment: filter(url, "environment"),
          before: Parse.queryInt(url, "before"),
          limit: Parse.queryLimit(url, DEFAULT_LIMIT),
          skip: skipParam(url),
        }),
      );
    case "POST /deployments":
      return json(
        await DeploymentsOps.createDeployment(
          access,
          parseCreate(await readBody(request)),
          now,
        ),
        201,
      );
    case "GET /deployments/:deploymentId(\\d+)":
      return json(await DeploymentsOps.getDeployment(access, deploymentId()));
    case "DELETE /deployments/:deploymentId(\\d+)":
      await DeploymentsOps.deleteDeployment(access, deploymentId());
      return new Response(null, { status: 204 });
    case "GET /deployments/:deploymentId(\\d+)/statuses":
      return json(
        await DeploymentsOps.listStatuses(access, deploymentId(), {
          before: Parse.queryInt(url, "before"),
          limit: Parse.queryLimit(url, DEFAULT_LIMIT),
          skip: skipParam(url),
        }),
      );
    case "POST /deployments/:deploymentId(\\d+)/statuses":
      return json(
        await DeploymentsOps.createStatus(
          access,
          deploymentId(),
          parseStatus(await readBody(request)),
          now,
        ),
        201,
      );
    case "GET /deployments/:deploymentId(\\d+)/statuses/:statusId(\\d+)":
      return json(
        await DeploymentsOps.getStatus(
          access,
          deploymentId(),
          Parse.numberParam(params, "statusId"),
        ),
      );
    case "GET /environments":
      return json(
        await DeploymentsOps.listEnvironments(access, {
          limit: Parse.queryLimit(url, DEFAULT_LIMIT),
          skip: skipParam(url),
        }),
      );
    case "GET /environments/:name":
      return json(await DeploymentsOps.getEnvironment(access, name()));
    case "PUT /environments/:name":
      return json(
        await DeploymentsOps.putEnvironment(
          access,
          name(),
          parsePut(await readBody(request)),
          now,
        ),
      );
    case "DELETE /environments/:name":
      await DeploymentsOps.deleteEnvironment(access, name());
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeDeployments };
