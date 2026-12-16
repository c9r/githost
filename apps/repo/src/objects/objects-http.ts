// The objects aspect's handler: POST /objects and POST /objects/ref, matched in its own table. The
// bodies are the typed client's; what an object may hold is the engine's to refuse.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Objects from "./objects.ts";
import * as ObjectsOps from "./objects-ops.ts";
import { OBJECTS_ROUTES } from "./objects-routes.ts";

const OID = /^[0-9a-f]{40}$/;

function contract(message: string): never {
  throw new HttpError({ status: 400, type: "contract", message });
}

function oid(v: unknown, field: string): Repo.Oid {
  return typeof v === "string" && OID.test(v)
    ? v
    : contract(field + " must be a 40-hex object id");
}

function who(v: unknown, field: string): Objects.Who | undefined {
  if (v === undefined) return undefined;
  const o = Parse.record(v);
  const count = (x: unknown, name: string): number | undefined =>
    x === undefined
      ? undefined
      : typeof x === "number" && Number.isSafeInteger(x)
        ? x
        : contract(`${field}.${name} must be whole seconds`);
  return {
    name: Parse.str(o["name"], field + ".name"),
    email: Parse.str(o["email"], field + ".email"),
    time: count(o["time"], "time"),
    offset: count(o["offset"], "offset"),
  };
}

function list(v: unknown, field: string): readonly unknown[] {
  return Array.isArray(v) ? v : contract(field + " must be a list");
}

function ask(v: unknown): Objects.Ask {
  const o = Parse.record(v);
  switch (o["kind"]) {
    case "blob": {
      const encoding = o["encoding"];
      if (encoding !== "utf-8" && encoding !== "base64")
        return contract("encoding must be utf-8 or base64");
      return {
        kind: "blob",
        content: Parse.str(o["content"], "content"),
        encoding,
      };
    }
    case "tree":
      return {
        kind: "tree",
        base: o["base"] === null ? null : oid(o["base"], "base"),
        entries: list(o["entries"], "entries").map((e) => {
          const x = Parse.record(e);
          return {
            path: Parse.str(x["path"], "path"),
            mode: Parse.optStr(x["mode"], "mode"),
            sha: x["sha"] === undefined ? undefined : oid(x["sha"], "sha"),
            content: Parse.optStr(x["content"], "content"),
          };
        }),
      };
    case "commit":
      return {
        kind: "commit",
        tree: oid(o["tree"], "tree"),
        parents: list(o["parents"], "parents").map((p) => oid(p, "parents")),
        author: who(o["author"], "author"),
        committer: who(o["committer"], "committer"),
        message: Parse.str(o["message"], "message"),
        signature: Parse.optStr(o["signature"], "signature"),
      };
    case "tag": {
      const target = o["target"];
      if (
        target !== "commit" &&
        target !== "tree" &&
        target !== "blob" &&
        target !== "tag"
      )
        return contract("target must be commit, tree, blob or tag");
      return {
        kind: "tag",
        tag: Parse.str(o["tag"], "tag"),
        object: oid(o["object"], "object"),
        target,
        tagger: who(o["tagger"], "tagger"),
        message: Parse.str(o["message"], "message"),
      };
    }
    default:
      return contract("object.kind must be blob, tree, commit or tag");
  }
}

async function routeObjects(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(OBJECTS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const text = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return contract("Body is not JSON");
  }
  const body = Parse.record(parsed);
  if (route.path === "/objects/ref")
    return json(
      await ObjectsOps.point(access, {
        ref: Parse.str(body["ref"], "ref"),
        oid: oid(body["oid"], "oid"),
        create: Parse.bool(body["create"], "create"),
        force: Parse.bool(body["force"], "force"),
      }),
    );
  return json(
    await ObjectsOps.make(
      access,
      { object: ask(body["object"]), api: Parse.str(body["api"], "api") },
      text.length,
    ),
    201,
  );
}

export { routeObjects };
