// The refused-replay aspect's storage: the code this Tenant last woke with, and how far the replay
// has got among ingest's kept rows (migrations/refused-replay).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/refused-replay/0001-refused-replay.sql";
import whyMigration0001 from "../../../migrations/rejected-why/0001-rejected-why.sql";

const migrations: readonly Migration[] = [
  {
    aspect: "refused-replay",
    version: 1,
    name: "refused-replay",
    sql: migration0001,
  },
  // Changes only ingest's `rejected`, so it's listed after ingest's (tenant-domain's MIGRATIONS).
  {
    aspect: "rejected-why",
    version: 1,
    name: "rejected-why",
    sql: whyMigration0001,
  },
];

/** A kept row, by ingest's `rejected` order. */
interface Place {
  readonly at: number;
  readonly kind: string;
  readonly id: number;
  readonly seq: number;
}

interface Marker {
  readonly code: string;
  /** The replay goes on after this row; null: from the first. */
  readonly after: Place | null;
}

/** The marker: 1 row read; undefined before the first wake that knew its code. */
function select(sql: SqlStorage): Marker | undefined {
  const r = sql
    .exec<{
      readonly code: string;
      readonly at: number | null;
      readonly kind: string | null;
      readonly id: number | null;
      readonly seq: number | null;
    }>("SELECT code, at, kind, id, seq FROM refused_replay WHERE one = 1")
    .toArray()[0];
  if (r === undefined) return undefined;
  const after =
    r.at !== null && r.kind !== null && r.id !== null && r.seq !== null
      ? { at: r.at, kind: r.kind, id: r.id, seq: r.seq }
      : null;
  return { code: r.code, after };
}

/** Woke with `code`: a replay from the first row, if one runs. */
function setCode(sql: SqlStorage, code: string): void {
  sql.exec(
    "INSERT INTO refused_replay (one, code) VALUES (1, ?) " +
      "ON CONFLICT (one) DO UPDATE SET code = excluded.code, at = NULL, kind = NULL, id = NULL, seq = NULL",
    code,
  );
}

/** The replay has passed `after`; null: back to the first, for the next. */
function setAfter(sql: SqlStorage, after: Place | null): void {
  sql.exec(
    "UPDATE refused_replay SET at = ?, kind = ?, id = ?, seq = ? WHERE one = 1",
    after?.at ?? null,
    after?.kind ?? null,
    after?.id ?? null,
    after?.seq ?? null,
  );
}

export { migrations, select, setAfter, setCode };
export type { Marker, Place };
