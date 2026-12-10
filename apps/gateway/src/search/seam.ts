// The seam between search and the platform. Today: the Registry's principals and grants, our
// own SEARCH_INDEX queue. When platform's `authorize`/`can()`, the /api/v3 router and the
// events → `search` queue land (projects/platform/MODEL.md), only this file changes.
import { authenticate } from "../api";
import { type Env, indexStub, registry } from "../env";
import type { Principal } from "../registry";
import type { Search } from "./do";

/** A message on the search queue: index `repo`'s default branch at its current tip. */
export interface IndexMessage {
  repo: string;
}

export interface SearchEnv extends Env {
  SEARCH: DurableObjectNamespace<Search>;
  SEARCH_INDEX?: Queue<IndexMessage>;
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
  return (await indexStub(env).repoPage({ name: p.name, admin: p.admin }, "", limit)).map((r) => r.name);
}

/** Whether `p` may read `repo` (one Registry call). */
export async function canRead(env: Env, p: Principal, repo: string): Promise<boolean> {
  const a = await registry(env).access(repo, p);
  return a.exists && !!a.role;
}

/**
 * After a push that moved the default branch: ask for the repository to be (re)indexed. One
 * subrequest. Never fails the push: an index that lags is repaired by the next push.
 */
export async function enqueueIndex(env: Env, repo: string): Promise<void> {
  const q = (env as SearchEnv).SEARCH_INDEX;
  if (!q) return;
  try {
    await q.send({ repo });
  } catch (e) {
    console.error(`search: enqueue ${repo}: ${(e as Error).message}`);
  }
}
