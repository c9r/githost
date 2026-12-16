// Repo's `/keys`: who may manage this repository's keys, then the call passed on to its keys object. Like
// a secret's, every route takes secrets:write. Three things more:
//
// - Giving an agent a key, and changing a key or where it may go, take a person in a session they signed
//   in to. A token may be in a script's hands or an agent's, and either act lets someone act outside
//   githost, where nothing here can undo it.
// - Saving a new key and removing one take whatever may manage secrets: neither gives a key to anyone.
// - Taking a use away does too, since it only makes things safer.
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { can } from "../repo/can.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Keys from "./keys.ts";
import * as KeysClient from "./keys-client.ts";
import * as KeysParse from "./keys-parse.ts";
import { REPO_KEYS_ROUTES } from "./keys-routes.ts";

/** 403 unless the caller is a person in a web session they signed in to themselves. */
function requireSignedIn(access: Repo.ContextAccess): void {
  const { claims } = access;
  const who =
    claims?.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  if (who?.kind === "user" && who.credential.kind === "signed-in") return;
  throw new HttpError({
    status: 403,
    type: "sign-in-needed",
    message:
      "This takes a person signed in to githost, not a token or an agent",
  });
}

async function routeKeys(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    REPO_KEYS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { subject } = await can(access, "secrets:write");
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A key is managed by someone with an account",
    });
  const { env, entity } = access.context;
  const keys: KeysClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "keys", for: subject.accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const home = { repoId: entity.repoId };
  const by: Keys.Write = {
    tenantId: entity.tenantId,
    generation: entity.generation,
    actor: Audit.actorOf(openedOf(access)),
  };
  const ref = { number: Number(params["number"]) };
  const agentId = Number(params["agentId"]);
  switch (route.method + " " + route.path) {
    case "GET /keys":
      return json(await KeysClient.list(keys, home));
    case "POST /keys": {
      const body = KeysParse.readSave(await readObject(request));
      return json(await KeysClient.save(keys, home, { ...body, ...by }), 201);
    }
    case "GET /keys/:number(\\d+)":
      return json(await KeysClient.view(keys, home, ref));
    case "PUT /keys/:number(\\d+)": {
      requireSignedIn(access);
      const body = KeysParse.readChange(await readObject(request));
      return json(
        await KeysClient.change(keys, home, ref, {
          ...body,
          ...by,
        }),
      );
    }
    case "DELETE /keys/:number(\\d+)":
      await KeysClient.remove(keys, home, ref, by);
      return new Response(null, { status: 204 });
    case "PUT /keys/:number(\\d+)/users/:agentId(\\d+)": {
      requireSignedIn(access);
      const body = KeysParse.readGive(await readObject(request));
      return json(
        await KeysClient.give(keys, home, ref, agentId, {
          ...body,
          ...by,
          admin,
        }),
      );
    }
    case "DELETE /keys/:number(\\d+)/users/:agentId(\\d+)":
      await KeysClient.takeAway(keys, home, ref, agentId, by);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeKeys };
