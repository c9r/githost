// The git aspect's read of the refs aspect's table: the advertisement. It reads; refs-sql.ts writes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Ref } from "../packs/packs.ts";

type AdvertisedRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

/** ls-refs' ref-prefix arguments the advertisement narrows by at most; past them, every ref. */
/** Most ref-prefixes narrowed: a query binds at most 100 values in a Durable Object, and this one 1 + 2 each. */
const MAX_PREFIXES = 49;

/** Past every ref name that starts with a prefix: the prefix with the highest code point after it. */
const LAST = String.fromCodePoint(0x10ffff);

/**
 * Every ref a client sees, by name: review refs (`refs/reviews/*`) are the server's and stay out, as
 * on today's gateway, and each pull request whose head is here shows as refs/pull/<n>/head (main's,
 * and GitHub's), which a proposal's head (refs/for) is fetched by, except one whose commits were
 * removed for good (let go of, packs/removal-ops.ts): its head is gone, and a client told it is here
 * would think it has it, so wouldn't send it, or would ask for it. `repoId`: this repository's. With `prefixes`, only refs under one of them (ls-refs' ref-prefix), each a
 * range of the names' index, so a narrow fetch reads only the refs it names. ref-prefix only ever
 * narrows what a client must be told, so past MAX_PREFIXES the advertisement is whole. `peel`: an
 * annotated tag's target too.
 */
function selectAdvertised(
  sql: SqlStorage,
  repoId: number,
  prefixes: readonly string[] | undefined,
  peel: boolean,
): Ref[] {
  const narrow =
    prefixes !== undefined &&
    prefixes.length > 0 &&
    prefixes.length <= MAX_PREFIXES;
  // Numbered, so each bound is bound once for both sides: ?1 the repository, then each prefix's two.
  const ranges = narrow
    ? prefixes.map(
        (_, i) =>
          `(name >= ?${String(2 * i + 2)} AND name < ?${String(2 * i + 3)})`,
      )
    : [];
  const within = narrow ? " AND (" + ranges.join(" OR ") + ")" : "";
  const bounds = narrow ? prefixes.flatMap((p) => [p, p + LAST]) : [];
  // Each side narrowed on its own, so the refs side keeps its index.
  const rows = sql
    .exec<AdvertisedRow>(
      "SELECT name, oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%'" +
        within +
        " UNION ALL SELECT name, oid, peeled FROM (SELECT 'refs/pull/' || number || '/head' AS name, " +
        "head_oid AS oid, NULL AS peeled FROM pulls WHERE head_repo_id = ?1 AND let_go_at IS NULL) WHERE 1" +
        within +
        " ORDER BY name",
      repoId,
      ...bounds,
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
