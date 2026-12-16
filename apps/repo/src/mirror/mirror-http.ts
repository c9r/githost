// Repo's `/mirror` (mirror-routes.ts): a repository's mirror, for its admins. Setting one up takes a
// person who chose to (signed in, or on a token they made signed in), as giving a key does: it
// publishes the repository with someone's key.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { requireChosen } from "../keys/keys-http.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as MirrorOps from "./mirror-ops.ts";
import { MIRROR_ROUTES } from "./mirror-routes.ts";

async function routeMirror(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(MIRROR_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const { context } = access;
  if (route.method === "PUT") requireChosen(access);
  const { subject } = await can(access, "members:admin");
  switch (route.method + " " + route.path) {
    case "GET /mirror":
      return json(MirrorOps.view(context.sql, context.entity.defaultBranch));
    case "PUT /mirror": {
      if (subject.accountId === null)
        throw new HttpError({
          status: 403,
          type: "forbidden",
          message: "A mirror is set up by someone with an account",
        });
      const body = await readObject(request);
      const { view, created } = await MirrorOps.put(
        context,
        { remote: body["remote"], key: body["key"] },
        subject.accountId,
      );
      return json(view, created ? 201 : 200);
    }
    case "DELETE /mirror":
      MirrorOps.remove(context);
      return new Response(null, { status: 204 });
    default:
      return json(MirrorOps.pushNow(context), 202);
  }
}

export { routeMirror };
