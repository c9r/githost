// The retention aspect's table (retention_state): retention/prune's mark. The rows it expires are
// the threads' and slots' own, deleted through ThreadsSql.prune and SlotsSql.prune.
import migration0001 from "../../../migrations/retention/0001-retention.sql";
import type { Migration } from "@githost/lib/migrate";
import type { MarkSpec } from "../inbox-marks.ts";

const retentionMigrations: readonly Migration[] = [
  { aspect: "retention", version: 1, name: "retention", sql: migration0001 },
];

/** retention/prune's mark. */
const PRUNE_MARK: MarkSpec = { table: "retention_state", column: "prune_at" };

export { PRUNE_MARK, retentionMigrations as migrations };
