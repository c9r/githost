// The fact stores (program notebooks/search-ranking.md): `facts`, then `facts_<i>` as they're
// declared, indexed from 0. The Tenant's writer writes the one it recorded; search's tree reads
// them all. A port, so a test can stand in more stores than the bindings declare.

import type { D1Like } from "@githost/directory/d1";
import type { Env } from "./cloudflare.ts";

interface FactStores {
  /** How many stores there are; their indexes are 0 to count − 1. */
  readonly count: number;
  /** Store `index`'s database. An index past count is a bug, not a request's fault: it throws. */
  readonly store: (index: number) => D1Like;
}

/** The stores env declares: `facts` alone today. */
function factStoresOf(env: Pick<Env, "facts">): FactStores {
  return {
    count: 1,
    store: (index) => {
      if (index !== 0)
        throw new Error(
          "fact store " +
            String(index) +
            " has no binding: declare facts_" +
            String(index),
        );
      return env.facts;
    },
  };
}

export type { FactStores };
export { factStoresOf };
