// The search aspect's table (migrations/search): the code index's manifest, one row (code_index);
// commit search's tables are commits-sql.ts's.
// The index itself is R2 segments the engine builds (search.rs); this row says which commit they
// index, and when a query last asked for a build (whether one is wanted is pack_work's `index`).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { SearchSegment } from "@githost/engine/contract";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/search/0001-code.sql";
import migration0002 from "../../migrations/search/0002-commits.sql";
import migration0003 from "../../migrations/search/0003-walk-retry.sql";
import migration0004 from "../../migrations/search/0004-commits-pages.sql";

const searchMigrations: readonly Migration[] = [
  { aspect: "search", version: 1, name: "code", sql: migration0001 },
  { aspect: "search", version: 2, name: "commits", sql: migration0002 },
  { aspect: "search", version: 3, name: "walk-retry", sql: migration0003 },
  { aspect: "search", version: 4, name: "commits-pages", sql: migration0004 },
];

/** The code index: the default branch at `indexed`, as segments; null before the first build. */
type Manifest = {
  readonly indexed: string | null;
  readonly segments: readonly SearchSegment[];
  /** When a query last asked for a build. */
  readonly askedAt: number | undefined;
};

type ManifestRow = {
  indexed: string | null;
  segments: string;
  asked_at: number | null;
};

const isSegment = (v: unknown): v is SearchSegment =>
  typeof v === "object" &&
  v !== null &&
  typeof Reflect.get(v, "key") === "string" &&
  typeof Reflect.get(v, "docs") === "number" &&
  typeof Reflect.get(v, "bytes") === "number";

function parseSegments(text: string): SearchSegment[] {
  const v: unknown = JSON.parse(text);
  return Array.isArray(v) ? v.filter(isSegment) : [];
}

/** The manifest, or the empty one when nothing was ever indexed or asked. */
function select(sql: SqlStorage): Manifest {
  const [r] = sql
    .exec<ManifestRow>(
      "SELECT indexed, segments, asked_at FROM code_index WHERE id = 1",
    )
    .toArray();
  return {
    indexed: r?.indexed ?? null,
    segments: r === undefined ? [] : parseSegments(r.segments),
    askedAt: r?.asked_at ?? undefined,
  };
}

/**
 * Replace the manifest if it still indexes `expected` (null: nothing yet): compare-and-swap, so a
 * build from a manifest that moved since is dropped. → whether it swapped. In the caller's
 * transaction.
 */
function swap(
  sql: SqlStorage,
  expected: string | null,
  next: { indexed: string; segments: readonly SearchSegment[]; stats: unknown },
  now: number,
): boolean {
  if (select(sql).indexed !== expected) return false;
  sql.exec(
    `INSERT INTO code_index (id, indexed, segments, updated_at, stats) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET indexed = excluded.indexed, segments = excluded.segments,
       updated_at = excluded.updated_at, stats = excluded.stats`,
    next.indexed,
    JSON.stringify(next.segments),
    now,
    JSON.stringify(next.stats ?? null),
  );
  return true;
}

/** What the code index holds, as GET /api/v3/search/index tells it: when it last moved, and its stats. */
type Status = {
  readonly indexed: string | null;
  readonly segments: readonly SearchSegment[];
  readonly updatedAt: number | null;
  /** The engine's build stats (search.rs), as it gave them; null before the first build. */
  readonly stats: unknown;
};

function selectStatus(sql: SqlStorage): Status {
  const [r] = sql
    .exec<{
      indexed: string | null;
      segments: string;
      updated_at: number | null;
      stats: string | null;
    }>(
      "SELECT indexed, segments, updated_at, stats FROM code_index WHERE id = 1",
    )
    .toArray();
  const stats: unknown =
    r?.stats === null || r?.stats === undefined ? null : JSON.parse(r.stats);
  return {
    indexed: r?.indexed ?? null,
    segments: r === undefined ? [] : parseSegments(r.segments),
    updatedAt: r?.updated_at ?? null,
    stats,
  };
}

/** A query asked for a build at `at`. */
function setAsked(sql: SqlStorage, at: number): void {
  sql.exec(
    `INSERT INTO code_index (id, asked_at) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET asked_at = excluded.asked_at`,
    at,
  );
}

export type { Manifest, Status };
export { searchMigrations as migrations, select, selectStatus, setAsked, swap };
