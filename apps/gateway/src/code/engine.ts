// The code stream's engine client: `POST /engine/code/<action>` with `{repo, packs, ...}` in the
// body (crates/engine/src/code.rs). One subrequest per call.
import { AsyncLocalStorage } from "node:async_hooks";
import { waitUntil } from "cloudflare:workers";
import { chargeAmbient, engineFetch } from "../budget";
import type { Env, repoStub } from "../env";

export type RepoState = Awaited<
  ReturnType<ReturnType<typeof repoStub>["state"]>
>;

/** Thrown for engine answers a handler maps to its own error shape. */
export class EngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// Strangers' code reads by commit (program projects/platform/notebooks/engine-cache.md). Every
// anonymous read of a public repository's code would otherwise wake that repository's engine, a
// container, and a crawler walking public repositories wakes one each. An answer about a fixed
// commit never changes, so a stranger's is kept in the Cache API and the next stranger's same
// call reaches no engine.
//
// Only anonymous callers read or fill it (strangerReads, set where the caller is known), so a
// member's subrequests are as they were. Visibility is not this cache's job: every route asks the
// Repo DO for the repository's state, and authorizes the caller, before calling the engine at all,
// so a repository made private stops reaching this code on the next request. The key carries the
// repository's storage key (`r<id>`, never reused), the action, and the whole payload but packs
// (which only say where the objects are): every id in it must be a full commit or object id, so
// a branch name, which moves, never makes a key.

/** Engine actions whose 200 is a function of their payload's ids (crates/engine/src/code.rs). */
const BY_COMMIT = new Set([
  "tree",
  "blob",
  "diff",
  "commits",
  "log",
  "history",
  "commit",
  "contents",
  "object",
  "blame",
  "compare",
  "archive",
  "highlight",
  "readme",
]);
/** The payload fields that name commits or objects; each name in them must be a full id to cache. */
const ID_FIELDS = ["commit", "oid", "head", "base", "start", "shas"];
const FULL_ID = /^[0-9a-f]{40}$/;
/** How long a by-commit answer is kept: a day; it never goes stale, this only bounds the cache. */
export const ENGINE_CACHE_S = 86_400;
/**
 * An archive's answer is an R2 key under tmp/, which the engine keeps 12 hours (ARCHIVE_TTL) and
 * the gateway rebuilds when it's gone; kept an hour, the cache never hands out a key long dead.
 */
export const ARCHIVE_CACHE_S = 3_600;
const ENGINE_CACHE = "engine";

const strangers = new AsyncLocalStorage<true>();

/** Run `fn` as an anonymous caller's request when `anonymous`: its by-commit code reads are cached. */
export function strangerReads<T>(anonymous: boolean, fn: () => T): T {
  return anonymous ? strangers.run(true, fn) : fn();
}

/** The cache key for a by-commit call, or null when the call isn't one. */
export function engineCacheKey(
  repo: string,
  action: string,
  payload: Record<string, unknown>,
): string | null {
  if (!BY_COMMIT.has(action) || payload.force === true) return null;
  let ids = 0;
  for (const f of ID_FIELDS) {
    const v = payload[f];
    // Only names are ids: blob's `head` is a byte count, which the key carries like any field.
    if (typeof v !== "string" && !Array.isArray(v)) continue;
    const list: unknown[] = Array.isArray(v) ? v : [v];
    for (const x of list) {
      if (typeof x !== "string" || !FULL_ID.test(x)) return null;
      ids++;
    }
  }
  if (ids === 0) return null;
  const rest = Object.fromEntries(
    Object.entries(payload)
      .filter(([k]) => k !== "packs")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `https://engine-cache.invalid/${encodeURIComponent(repo)}/${action}?${encodeURIComponent(JSON.stringify(rest))}`;
}

export async function codeEngine(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<Response> {
  const key =
    strangers.getStore() === true
      ? engineCacheKey(repo, action, payload)
      : null;
  if (key === null) return callEngine(env, repo, action, packs, payload);
  // A hit is one subrequest, a miss three (match, the engine, put); a failing cache is a miss.
  chargeAmbient("cache.match engine");
  const cache = await caches.open(ENGINE_CACHE).catch(() => undefined);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit !== undefined) return hit;
  const res = await callEngine(env, repo, action, packs, payload);
  // Only a 200: a timeout (422) or a pack not yet refilled (404, 500) can answer 200 next time.
  if (res.status !== 200 || cache === undefined) return res;
  const ttl = action === "archive" ? ARCHIVE_CACHE_S : ENGINE_CACHE_S;
  const stored = new Response(res.clone().body, res);
  stored.headers.set("cache-control", `public, max-age=${ttl}`);
  stored.headers.delete("set-cookie");
  chargeAmbient("cache.put engine");
  waitUntil(cache.put(key, stored).catch(() => undefined));
  return res;
}

function callEngine(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<Response> {
  return engineFetch(env, `${env.ENGINE_URL}/engine/code/${action}`, {
    method: "POST",
    headers: {
      "x-githost-secret": env.INTERNAL_SECRET ?? "",
      "content-type": "application/json",
      "x-githost-repo": repo,
    },
    body: JSON.stringify({ ...payload, repo, packs }),
  });
}

/** JSON from the engine; 4xx become EngineError with the engine's status, the rest 502. */
export async function codeJson<T>(
  env: Env,
  repo: string,
  action: string,
  packs: string[],
  payload: Record<string, unknown>,
): Promise<T> {
  const res = await codeEngine(env, repo, action, packs, payload);
  const v = await res.json<T & { error?: string | undefined }>();
  if (res.status >= 400 && res.status < 500)
    throw new EngineError(res.status, v.error ?? "not found");
  if (!res.ok) throw new EngineError(502, `engine: ${v.error ?? res.status}`);
  return v;
}

const HEX40 = /^[0-9a-f]{40}$/;

/** A ref parameter that names nothing: absent or empty (both mean the default branch). */
export const noRef = (ref: string | null): ref is "" | null =>
  ref === null || ref === "";

/** A response or R2 body is bytes; workers-types leaves the chunk type `any`. */
export const bytesOf = (body: ReadableStream): ReadableStream<Uint8Array> =>
  body as ReadableStream<Uint8Array>;

/**
 * A ref name, short branch or tag name, or full commit id → the commit id (tags peeled).
 * Undefined if nothing matches. `ref` undefined means the default branch.
 */
export function resolveRef(
  s: RepoState,
  ref: string | undefined,
): { ref: string; oid: string } | undefined {
  const want = ref ?? s.head;
  if (noRef(want)) return undefined;
  for (const name of [want, `refs/heads/${want}`, `refs/tags/${want}`]) {
    const r = s.refs.find((x) => x.name === name);
    if (r !== undefined) return { ref: name, oid: r.peeled ?? r.oid };
  }
  if (HEX40.test(want)) return { ref: want, oid: want };
  // Abbreviated commit ids that a ref points at (refs only: no object lookup here).
  if (/^[0-9a-f]{7,39}$/.test(want)) {
    const hits = new Set(
      s.refs.map((x) => x.peeled ?? x.oid).filter((o) => o.startsWith(want)),
    );
    const [oid] = hits;
    if (hits.size === 1 && oid !== undefined) return { ref: want, oid };
  }
  return undefined;
}

/** A short name for archive prefixes and file names: branch or tag name, else 7 hex. */
export function shortRef(ref: string, oid: string): string {
  const n = ref.replace(/^refs\/(heads|tags)\//, "");
  return (n === oid ? oid.slice(0, 7) : n).replace(/[^A-Za-z0-9._-]+/g, "-");
}
