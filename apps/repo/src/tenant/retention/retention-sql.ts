// The Tenant's retention aspect's table: when the next prune is due. The pages it prunes belong to
// the aspects that own them, each through its own -sql module.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/tenant-retention/0001-retention.sql";

const retentionMigrations: readonly Migration[] = [
  { aspect: "retention", version: 1, name: "retention", sql: migration0001 },
];

/** When the next prune is due; null when none is queued. */
function selectPruneDue(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly at: number | null }>(
        "SELECT prune_due_at AS at FROM retention_state WHERE id = 1",
      )
      .toArray()[0]?.at ?? null
  );
}

function setPruneDue(sql: SqlStorage, at: number | null): void {
  sql
    .exec(
      "INSERT INTO retention_state (id, prune_due_at) VALUES (1, ?) " +
        "ON CONFLICT (id) DO UPDATE SET prune_due_at = excluded.prune_due_at RETURNING id",
      at,
    )
    .toArray();
}

export { retentionMigrations as migrations, selectPruneDue, setPruneDue };
