// The public-visibility beacon (program notebooks/edge-cache.md, "Decision A as built"): whether a
// stranger may read `owner/name`, answered from Workers Caching so a popular public repository's
// strangers reach no Durable Object. `Beacon` is repo's one cache-enabled entrypoint
// (config/workers.ts `cached`); RepoService, the default, stays uncached and forwards
// `/-/vis/:owner/:name` to it over ctx.exports.
//
// Only "public" is ever kept: `public, max-age=BEACON_MAX_AGE_S`, tagged `repo:<id>`. Anything else
// (private, missing, deleting, a lookup that fails) answers `no-store`, so a repository made public
// needs no purge, and the one change that must reach every cache tier, public to not public, is
// purged by RepoDomain alone (repo-actor.ts `repo/beacon-purge`). The max-age is the backstop: a
// purge refused by the rate limit leaves a stale "public" for under a minute, never longer.
import { WorkerEntrypoint } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import { repoByName, type Reads } from "@githost/directory/read";
import type { Env } from "../cloudflare.ts";
import type { CollabAccess } from "../issues/issues-client.ts";
import { BEACON_MAX_AGE_S } from "./beacon-port.ts";
import * as RepoClient from "./repo-client.ts";

/** The path a beacon answers, under RepoService and Beacon alike. */
const BEACON_PATH = /^\/-\/vis\/([^/]+)\/([^/]+)$/;

/** The beacon's answer: public carries the repository's id, which tags it. */
type BeaconAnswer =
  | { readonly public: true; readonly repoId: number }
  | { readonly public: false };

/** The tag every cached answer about `repoId` carries, and the one its purge names. */
const beaconTag = (repoId: number): string => `repo:${String(repoId)}`;

/** What the beacon reads: the directory's names, and the repository as a stranger sees it. */
interface BeaconReads {
  readonly directory: Reads;
  readonly repo: CollabAccess;
}

/**
 * Whether a stranger may read `owner/name`: the directory's name lookup, then the repository's own
 * anonymous read (not-found for a private or deleting one). Two subrequests. Never the facts D1: it
 * lags, and this is a gate. Any failure is "not public".
 */
async function lookup(
  r: BeaconReads,
  owner: string,
  name: string,
): Promise<BeaconAnswer> {
  try {
    const found = await repoByName(r.directory, owner, name);
    if (found === undefined) return { public: false };
    const view = await RepoClient.get(r.repo, found.id);
    return view.repo.visibility === "public" && view.repo.repoId === found.id
      ? { public: true, repoId: found.id }
      : { public: false };
  } catch {
    return { public: false };
  }
}

/** The beacon's response: "public" cacheable and tagged; anything else never kept. */
function beaconResponse(answer: BeaconAnswer): Response {
  return Response.json(answer, {
    headers: answer.public
      ? {
          "cache-control": `public, max-age=${String(BEACON_MAX_AGE_S)}`,
          "cache-tag": beaconTag(answer.repoId),
        }
      : { "cache-control": "no-store" },
  });
}

/** One beacon request: a GET of `/-/vis/:owner/:name`, else 404 (never kept). */
async function answerBeacon(
  request: Request,
  r: BeaconReads,
): Promise<Response> {
  const m = BEACON_PATH.exec(new URL(request.url).pathname);
  if ((request.method !== "GET" && request.method !== "HEAD") || m === null)
    return new Response("Not Found", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  const [, owner = "", name = ""] = m;
  let decoded: readonly [string, string];
  try {
    decoded = [decodeURIComponent(owner), decodeURIComponent(name)];
  } catch {
    return beaconResponse({ public: false });
  }
  return beaconResponse(
    await lookup(r, decoded[0].toLowerCase(), decoded[1].toLowerCase()),
  );
}

/** The result `cache.purge` resolves to (Workers Caching), as far as the beacon reads it. */
interface PurgeResult {
  readonly success: boolean;
}

/** The runtime's cache handle, as far as the purge uses it. */
interface PurgeCache {
  purge(options: { readonly tags: readonly string[] }): Promise<PurgeResult>;
}

/**
 * `ctx.cache`, read with a check: workers-types doesn't type it yet, and it's absent where Workers
 * Caching doesn't run (Miniflare, tests). Null there: nothing is cached, so nothing needs purging.
 */
function purgeCacheOf(ctx: unknown): PurgeCache | null {
  const c: unknown =
    typeof ctx === "object" && ctx !== null
      ? Reflect.get(ctx, "cache")
      : undefined;
  if (typeof c !== "object" || c === null) return null;
  const purge: unknown = Reflect.get(c, "purge");
  return typeof purge === "function"
    ? {
        purge: async (options) => {
          const r: unknown = await Reflect.apply(purge, c, [options]);
          const success =
            typeof r === "object" &&
            r !== null &&
            Reflect.get(r, "success") === true;
          return { success };
        },
      }
    : null;
}

class Beacon extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await answerBeacon(request, {
      directory: reads(this.env.directory),
      repo: { RepoDomain: this.env.RepoDomain, token: undefined },
    });
  }

  /**
   * Every cached answer about `repoId`, in every tier: Instant Purge by its tag. Here, because a
   * purge reaches only the entrypoint that calls it. True when accepted, or when nothing caches
   * (locally); false when refused (the account's purge rate), for RepoDomain's queue to retry.
   */
  async purge(repoId: number): Promise<boolean> {
    const cache = purgeCacheOf(this.ctx);
    if (cache === null) return true;
    try {
      const r = await cache.purge({ tags: [beaconTag(repoId)] });
      if (!r.success)
        console.warn(`beacon: purge of ${beaconTag(repoId)} refused`);
      return r.success;
    } catch (error) {
      console.warn(`beacon: purge of ${beaconTag(repoId)} failed`, error);
      return false;
    }
  }
}

export type { BeaconAnswer, BeaconReads };
export { BEACON_PATH, Beacon, answerBeacon, beaconTag, lookup };
