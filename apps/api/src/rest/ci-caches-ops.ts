// REST v3's Actions caches (GitHub's actions/caches and actions/cache), each the Repo object's
// /ci/caches on the caller's seal: the Repo decides who may (actions:read to list and read usage
// and the policy, actions:write to delete, settings:write to change the cap), lists, evicts and
// keeps the cap. api adds GitHub's shapes, paging and status codes.
//
// Subrequests: the caller (CALLER_CALLS), the directory's row (1), the Repo (1).
import { credentialed } from "@githost/rest/names";
import { iso } from "@githost/github-shapes/time";
import { paging, linkHeader, PagingError } from "@githost/github-shapes/paging";
import { HttpError } from "@githost/lib/http-error";
import {
  cachePolicy,
  cacheUsage,
  deleteCaches,
  listCaches,
} from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import type { Deps } from "@githost/rest/deps";
import { repoByName } from "@githost/directory/read";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const GIB = 1024 ** 3;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** The repository `owner/name`, or 404. */
async function repoIdOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<number> {
  const repo = await repoByName(deps.directory, owner, name);
  return repo?.id ?? notFound();
}

/** A write's deps: 401 for a stranger. */
async function writer(call: RestCall): Promise<Deps> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  return deps;
}

/** A query parameter, or undefined when absent. */
const param = (call: RestCall, name: string): string | undefined =>
  call.url.searchParams.get(name) ?? undefined;

const cacheShape = (c: Ci.CacheEntry) => ({
  id: c.id,
  ref: c.ref,
  key: c.key,
  version: c.version,
  last_accessed_at: iso(c.lastAccessedAt),
  created_at: iso(c.createdAt),
  size_in_bytes: c.sizeInBytes,
});

/** @route GET /api/v3/repos/:owner/:repo/actions/caches */
async function getCaches(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  let p: { page: number; perPage: number };
  try {
    p = paging(call.url);
  } catch (e) {
    if (e instanceof PagingError) return invalid(e.message);
    throw e;
  }
  const r = await listCaches(deps.collab, await repoIdOf(deps, owner, name), {
    ref: param(call, "ref"),
    key: param(call, "key"),
    sort: param(call, "sort"),
    direction: param(call, "direction"),
    limit: p.perPage,
    offset: (p.page - 1) * p.perPage,
  });
  const link = linkHeader(call.url, deps.origin, p, false, r.totalCount);
  return json(
    { total_count: r.totalCount, actions_caches: r.caches.map(cacheShape) },
    200,
    link === undefined ? {} : { Link: link },
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/actions/caches */
async function deleteCachesByKey(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const key = param(call, "key");
  if (key === undefined || key === "") return invalid("key is required");
  const r = await deleteCaches(deps.collab, await repoIdOf(deps, owner, name), {
    key,
    ref: param(call, "ref"),
  });
  return json({
    total_count: r.deleted.length,
    actions_caches: r.deleted.map(cacheShape),
  });
}

/** @route DELETE /api/v3/repos/:owner/:repo/actions/caches/:cache_id */
async function deleteCacheById(
  call: RestCall,
  owner: string,
  name: string,
  cacheId: string,
): Promise<Response> {
  const deps = await writer(call);
  if (!/^[1-9]\d{0,15}$/.test(cacheId)) return notFound();
  await deleteCaches(deps.collab, await repoIdOf(deps, owner, name), {
    id: Number(cacheId),
  });
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/cache/usage */
async function getCacheUsage(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const u = await cacheUsage(deps.collab, await repoIdOf(deps, owner, name));
  return json({
    full_name: owner + "/" + name,
    active_caches_size_in_bytes: u.activeCachesSizeInBytes,
    active_caches_count: u.activeCachesCount,
  });
}

/** @route GET /api/v3/repos/:owner/:repo/actions/cache/usage-policy */
async function getCachePolicy(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = await cachePolicy(deps.collab, await repoIdOf(deps, owner, name));
  return json({
    repo_cache_size_limit_in_gb: Math.max(1, Math.round(p.maxBytes / GIB)),
    repo_cache_size_limit_in_bytes: p.maxBytes,
  });
}

/** @route PATCH /api/v3/repos/:owner/:repo/actions/cache/usage-policy */
async function patchCachePolicy(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  // GitHub's limit in GB, or ours in bytes, for limits under a GB: one of them.
  const gb = body["repo_cache_size_limit_in_gb"];
  const bytes = body["repo_cache_size_limit_in_bytes"];
  if ((gb === undefined) === (bytes === undefined))
    return invalid(
      "give repo_cache_size_limit_in_gb or repo_cache_size_limit_in_bytes",
    );
  const max =
    gb !== undefined
      ? typeof gb === "number" && Number.isInteger(gb) && gb >= 1 && gb <= 10
        ? gb * GIB
        : undefined
      : typeof bytes === "number" &&
          Number.isSafeInteger(bytes) &&
          bytes >= 1 &&
          bytes <= 10 * GIB
        ? bytes
        : undefined;
  if (max === undefined)
    return invalid(
      gb !== undefined
        ? "repo_cache_size_limit_in_gb is a whole number of GB, 1 to 10"
        : "repo_cache_size_limit_in_bytes is a whole number of bytes, 1 to 10 GiB",
    );
  await cachePolicy(deps.collab, await repoIdOf(deps, owner, name), max);
  return new Response(null, { status: 204 });
}

export {
  deleteCacheById,
  deleteCachesByKey,
  getCachePolicy,
  getCacheUsage,
  getCaches,
  patchCachePolicy,
};
