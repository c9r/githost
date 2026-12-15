// Repository search ranked across the fact stores (program notebooks/search-ranking.md): the
// tree's wire. The scoring itself is @githost/directory/rank; the stores, ../fact-stores.ts.

import type { DomainStub } from "@githost/lib/domain-fetch";
import type { RankAnswer, RankQuery } from "@githost/directory/rank";

/** Stores, or children, one tree node calls at most. */
const FANOUT = 8;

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
export { FANOUT };
