// Repo's `/codespaces`: who may manage this repository's Codespaces secrets, then the call passed on to its
// keys object (`r<repoId>`, codespaces-http.ts) on Repo's own `codespaces` claim. Reading one's name and
// dates takes secrets:write. Setting or deleting one takes an administrator, as GitHub's does
// (codespaces-secrets:admin), and a person who chose to (keys-http.ts requireChosen): a repository's secret
// reaches every agent's machine that works in it, so an agent never sets one, nor a token made without
// signing in.
//
// Names are lib's one rule (secret-names.ts), asked by the keys object as a value is set: the subscription's
// two names are never kept at a repository.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { requireChosen } from "../keys/keys-http.ts";
import * as Can from "../repo/can.ts";
import { can } from "../repo/can.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Codespaces from "./codespaces.ts";
import * as CodespacesClient from "./codespaces-client.ts";
import * as CodespacesOps from "./codespaces-ops.ts";
import { REPO_CODESPACES_ROUTES } from "./codespaces-routes.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * A PUT's value as GitHub sends it, sealed (`encrypted_value`, `key_id`); absent: none. A value in clear is
 * refused, as GitHub refuses it (MECHANISMS.md §9).
 */
function valueOf(
  body: Record<string, unknown>,
): Codespaces.ValueIn | undefined {
  const encrypted = body["encrypted_value"];
  const keyId = body["key_id"];
  if (body["value"] !== undefined)
    return invalid(
      "send encrypted_value and key_id: the value sealed to codespaces/secrets/public-key, as gh secret set does",
    );
  if (encrypted === undefined) return undefined;
  if (typeof encrypted !== "string" || typeof keyId !== "string")
    return invalid("encrypted_value and key_id must be strings");
  return { encrypted, keyId };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/**
 * POST /codespaces/may-write, on api's `codespaces-start` claim for an agent: may it write here as it stands,
 * its chain capping its role (canNow). A refusal (403 or 404) is no; anything else throws, so a
 * start that can't be told gets nothing of this repository's.
 */
async function mayWrite(
  access: Repo.ContextAccess,
  body: Record<string, unknown>,
): Promise<{ readonly may: boolean }> {
  const { claims } = access;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for an agent",
    });
  const ownerId = body["ownerId"];
  const chain = body["chain"];
  if (!isId(ownerId) || !Array.isArray(chain) || !chain.every(isId))
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "ownerId is an account's id, and chain those of the accounts above it",
    });
  try {
    await Can.canNow(
      access,
      { accountId: claims.acting.id, ownerId },
      "contents:write",
      {},
      chain,
    );
    return { may: true };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return { may: false };
    throw error;
  }
}

async function routeCodespaces(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    REPO_CODESPACES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  if (route.path === "/codespaces/may-write")
    return json(await mayWrite(access, await readObject(request)));
  const { subject } = await can(
    access,
    route.method === "GET" ? "secrets:write" : "codespaces-secrets:admin",
  );
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A secret is managed by someone with an account",
    });
  const { env, entity } = access.context;
  const keys: CodespacesClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "codespaces", for: subject.accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const scope: Codespaces.Scope = { kind: "repository", repoId: entity.repoId };
  const name = (params["name"] ?? "").toUpperCase();
  const limit = Number(url.searchParams.get("limit") ?? "30");
  const offset = Number(url.searchParams.get("offset") ?? "0");
  switch (route.method + " " + route.path.replace(/\(.*?\)/g, "")) {
    case "GET /codespaces/public-key":
      return json(await CodespacesClient.publicKey(keys, scope));
    case "GET /codespaces/secrets":
      return json(await CodespacesClient.list(keys, scope, limit, offset));
    case "GET /codespaces/secrets/:name":
      return json(await CodespacesClient.get(keys, scope, name));
    case "PUT /codespaces/secrets/:name": {
      requireChosen(access);
      const body = await readObject(request);
      const value = valueOf(body);
      const done = await CodespacesClient.put(keys, scope, name, {
        by: subject.accountId,
        ...(value === undefined ? {} : { value }),
        ...(body["where"] === undefined
          ? {}
          : { place: CodespacesOps.placeIn(body["where"]) ?? null }),
      });
      return json(done, done.created ? 201 : 200);
    }
    case "DELETE /codespaces/secrets/:name":
      requireChosen(access);
      await CodespacesClient.remove(keys, scope, name);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeCodespaces };
