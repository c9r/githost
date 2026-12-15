// The git aspect's read of the refs aspect's table: the advertisement. It reads; refs-sql.ts writes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Ref } from "../packs/packs.ts";

type AdvertisedRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

/** ls-refs' ref-prefix arguments the advertisement narrows by at most; past them, every ref. */
const MAX_PREFIXES = 64;

/** Past every ref name that starts with a prefix: the prefix with the highest code point after it. */
const LAST = String.fromCodePoint(0x10ffff);

/**
 * Every ref a client sees, by name: review refs (`refs/reviews/*`) are the server's and stay out, as
 * on today's gateway. With `prefixes`, only refs under one of them (ls-refs' ref-prefix), each a
 * range of the names' index, so a narrow fetch reads only the refs it names. ref-prefix only ever
 * narrows what a client must be told, so past MAX_PREFIXES the advertisement is whole. `peel`: an
 * annotated tag's target too.
 */
function selectAdvertised(
  sql: SqlStorage,
  prefixes: readonly string[] | undefined,
  peel: boolean,
): Ref[] {
  const narrow =
    prefixes !== undefined &&
    prefixes.length > 0 &&
    prefixes.length <= MAX_PREFIXES;
  const ranges = narrow ? prefixes.map(() => "(name >= ? AND name < ?)") : [];
  const rows = sql
    .exec<AdvertisedRow>(
      "SELECT name, oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%'" +
        (narrow ? " AND (" + ranges.join(" OR ") + ")" : "") +
        " ORDER BY name",
      ...(narrow ? prefixes.flatMap((p) => [p, p + LAST]) : []),
    )
    .toArray();
  return rows.map((r) =>
    peel && r.peeled !== null
      ? { name: r.name, oid: r.oid, peeled: r.peeled }
      : { name: r.name, oid: r.oid },
  );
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
