// The seam between search and the platform. Today: the Registry's principals and grants, our
// own SEARCH_INDEX queue. When platform's `authorize`/`can()`, the /api/v3 router and the
// events → `search` queue land (projects/platform/MODEL.md), only this file changes.
import { AsyncLocalStorage } from "node:async_hooks";
import { authenticate } from "../api";
import { type Env, registry } from "../env";
import type { Principal } from "../registry";
import type { Search } from "./do";
import type { SearchMessage } from "./message";

export type { IndexMessage, SearchMessage } from "./message";

/**
 * Indexing waits this long after the push that asks for it, so it starts after the push and the
 * fetches that follow it have settled, and a burst of pushes coalesces into one run.
 */
export const INDEX_DELAY_S = 10;

/** The request's ExecutionContext, so a send can leave the response path (`waitUntil`). */
const requestCtx = new AsyncLocalStorage<ExecutionContext>();
export function withCtx<T>(ctx: ExecutionContext | undefined, fn: () => T): T {
  return ctx ? requestCtx.run(ctx, fn) : fn();
}

export interface SearchEnv extends Env {
  SEARCH: DurableObjectNamespace<Search>;
  SEARCH_INDEX?: Queue<SearchMessage>;
}

export function searchStub(env: SearchEnv) {
  return env.SEARCH.get(env.SEARCH.idFromName("search"));
}

/** The caller, or null (one Registry call). */
export async function caller(req: Request, env: Env): Promise<Principal | null> {
  return (await authenticate(req, env))?.p ?? null;
}

/** Repositories searched without `repo:`: the first `limit` the caller reads, by name (one Registry call). */
export async function readableRepos(env: Env, p: Principal, limit: number): Promise<string[]> {
  return (await registry(env).repoPage(p, "", limit)).map((r) => r.name);
}

/** Whether `p` may read `repo` (one Registry call). */
export async function canRead(env: Env, p: Principal, repo: string): Promise<boolean> {
  const a = await registry(env).access(repo, p);
  return a.exists && !!a.role;
}

/**
 * After a push or merge that moved the default branch: ask for the repository to be (re)indexed,
 * INDEX_DELAY_S from now. One subrequest, counted when the send is made, but off the response
 * path: the send runs under `waitUntil`, so git never waits for it. It never fails the push: an
 * index that lags is repaired by the next push.
 */
export async function enqueueIndex(env: Env, repo: string): Promise<void> {
  const q = (env as SearchEnv).SEARCH_INDEX;
  if (!q) return;
  const sent = q.send({ repo }, { delaySeconds: INDEX_DELAY_S }).catch((e: Error) => console.error(`search: enqueue ${repo}: ${e.message}`));
  const ctx = requestCtx.getStore();
  if (ctx) ctx.waitUntil(sent);
  else await sent;
}
