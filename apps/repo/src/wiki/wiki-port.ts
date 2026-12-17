// What the wiki aspect calls in other repositories' objects: a wiki's construction (RepoService's own
// construct, wiki-ops.ts make) and its parent's sync. One interface, so tests fake it; each call is
// one subrequest to `r<id>` with a seal repo mints itself.
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { constructRepo } from "../repo/repo-service.ts";
import type * as Wiki from "./wiki.ts";

interface WikiPort {
  /** Construct wiki `wikiId`'s object with `body` (repo-messages parseConstruct reads it). */
  construct(wikiId: number, body: Record<string, unknown>): Promise<void>;
  /** `POST /wiki/sync` in wiki `wikiId`: what it follows of its parent's row. */
  sync(wikiId: number, sync: Wiki.Sync): Promise<void>;
}

function wikiPort(env: Env): WikiPort {
  return {
    async construct(wikiId, body) {
      await constructRepo(env, wikiId, body);
    },
    async sync(wikiId, sync) {
      const token = await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "wiki", anonymous: true },
        rid: crypto.randomUUID(),
      });
      const res = await env.RepoDomain.getByName(storageKey(wikiId)).fetch(
        "https://repo/wiki/sync",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(sync),
        },
      );
      if (!res.ok) throw await fromHttpErrorResponse(res);
    },
  };
}

export type { WikiPort as Port };
export { wikiPort };
