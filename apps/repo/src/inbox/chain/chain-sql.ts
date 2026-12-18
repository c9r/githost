// The chain aspect's table (who's asking, design/inbox.md): the agent's upward chain, as the
// credential it calls its Inbox with says it, so it's here once the agent has listened or looked, and
// costs no call of its own. One row; an older version changes nothing.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/chain/0001-chain.sql";
import migration0002 from "../../../migrations/chain/0002-scope.sql";
import { isIdList, parseText } from "../inbox-json.ts";
import { parseScope } from "../inbox-scope.ts";
import type * as Inbox from "../inbox.ts";

const chainMigrations: readonly Migration[] = [
  { aspect: "chain", version: 1, name: "chain", sql: migration0001 },
  { aspect: "chain", version: 2, name: "scope", sql: migration0002 },
];

type ChainRow = {
  readonly owner: number;
  readonly chain: string;
  readonly version: number;
};

/** The chain as last heard; undefined on a person's Inbox, or before the agent first called. */
function selectChain(sql: SqlStorage): Inbox.Chain | undefined {
  const row = sql
    .exec<ChainRow>("SELECT owner, chain, version FROM chain WHERE id = 1")
    .toArray()[0];
  if (row === undefined) return undefined;
  const chain = parseText(row.chain);
  return {
    owner: row.owner,
    chain: isIdList(chain) ? chain : [],
    version: row.version,
  };
}

/** The agent called with this chain: kept when it isn't the one held, or an older one. */
function hearChain(sql: SqlStorage, c: Inbox.Chain): void {
  sql
    .exec(
      "INSERT INTO chain (id, owner, chain, version) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, chain = excluded.chain, version = excluded.version " +
        "WHERE excluded.version >= chain.version AND (excluded.owner != chain.owner OR excluded.chain != chain.chain) RETURNING id",
      c.owner,
      JSON.stringify(c.chain),
      c.version,
    )
    .toArray();
}

/** The person who made an organization's agent: the top of its chain, unless they own it. */
function makerOf(chain: Inbox.Chain | undefined): number | undefined {
  const top = chain?.chain.at(-1);
  return top === undefined || top === chain?.owner || isAgentId(top)
    ? undefined
    : top;
}

/** The chain as the Tenant's roles take it: everyone above the agent, its owner last. */
const linksOf = (chain: Inbox.Chain): readonly number[] => [
  ...chain.chain.filter((id) => id !== chain.owner),
  chain.owner,
];

/** The agent called with a grant that shows it this much: kept for the wake. After hearChain. */
function hearScope(sql: SqlStorage, scope: Inbox.Scope | null): void {
  const text = scope === null ? null : JSON.stringify(scope);
  sql
    .exec(
      "UPDATE chain SET scope = ? WHERE scope IS NOT ? RETURNING id",
      text,
      text,
    )
    .toArray();
}

/** What the agent's grant showed it when it last called; null: everything, or it never called. */
function selectScope(sql: SqlStorage): Inbox.Scope | null {
  const text = sql
    .exec<{ readonly scope: string | null }>("SELECT scope FROM chain")
    .toArray()[0]?.scope;
  return text === undefined || text === null
    ? null
    : (parseScope(parseText(text)) ?? null);
}

export {
  hearScope,
  selectScope,
  linksOf,
  makerOf,
  chainMigrations as migrations,
  hearChain as hear,
  selectChain as select,
};
