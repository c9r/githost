// The claude aspect's migrations. It keeps no table: an account's Claude credential is a Codespaces secret, in its
// keys object (repo's codespaces-claude aspect).
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/claude/0001-initial.sql";
import migration0002 from "../../migrations/claude/0002-token.sql";
import migration0003 from "../../migrations/claude/0003-login.sql";
import migration0004 from "../../migrations/claude/0004-no-login.sql";
import migration0005 from "../../migrations/claude/0005-no-key.sql";

/** The claude aspect's migrations, spread into the Domain's list. Append only. */
const claudeMigrations: readonly Migration[] = [
  { aspect: "claude", version: 1, name: "initial", sql: migration0001 },
  { aspect: "claude", version: 2, name: "token", sql: migration0002 },
  { aspect: "claude", version: 3, name: "login", sql: migration0003 },
  { aspect: "claude", version: 4, name: "no-login", sql: migration0004 },
  { aspect: "claude", version: 5, name: "no-key", sql: migration0005 },
];

export { claudeMigrations as migrations };
