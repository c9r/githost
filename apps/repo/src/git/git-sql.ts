// The git aspect's read of the refs aspect's table: the advertisement. It reads; refs-sql.ts writes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Ref } from "../packs/packs.ts";

type AdvertisedRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

/**
 * Every ref a client sees, by name: review refs (`refs/reviews/*`) are the server's and stay out, as
 * on today's gateway. With `prefixes`, only refs under one of them (ls-refs' ref-prefix). `peel`:
 * an annotated tag's target too.
 */
function selectAdvertised(
  sql: SqlStorage,
  prefixes: readonly string[] | undefined,
  peel: boolean,
): Ref[] {
  const rows = sql
    .exec<AdvertisedRow>(
      "SELECT name, oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%' ORDER BY name",
    )
    .toArray();
  const out: Ref[] = [];
  for (const r of rows) {
    if (prefixes !== undefined && !prefixes.some((p) => r.name.startsWith(p)))
      continue;
    out.push(
      peel && r.peeled !== null
        ? { name: r.name, oid: r.oid, peeled: r.peeled }
        : { name: r.name, oid: r.oid },
    );
  }
  return out;
}

/** Annotated tags (oid, peeled), for include-tag: the engine adds the ones a pack reaches. */
function selectTags(sql: SqlStorage): { oid: string; peeled: string }[] {
  return sql
    .exec<{ oid: string; peeled: string }>(
      "SELECT oid, peeled FROM refs WHERE peeled IS NOT NULL ORDER BY name",
    )
    .toArray();
}

export { selectAdvertised, selectTags };
