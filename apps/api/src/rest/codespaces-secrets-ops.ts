// GitHub's Codespaces secrets over REST (program projects/keys/notebooks/codespace-secrets.md): a person's at
// `/api/v3/user/codespaces/secrets`, an organization's at `/api/v3/orgs/:org/codespaces/secrets`, a
// repository's at `/api/v3/repos/:owner/:repo/codespaces/secrets`. `gh secret set --app codespaces` works
// unchanged: a value comes sealed to the level's public-key, and is never answered.
//
// Who may is decided where the secrets' owner is: auth for an account's (POST /codespaces/claim, which also
// signs the claim the account's keys object takes), Repo for a repository's. githost's one addition is
// `where` on a PUT: "where it may go", after which the value never enters a machine's environment.
//
// Subrequests, past the caller's (CALLER_CALLS): an account's level, an org's id (1), auth's decision (1),
// the keys object (1), and to answer or check repositories by id, the directory (1); a repository's, the
// directory's row (1) and the Repo (1).
import * as CodespacesAuth from "@githost/auth/codespaces-client";
import { reads, repoByName, reposByIds } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { paging, linkHeader, PagingError } from "@githost/github-shapes/paging";
import { HttpError } from "@githost/lib/http-error";
import type * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import { signedIn } from "@githost/rest/names";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { resolve, type Owner } from "./runners-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });
};
const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const noContent = (): Response => new Response(null, { status: 204 });

function pageOf(call: RestCall): { page: number; perPage: number } {
  try {
    return paging(call.url);
  } catch (e) {
    if (e instanceof PagingError) invalid(e.message);
    throw e;
  }
}

/** A page's answer with GitHub's Link header. */
function paged(
  call: RestCall,
  p: { page: number; perPage: number },
  total: number,
  body: unknown,
): Response {
  const link = linkHeader(call.url, new URL(call.url).origin, p, false, total);
  return json(body, 200, link === undefined ? {} : { Link: link });
}

/** GitHub's shape of a secret at an account's level, and githost's `where`. */
function accountShape(call: RestCall, base: string, s: Codespaces.SecretVal) {
  return {
    name: s.name,
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
    visibility: s.visibility,
    selected_repositories_url:
      new URL(call.url).origin + base + "/" + s.name + "/repositories",
    where: s.place,
  };
}

/** A repository's: GitHub's names and dates, and githost's `where`. */
const repoShape = (s: Codespaces.SecretVal) => ({
  name: s.name,
  created_at: iso(s.createdAt),
  updated_at: iso(s.updatedAt),
  where: s.place,
});

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** `selected_repository_ids` as GitHub takes them: numbers, or numbers written as strings (its own examples). */
function idsOf(raw: unknown): number[] {
  if (!Array.isArray(raw))
    return invalid("selected_repository_ids must be an array");
  const ids: unknown[] = (raw as unknown[]).map((v) =>
    typeof v === "string" ? Number(v) : v,
  );
  if (!ids.every(isId))
    return invalid("selected_repository_ids must be repository ids");
  return ids;
}

/** Every id a repository that's here, and at an organization, the organization's own. 422 otherwise. */
async function checkRepos(
  call: RestCall,
  owner: { readonly type: "User" | "Organization"; readonly accountId: number },
  ids: readonly number[],
): Promise<void> {
  if (ids.length === 0) return;
  const byId = await reposByIds(reads(call.env.directory), ids);
  for (const id of ids) {
    const r = byId.get(id);
    if (
      r === undefined ||
      (owner.type === "Organization" && r.ownerId !== owner.accountId)
    )
      // One answer for every refused id, so it never tells a repository that exists from one that doesn't.
      invalid(
        "selected_repository_ids: " +
          String(id) +
          " isn't a repository this secret can be selected for",
      );
  }
}

