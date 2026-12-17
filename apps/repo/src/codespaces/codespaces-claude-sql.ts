// The codespaces-claude aspect's DO SQL (migrations/codespaces-claude/0001-login.sql): the login's lease and the
// starts it was given to. Only codespaces-claude-ops writes it; the secret's own row is the codespaces aspect's.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/codespaces-claude/0001-login.sql";

/** Append only. */
const migrations: readonly Migration[] = [
  {
    aspect: "codespaces-claude",
    version: 1,
    name: "login",
    sql: migration0001,
  },
];

/** The lease on one login secret (a type, so it's a SQL row). */
type LeaseRow = {
  readonly name: string;
  readonly version: number;
  readonly expires_at: number | null;
  readonly holder: string | null;
  readonly holder_agent: number | null;
  readonly lease_until: number | null;
  readonly updated_at: number;
};

function selectLease(sql: SqlStorage, name: string): LeaseRow | undefined {
  const [row] = sql
    .exec<LeaseRow>("SELECT * FROM codespaces_login WHERE name = ?", name)
    .toArray();
  return row;
}

function putLease(sql: SqlStorage, row: LeaseRow): void {
  sql.exec(
    `INSERT INTO codespaces_login (name, version, expires_at, holder, holder_agent, lease_until, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET version = excluded.version, expires_at = excluded.expires_at,
       holder = excluded.holder, holder_agent = excluded.holder_agent, lease_until = excluded.lease_until,
       updated_at = excluded.updated_at`,
    row.name,
    row.version,
    row.expires_at,
    row.holder,
    row.holder_agent,
    row.lease_until,
    row.updated_at,
  );
}

/** The secret is gone: so is its lease. The boots stay given, so a start given it once is never given it again. */
function deleteLease(sql: SqlStorage, name: string): void {
  sql.exec("DELETE FROM codespaces_login WHERE name = ?", name);
}

/** Whether `boot` was given the login: `version`'s, or (undefined) any. */
function bootGiven(
  sql: SqlStorage,
  boot: string,
  version: number | undefined,
): boolean {
  return (
    (version === undefined
      ? sql.exec(
          "SELECT 1 FROM codespaces_login_boots WHERE boot = ? LIMIT 1",
          boot,
        )
      : sql.exec(
          "SELECT 1 FROM codespaces_login_boots WHERE boot = ? AND version = ?",
          boot,
          version,
        )
    ).toArray().length > 0
  );
}

function insertBoot(
  sql: SqlStorage,
  boot: string,
  version: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO codespaces_login_boots (boot, version, at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at",
    boot,
    version,
    now,
  );
}

/** A call bearing `boot`: it's remembered from now. */
function touchBoot(sql: SqlStorage, boot: string, now: number): void {
  sql.exec(
    "UPDATE codespaces_login_boots SET at = ? WHERE boot = ?",
    now,
    boot,
  );
}

/** Forget the starts silent since `before`. */
function forgetBoots(sql: SqlStorage, before: number): void {
  sql.exec("DELETE FROM codespaces_login_boots WHERE at < ?", before);
}

export type { LeaseRow };
export {
  bootGiven,
  deleteLease,
  forgetBoots,
  insertBoot,
  migrations,
  putLease,
  selectLease,
  touchBoot,
};
