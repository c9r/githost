// Repository search ranked across the fact stores (program notebooks/search-ranking.md): the
// stores' bindings, and the tree's wire. The scoring itself is @githost/directory/rank.

import type { D1Database } from "@cloudflare/workers-types";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { RankAnswer, RankQuery } from "@githost/directory/rank";
import type { Env } from "../cloudflare.ts";

/** The fact stores, indexed from 0: `facts`, then `facts_<i>` as they're declared. */
const STORES = 1;
/** Stores, or children, one tree node calls at most. */
const FANOUT = 8;

/** Fact store `index`'s binding. A store that isn't declared is a bug, not a request's fault. */
function storeOf(env: Pick<Env, "facts">, index: number): D1Database {
  if (index !== 0)
    throw new Error(
      "fact store " +
        String(index) +
        " has no binding: declare facts_" +
        String(index),
    );
  return env.facts;
}

/** `POST /rank/search`'s body: the query, and the stores [from, to) this node answers for. */
interface RankSearchBody {
  readonly query: RankQuery;
  readonly from: number;
  readonly to: number;
}

/** What a caller of the rank routes holds: repo's own entrypoint and a `rank` service seal. */
interface RankAccess {
  readonly RepoService: DomainStub;
  readonly token: string;
}

export type {
  RankAccess as Access,
  RankAnswer as Answer,
  RankSearchBody as SearchBody,
};
export { FANOUT, STORES, storeOf };
