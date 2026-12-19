// The wiki aspect's HTTP surface in the Repo DO (wiki-routes.ts). The route table's row decides who
// may call; each handler checks the rest.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as WikiIndexOps from "./wiki-index-ops.ts";
import * as WikiOps from "./wiki-ops.ts";
import { parsePurge, parseShared, parseSync } from "./wiki-parse.ts";
import { WIKI_ROUTES } from "./wiki-routes.ts";
import * as WikiTell from "./wiki-tell.ts";
import type * as Wiki from "./wiki.ts";

const OID = /^[0-9a-f]{40}$/;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** POST /wiki/pages's body, or 422. */
function parseSave(body: unknown): Wiki.Save {
  const b = Parse.record(body);
  const page = b["page"];
  const content = b["content"];
  const base = b["base"];
  const message = Parse.optStr(b["message"], "message");
  if (typeof page !== "string" || page.length === 0)
    return invalid("page must be the page's name, or its file's path");
  if (typeof content !== "string") return invalid("content must be a string");
  if (base !== null && !(typeof base === "string" && OID.test(base)))
    return invalid("base must be a 40-hex blob id, or null for a new page");
  return {
    page,
    content,
    base,
    ...(message !== undefined ? { message } : {}),
  };
}

/** GET /wiki/search's query, or 422. */
function parseSearch(query: URLSearchParams): Wiki.Search {
  const count = (name: string): number | undefined => {
    const v = query.get(name);
    if (v === null) return undefined;
    const n = /^\d{1,9}$/.test(v) ? Number(v) : 0;
    return n > 0 ? n : invalid(name + " must be a positive whole number");
  };
  return {
    q: query.get("q") ?? "",
    page: count("page"),
    perPage: count("per_page"),
  };
}

async function routeWiki(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(WIKI_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  switch (route.method + " " + route.path) {
    case "POST /wiki":
      return json(await WikiOps.make(access));
    case "GET /wiki/pages":
      return json(await WikiOps.pages(access));
    case "GET /wiki/search":
      return json(
        await WikiIndexOps.search(access, parseSearch(url.searchParams)),
      );
    case "POST /wiki/pages":
      return json(
        await WikiOps.savePage(access, parseSave(await readBody(request))),
      );
    case "GET /wiki/state":
      return json(WikiTell.stateOf(access.context.entity));
    case "POST /wiki/sync":
      WikiOps.sync(
        access.context,
        parseSync(await readBody(request)),
        Date.now(),
      );
      return new Response(null, { status: 204 });
    case "POST /wiki/shared":
      WikiOps.shared(access.context, parseShared(await readBody(request)));
      return new Response(null, { status: 204 });
    case "POST /wiki/purge":
      WikiOps.purge(
        access.context,
        parsePurge(await readBody(request)),
        Date.now(),
      );
      return new Response(null, { status: 202 });
  }
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
}

export { routeWiki };
