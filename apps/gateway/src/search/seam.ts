// The seam between search and the platform: who is calling, which repositories they may search
// (platform's authorize()/can() and readableRepos(), MODEL.md §2), and the search queue
// (fed by platform's events router, src/events/queue.ts).
import type { ExecutionContext, Queue } from "@cloudflare/workers-types";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseRepo } from "../accounts/names";
import type { Action } from "../auth/actions";
import {
  type Authenticated,
  authenticate,
  authorizeAll,
} from "../auth/authorize";
import { readableRepos, searchHome } from "../auth/readable";

export { searchHome };
import type { Env } from "../env";
import type { Principal } from "../directory/directory";
import { handleOf } from "./names";
import type { SearchMessage } from "./message";
import type { QueueBody } from "../events/emit";

export type { IndexMessage, SearchMessage } from "./message";

/**
 * Indexing waits this long after the push that asks for it, so it starts after the push and the
 * fetches that follow it have settled, and a burst of pushes coalesces into one run.
 */
export const INDEX_DELAY_S = 10;

/** The request's ExecutionContext, so a send can leave the response path (`waitUntil`). */
const requestCtx = new AsyncLocalStorage<ExecutionContext>();
export function withCtx<T>(ctx: ExecutionContext | undefined, fn: () => T): T {
  return ctx !== undefined ? requestCtx.run(ctx, fn) : fn();
}

/**
 * Only for work whose loss costs nothing: `p` keeps running after the response (`waitUntil`), and
 * if it fails or the isolate goes first it's gone, with a log line and nothing to retry it. Its
 * uses: the image proxy's cache put (lost: the next request fetches again), the prewarm (lost:
 * the engine starts cold), and the rate limit's late charge (lost: a request goes uncharged, as
 * docs/api/rate-limits.md allows). Anything whose loss matters is a task or a queue message
 * instead. Returns `p` to await where there's no request context (tests), else null.
 */
export function bestEffort(p: Promise<unknown>): Promise<unknown> | null {
  const ctx = requestCtx.getStore();
  if (ctx === undefined) return p;
  ctx.waitUntil(
    p.catch((e) => console.error(`bestEffort: ${(e as Error).message}`)),
  );
  return null;
}

export interface SearchEnv extends Env {
  /** The Search DO of earlier releases: on no path since S4; its class goes in the next release (projects/platform/notebooks/search.md). Carries search's own follow-ups and the envelopes the events router forwards as they are (events/queue.ts). */
  SEARCH_INDEX?: Queue<SearchMessage | QueueBody>;
}

/** The caller, or null (one Account DO call). */
export async function caller(
  req: Request,
  env: Env,
): Promise<Principal | null> {
  return (await authenticate(env, req)).principal;
}

/** The `search` producer, or undefined where this deployment has none. */
export const searchQueue = (env: Env): SearchEnv["SEARCH_INDEX"] =>
  (env as SearchEnv).SEARCH_INDEX;

/** The Repo DO's name for a repository handle (`<name>` for acceptance, else `owner/name`). */
export const repoFullName = (handle: string): string =>
  parseRepo(handle)?.full ?? handle;

/**
 * Repositories searched without `repo:`: the first `limit` (by name, after `after`) on which the
 * caller of `req` may `action`, decided by can() (platform's auth/readable.ts). Credential check
 * + one Tenant DO call. Names without the owner (today's one-segment repositories).
 */
export async function readableNames(
  env: Env,
  req: Request,
  limit: number,
  action: Action,
  after = "",
): Promise<{ anonymous: boolean; names: string[] }> {
  const page = await readableRepos(env, req, { action, after, limit });
  return {
    anonymous: page.subject.type === "Anonymous",
    names: page.repos.map((r) => handleOf(r.full_name)),
  };
}

/** authorizeAll() for the handles that parse; null for the ones that don't (another owner's, malformed). */
export async function authorizeHandles(
  env: Env,
  req: Request,
  repos: string[],
) {
  const names = repos.map((n) =>
    n.startsWith("\0") ? undefined : parseRepo(n),
  );
  const valid = names.filter((n) => n !== undefined);
  const auth = valid.length > 0 ? await authorizeAll(env, req, valid) : [];
  const who: Authenticated = auth[0] ?? (await authenticate(env, req));
  let i = 0;
  // authorizeAll answers each valid handle, in order.
  const all = names.map((n) => {
    if (n === undefined) return null;
    const a = auth[i++];
    if (a === undefined)
      throw new Error("authorizeAll gave fewer answers than handles");
    return a;
  });
  return { all, anonymous: who.subject.type === "Anonymous", who };
}

/**
 * Whether the caller of `req` may `action` on each of `repos` (at most a few): platform's
 * authorizeAll() + can(), 1 + repos + owners Durable Object calls in parallel. `anonymous` when
 * no credential verified.
 */
export async function canRepos(
  env: Env,
  req: Request,
  repos: string[],
  action: Action,
): Promise<{ anonymous: boolean; ok: boolean }> {
  const { all, anonymous } = await authorizeHandles(env, req, repos);
  return { anonymous, ok: all.every((a) => a !== null && a.can(action).ok) };
}

/**
 * Like canRepos for several actions, one authorize() per repository: which of `repos` each
 * action allows, and whether every repository allows at least one of them.
 */
export async function canReposEach(
  env: Env,
  req: Request,
  repos: string[],
  actions: Action[],
): Promise<{
  anonymous: boolean;
  ok: boolean;
  allowed: Map<Action, string[]>;
  who: Authenticated;
}> {
  const { all, anonymous, who } = await authorizeHandles(env, req, repos);
  const allowed = new Map<Action, string[]>(
    actions.map((act) => [
      act,
      repos.filter((_, i) => all[i]?.can(act).ok === true),
    ]),
  );
  const ok = repos.every((_, i) =>
    actions.some((act) => all[i]?.can(act).ok === true),
  );
  return { anonymous, ok, allowed, who };
}
