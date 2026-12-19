// What the wiki aspect calls in other repositories' objects: a wiki's construction (RepoService's own
// construct, wiki-ops.ts make), its parent's sync, and a wiki's
// question to its parent. One interface, so tests fake it; each call is one subrequest to `r<id>` with a seal repo mints itself.
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { constructRepo } from "../repo/repo-service.ts";
import { parseSync } from "./wiki-parse.ts";
import type * as Wiki from "./wiki.ts";

type WikiPort = Wiki.Port;

/** One call between a repository and its wiki, with a seal repo mints itself. */
async function ask(
  env: Env,
  repoId: number,
  path: string,
  init: { readonly method: string; readonly body?: string },
): Promise<Response> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "wiki", anonymous: true },
    rid: crypto.randomUUID(),
  });
  return env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo" + path,
    {
      ...init,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
    },
  );
}

function wikiPort(env: Env): WikiPort {
  return {
    async construct(wikiId, body) {
      await constructRepo(env, wikiId, body);
    },
    async sync(wikiId, sync) {
      const res = await ask(env, wikiId, "/wiki/sync", {
        method: "POST",
        body: JSON.stringify(sync),
      });
      if (!res.ok) throw await fromHttpErrorResponse(res);
    },
    async purge(wikiId, parentId) {
      const res = await ask(env, wikiId, "/wiki/purge", {
        method: "POST",
        body: JSON.stringify({ parentId }),
      });
      if (!res.ok && res.status !== 410) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
    },
    async share(parentId, shared) {
      const res = await ask(env, parentId, "/wiki/shared", {
        method: "POST",
        body: JSON.stringify(shared),
      });
      if (!res.ok) throw await fromHttpErrorResponse(res);
      await res.body?.cancel();
    },
    async state(parentId) {
      const res = await ask(env, parentId, "/wiki/state", { method: "GET" });
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) throw await fromHttpErrorResponse(res);
      return parseSync(await res.json());
    },
  };
}

export type { WikiPort as Port };
export { wikiPort };
