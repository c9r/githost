// The watches aspect's HTTP surface: can() once at the edge (contents:read: readers may watch),
// then WatchesOps in one transaction. Bodies are parsed here; one this deploy can't read is a 400.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { actingOf } from "../repo/acting.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as WatchesOnceOps from "./watches-once-ops.ts";
import * as WatchesOps from "./watches-ops.ts";
import { WATCHES_ROUTES } from "./watches-routes.ts";

/** PUT's body: {ref?, paths}. The globs are judged by the op (a 422 names the one that isn't). */
function parsePut(body: unknown): {
  readonly ref: string | null;
  readonly paths: readonly unknown[];
} {
  const b = Parse.record(body);
  const paths = b["paths"];
  if (!Array.isArray(paths))
    return Parse.contract("paths must be a list of globs");
  const ref = Parse.nullableStr(b["ref"], "ref") ?? null;
  // A branch name or a full ref, as main took it: no whitespace, NUL, backslash or "..".
  if (ref !== null && /[\s\0\\]|\.\./.test(ref))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "ref is a branch name or a full ref",
    });
  return { ref, paths };
}

const noContent = (): Response => new Response(null, { status: 204 });

async function routeWatches(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    WATCHES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const watchId = (): string => Parse.param(params, "watchId");
  // On one thing: the permission is the thing's own, so the body says which to ask for.
  if (route.path === "/watches/:watchId/once") {
    const b = Parse.record(await readBody(request));
    const thing = WatchesOnceOps.parseThing(b["thing"]);
    const why = WatchesOnceOps.parseWhy(b["why"]);
    const by = actingOf(
      access,
      await can(access, WatchesOnceOps.readsOf(thing)),
    );
    const answer = WatchesOnceOps.put(
      access,
      by,
      watchId(),
      { thing, why },
      now,
    );
    return json(answer, "watch" in answer ? 201 : 200);
  }
  const acting = actingOf(access, await can(access, "contents:read"));
  switch (route.method + " " + route.path) {
    case "GET /watches":
      return json(WatchesOps.list(access, acting));
    case "GET /watches/:watchId":
      return json(WatchesOps.read(access, acting, watchId()));
    case "PUT /watches/:watchId": {
      const put = WatchesOps.put(
        access,
        acting,
        watchId(),
        parsePut(await readBody(request)),
        now,
      );
      return json(put, put.created ? 201 : 200);
    }
    case "DELETE /watches/:watchId":
      WatchesOps.remove(access, acting, watchId(), now);
      return noContent();
    case "GET /watches/:watchId/versions":
      return json(
        WatchesOps.versions(access, acting, watchId(), {
          before: Parse.queryInt(url, "before"),
          limit: Parse.queryLimit(url, 30),
        }),
      );
    case "POST /watches/:watchId/versions/restore": {
      const b = Parse.record(await readBody(request));
      return json(
        WatchesOps.restore(
          access,
          acting,
          watchId(),
          Parse.id(b["version"], "version"),
          now,
        ),
      );
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " isn't served yet",
      });
  }
}

export { routeWatches, parsePut };
