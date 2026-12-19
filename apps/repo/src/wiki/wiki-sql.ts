// The wiki aspect's migrations. Its columns are on the repository's row, which only repo-sql.ts writes,
// so its list runs after the repo aspect's (repo-domain.ts MIGRATIONS).
import migration0001 from "../../migrations/wiki/0001-wiki.sql";
import type { Migration } from "@githost/lib/migrate";

const wikiMigrations: readonly Migration[] = [
  { aspect: "wiki", version: 1, name: "wiki", sql: migration0001 },
];

export { wikiMigrations as migrations };