/** A PUT's value as GitHub sends it; absent when it changes only the rest. */
function valueIn(
  body: Record<string, unknown>,
): Codespaces.ValueIn | undefined {
  const encrypted = body["encrypted_value"];
  const keyId = body["key_id"];
  if (encrypted !== undefined) {
    if (typeof encrypted !== "string" || typeof keyId !== "string")
      return invalid("encrypted_value and key_id must be strings");
    return { encrypted, keyId };
  }
  const value = body["value"];
  if (value === undefined) return undefined;
  if (typeof value !== "string") return invalid("value must be a string");
  return { value };
}

const VISIBILITIES = ["all", "private", "selected"] as const;

/**
 * @route GET /api/v3/user/codespaces/secrets
 * @route GET /api/v3/user/codespaces/secrets/public-key
 * @route GET|PUT|DELETE /api/v3/user/codespaces/secrets/:secret_name
 * @route GET|PUT /api/v3/user/codespaces/secrets/:secret_name/repositories
 * @route PUT|DELETE /api/v3/user/codespaces/secrets/:secret_name/repositories/:repository_id
 * @route (the same under /api/v3/orgs/:org/codespaces/secrets)
 */
async function accountRoute(
  call: RestCall,
  owner: Owner,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [name, sub, repoIdText, ...more] = rest;
  if (more.length > 0 || (sub !== undefined && sub !== "repositories"))
    return notFound();
  if (name === "public-key" && sub === undefined && method !== "GET")
    return notAllowed();
  const write = method !== "GET";
  const o = await resolve(call, owner, write);
  const secretName =
    name === undefined || name === "public-key"
      ? undefined
      : name.toUpperCase();
  // auth decides, and signs the one claim this account's keys object takes.
  const claimed = await CodespacesAuth.claim(
    { AccountDomain: call.env.AccountDomain, token: o.seal },
    { accountId: o.accountId },
    {
      write,
      // Every write that names a secret names it to auth, its selection's included: which machines get a
      // subscriber's credential is as much the site administrator's call as its value (rev-auth).
      ...(write && secretName !== undefined ? { name: secretName } : {}),
    },
  );
  const keys = { KeysDomain: call.env.KeysDomain, token: claimed.token };
  const scope: Codespaces.Scope = { kind: "account", accountId: o.accountId };
  const base =
    owner.kind === "user"
      ? "/api/v3/user/codespaces/secrets"
      : "/api/v3/orgs/" + o.login + "/codespaces/secrets";
  if (name === undefined) {
    if (method !== "GET") return notAllowed();
    const p = pageOf(call);
    const r = await CodespacesClient.list(
      keys,
      scope,
      p.perPage,
      (p.page - 1) * p.perPage,
    );
    return paged(call, p, r.totalCount, {
      total_count: r.totalCount,
      secrets: r.secrets.map((s) => accountShape(call, base, s)),
    });
  }
  if (name === "public-key") {
    const k = await CodespacesClient.publicKey(keys, scope);
    return json({ key_id: k.keyId, key: k.key });
  }
  const n = secretName ?? notFound();
  if (sub === undefined) {
    if (method === "GET")
      return json(
        accountShape(call, base, await CodespacesClient.get(keys, scope, n)),
      );
    if (method === "DELETE") {
      await CodespacesClient.remove(keys, scope, n);
      return noContent();
    }
    if (method !== "PUT") return notAllowed();
    const body = await bodyOf(call.request);
    const value = valueIn(body);
    const visibility = body["visibility"];
    if (
      visibility !== undefined &&
      !VISIBILITIES.includes(visibility as (typeof VISIBILITIES)[number])
    )
      invalid("visibility must be all, private or selected");
    if (owner.kind === "user" && visibility !== undefined)
      invalid("a user's secret takes selected_repository_ids, not visibility");
    const selected =
      body["selected_repository_ids"] === undefined
        ? undefined
        : idsOf(body["selected_repository_ids"]);
    if (selected !== undefined) await checkRepos(call, o, selected);
    const done = await CodespacesClient.put(keys, scope, n, {
      by: claimed.by,
      ...(value === undefined ? {} : { value }),
      // A user's secret applies only where it's selected, as on GitHub: none selected, no machine has it.
      ...(owner.kind === "user"
        ? { visibility: "selected" as const }
        : visibility === undefined
          ? {}
          : { visibility: visibility as Codespaces.Visibility }),
      ...(selected === undefined ? {} : { selected }),
      ...(body["where"] === undefined
        ? {}
        : { place: body["where"] as Codespaces.SecretVal["place"] }),
    });
    return done.created ? json({}, 201) : noContent();
  }
  if (repoIdText === undefined) {
    if (method === "GET") {
      const p = pageOf(call);
      const r = await CodespacesClient.selected(
        keys,
        scope,
        n,
        p.perPage,
        (p.page - 1) * p.perPage,
      );
      const repos = await reposByIds(reads(call.env.directory), r.repoIds);
      const origin = new URL(call.url).origin;
      return paged(call, p, r.totalCount, {
        total_count: r.totalCount,
        repositories: [...repos.values()].map((x) => ({
          id: x.id,
          name: x.name,
          full_name: x.owner + "/" + x.name,
          owner: { login: x.owner, id: x.ownerId, type: x.ownerType },
          html_url: origin + "/" + x.owner + "/" + x.name,
          url: origin + "/api/v3/repos/" + x.owner + "/" + x.name,
        })),
      });
    }
    if (method !== "PUT") return notAllowed();
    const body = await bodyOf(call.request);
    const ids = idsOf(body["selected_repository_ids"]);
    await checkRepos(call, o, ids);
    await CodespacesClient.setSelected(keys, scope, n, ids);
    return noContent();
  }
  const repoId = Number(repoIdText);
  if (!isId(repoId)) return notFound();
  if (method === "PUT") {
    await checkRepos(call, o, [repoId]);
    await CodespacesClient.addSelected(keys, scope, n, repoId);
    return noContent();
  }
  if (method === "DELETE") {
    await CodespacesClient.removeSelected(keys, scope, n, repoId);
    return noContent();
  }
  return notAllowed();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/codespaces/secrets
 * @route GET /api/v3/repos/:owner/:repo/codespaces/secrets/public-key
 * @route GET|PUT|DELETE /api/v3/repos/:owner/:repo/codespaces/secrets/:secret_name
 */
async function repoRoute(
  call: RestCall,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [name, ...more] = rest;
  if (more.length > 0) return notFound();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  const id = (await repoByName(deps.directory, owner, repo))?.id ?? notFound();
  if (name === undefined) {
    if (method !== "GET") return notAllowed();
    const p = pageOf(call);
    const r = await CodespacesRepo.list(
      deps.collab,
      id,
      p.perPage,
      (p.page - 1) * p.perPage,
    );
    return paged(call, p, r.totalCount, {
      total_count: r.totalCount,
      secrets: r.secrets.map(repoShape),
    });
  }
  if (name === "public-key") {
    if (method !== "GET") return notAllowed();
    const k = await CodespacesRepo.publicKey(deps.collab, id);
    return json({ key_id: k.keyId, key: k.key });
  }
  if (method === "GET")
    return json(repoShape(await CodespacesRepo.get(deps.collab, id, name)));
  if (method === "DELETE") {
    await CodespacesRepo.remove(deps.collab, id, name);
    return noContent();
  }
  if (method !== "PUT") return notAllowed();
  const body = await bodyOf(call.request);
  const done = await CodespacesRepo.put(deps.collab, id, name, {
    ...(typeof body["encrypted_value"] === "string"
      ? { encrypted_value: body["encrypted_value"] }
      : {}),
    ...(typeof body["key_id"] === "string" ? { key_id: body["key_id"] } : {}),
    ...(typeof body["value"] === "string" ? { value: body["value"] } : {}),
    ...(body["where"] === undefined ? {} : { where: body["where"] }),
  });
  return done.created ? json({}, 201) : noContent();
}

export { accountRoute, repoRoute };
