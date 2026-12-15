// The forks aspect's HTTP surface in the Repo DO (forks-routes.ts): the parent's snapshot and refs
// page, and the list. The route table's row decides who may call; each handler checks the rest.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Forks from "./forks.ts";
import * as ForksOps from "./forks-ops.ts";
import { FORKS_ROUTES } from "./forks-routes.ts";

const VISIBILITIES: readonly Repo.Visibility[] = [
  "public",
  "private",
  "internal",
];

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** POST /forks/snapshot's body, or 400. */
function parseSnapshot(body: Record<string, unknown>): Forks.SnapshotRequest {
  const fork = body["fork"];
  if (typeof fork !== "object" || fork === null)
    return Parse.contract("fork must be {repoId, ownerId, name, visibility}");
  const f = fork as Record<string, unknown>;
  const visibility = f["visibility"];
  if (
    !isId(f["repoId"]) ||
    !isId(f["ownerId"]) ||
    typeof f["name"] !== "string" ||
    !VISIBILITIES.includes(visibility as Repo.Visibility)
  )
    return Parse.contract("fork must be {repoId, ownerId, name, visibility}");
  const only = body["defaultBranchOnly"] ?? false;
  if (typeof only !== "boolean")
    return Parse.contract("defaultBranchOnly must be a boolean");
  return {
    fork: {
      repoId: f["repoId"],
      ownerId: f["ownerId"],
      name: f["name"],
      visibility: visibility as Repo.Visibility,
    },
    defaultBranchOnly: only,
  };
}

async function routeForks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(FORKS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  switch (route.path) {
    case "/forks/snapshot": {
      const req = parseSnapshot(await readObject(request));
      return json(await ForksOps.snapshot(access, req, now));
    }
    case "/forks/lend": {
      const body = await readObject(request);
      const base = body["base"];
      const networkId = body["networkId"];
      if (!isId(base) || !isId(networkId))
        return Parse.contract("lend takes {base, networkId}");
      return json(ForksOps.lend(access.context, base, networkId));
    }
    case "/forks/refs": {
      const fork = Parse.queryInt(url, "fork");
      if (fork === undefined) return Parse.contract("fork is required");
      return json(
        ForksOps.refsPage(
          access.context,
          fork,
          url.searchParams.get("after") ?? "",
        ),
      );
    }
    case "/forks": {
      const perPage = Parse.queryInt(url, "per_page") ?? 30;
      return json(
        await ForksOps.listForks(
          access,
          url.searchParams.get("cursor"),
          perPage,
        ),
      );
    }
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeForks };
