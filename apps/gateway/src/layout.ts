import type { SqlStorage } from "@cloudflare/workers-types";
/**
 * The R2 layout: where a repository's bytes live in the bucket (docs/selfhost/upgrading.md, "R2").
 * Each Repo DO records the layout its objects are in (meta `r2_layout`, set by the `core`
 * migrations), so an export names it and a future layout change knows what to move.
 *
 * Layout 1 (`<key>` is the repository's storage key, `r<id>`):
 * - `packs/<key>/<pack>`: git packs (shared within a fork network, held through its ledger)
 * - `tmp/…`: fetch packs and archives (expire after a day), `tmp/imports/<key>/…`: bulk imports
 * - `assets/<key>/<release>/<asset>`: release assets
 * - `ci/<key>/{logs,summaries}/<job>`, `ci/<key>/artifacts/<id>.zip`, `ci/<key>/cache/<id>`;
 *   `ci/live/<key>/…`: live log parts (expire after 7 days)
 * - `search/<key>/…`: code-search segments (rebuilt from git on demand)
 *
 * Changing it: bump R2_LAYOUT, add a migration that marks repositories pending, and move objects
 * in the Repo DO's alarm a bounded page at a time (never a scan in one request), reading both
 * layouts until the move is recorded done. Expand, then contract, as for schema.
 */
export const R2_LAYOUT = 1;

/** The layout this repository's objects are in. */
export function r2Layout(sql: SqlStorage): number {
  return Number(
    sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'r2_layout'")
      .toArray()[0]?.v ?? R2_LAYOUT,
  );
}
