// The chain aspect's table (who's asking, design/inbox.md): the agent's upward chain, as its
// Account last said it with `PUT /chain`. One row; an older version changes nothing.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/chain/0001-chain.sql";
import { isIdList, parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const chainMigrations: readonly Migration[] = [
  { aspect: "chain", version: 1, name: "chain", sql: migration0001 },
];

type ChainRow = {
  readonly owner: number;
  readonly chain: string;
  readonly version: number;
};

/** The chain as last put; undefined on a person's Inbox (or before the Account said it). */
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

/** Put `c` unless a newer version is held: the version held after. */
function putChain(sql: SqlStorage, c: Inbox.Chain): number {
  return (
    sql
      .exec<{ readonly version: number }>(
        "INSERT INTO chain (id, owner, chain, version) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, chain = excluded.chain, version = excluded.version " +
          "WHERE excluded.version > chain.version RETURNING version",
        c.owner,
        JSON.stringify(c.chain),
        c.version,
      )
      .toArray()[0]?.version ??
    selectChain(sql)?.version ??
    c.version
  );
}

export {
  chainMigrations as migrations,
  putChain as put,
  selectChain as select,
};
