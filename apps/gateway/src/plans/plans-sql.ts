// Plans' tables in the Account DO's SQLite (migrations/plans/account/), and the only code that
// reads or writes them. Every row carries the account (login, lowercased) in its key, though the
// DO implies it. Every RETURNING cursor is read (.one(), .toArray()): in workerd an unread one
// fails the DO's commit with an opaque "internal error".

// ---- plans_account ----

interface AccountRow {
  account: string;
  plan: string | null;
  source: string | null;
  reason: string | null;
  changed_at: number | null;
  storage_bytes: number;
  storage_level: number;
}

const ACCOUNT_COLS =
  "account, plan, source, reason, changed_at, storage_bytes, storage_level";

function selectAccountRow(
  sql: SqlStorage,
  account: string,
): AccountRow | undefined {
  return sql
    .exec<Record<string, SqlStorageValue>>(
      "SELECT " + ACCOUNT_COLS + " FROM plans_account WHERE account = ?",
      account,
    )
    .toArray()[0] as unknown as AccountRow | undefined;
}

function setPlanRow(
  sql: SqlStorage,
  account: string,
  plan: string,
  source: string,
  reason: string | null,
  at: number,
): AccountRow {
  return sql
    .exec<Record<string, SqlStorageValue>>(
      "INSERT INTO plans_account (account, plan, source, reason, changed_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account) DO UPDATE SET plan = excluded.plan, source = excluded.source, reason = excluded.reason, changed_at = excluded.changed_at " +
        "RETURNING " +
        ACCOUNT_COLS,
      account,
      plan,
      source,
      reason,
      at,
    )
    .one() as unknown as AccountRow;
}

/** Add `delta` (which may be negative) to the account's storage total, never below 0; returns the new total. */
function addStorage(sql: SqlStorage, account: string, delta: number): number {
  sql
    .exec(
      "INSERT INTO plans_account (account) VALUES (?) ON CONFLICT (account) DO NOTHING RETURNING account",
      account,
    )
    .toArray();
  return sql
    .exec<{ storage_bytes: number }>(
      "UPDATE plans_account SET storage_bytes = MAX(0, storage_bytes + ?) WHERE account = ? RETURNING storage_bytes",
      delta,
      account,
    )
    .one().storage_bytes;
}

function setStorageLevel(
  sql: SqlStorage,
  account: string,
  level: number,
): void {
  sql
    .exec(
      "UPDATE plans_account SET storage_level = ? WHERE account = ? RETURNING account",
      level,
      account,
    )
    .toArray();
}

// ---- plans_usage ----

type MinuteKind = "ci" | "engine";

function selectMinutes(
  sql: SqlStorage,
  account: string,
  period: string,
): Record<MinuteKind, number> {
  const out = { ci: 0, engine: 0 };
  for (const r of sql.exec<{ kind: string; minutes: number }>(
    "SELECT kind, minutes FROM plans_usage WHERE account = ? AND period = ?",
    account,
    period,
  )) {
    if (r.kind === "ci" || r.kind === "engine") out[r.kind] = r.minutes;
  }
  return out;
}

function addMinutes(
  sql: SqlStorage,
  account: string,
  period: string,
  kind: MinuteKind,
  minutes: number,
): number {
  return sql
    .exec<{ minutes: number }>(
      "INSERT INTO plans_usage (account, period, kind, minutes) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (account, period, kind) DO UPDATE SET minutes = minutes + excluded.minutes " +
        "RETURNING minutes",
      account,
      period,
      kind,
      minutes,
    )
    .one().minutes;
}

// ---- plans_charges ----

/** Record charge `key`; false when it was recorded before (so it isn't applied again). */
function insertCharge(
  sql: SqlStorage,
  account: string,
  key: string,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO plans_charges (account, key, at) VALUES (?, ?, ?) ON CONFLICT (account, key) DO NOTHING RETURNING key",
        account,
        key,
        at,
      )
      .toArray().length > 0
  );
}

/** Forget charge keys older than `before` (a bounded page; repeats are only possible within days). */
function pruneCharges(sql: SqlStorage, account: string, before: number): void {
  sql
    .exec(
      "DELETE FROM plans_charges WHERE account = ? AND key IN (SELECT key FROM plans_charges WHERE account = ? AND at < ? LIMIT 100) RETURNING key",
      account,
      account,
      before,
    )
    .toArray();
}

// ---- plans_repo_storage ----

function selectRepoStorage(
  sql: SqlStorage,
  account: string,
  repo: string,
): { bytes: number; seq: number } | undefined {
  return sql
    .exec<{ bytes: number; seq: number }>(
      "SELECT bytes, seq FROM plans_repo_storage WHERE account = ? AND repo = ?",
      account,
      repo,
    )
    .toArray()[0];
}

function upsertRepoStorage(
  sql: SqlStorage,
  account: string,
  repo: string,
  name: string,
  bytes: number,
  seq: number,
): void {
  sql
    .exec(
      "INSERT INTO plans_repo_storage (account, repo, name, bytes, seq) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account, repo) DO UPDATE SET name = excluded.name, bytes = excluded.bytes, seq = excluded.seq RETURNING repo",
      account,
      repo,
      name,
      bytes,
      seq,
    )
    .toArray();
}

/** The account's `n` largest repositories by live pack bytes. */
function selectLargest(
  sql: SqlStorage,
  account: string,
  n: number,
): { name: string; bytes: number }[] {
  return sql
    .exec<{ name: string; bytes: number }>(
      "SELECT name, bytes FROM plans_repo_storage WHERE account = ? AND bytes > 0 ORDER BY bytes DESC LIMIT ?",
      account,
      n,
    )
    .toArray();
}

// ---- plans_engine ----

function selectLastPush(
  sql: SqlStorage,
  account: string,
  repo: string,
): number | undefined {
  return sql
    .exec<{ last_push_at: number }>(
      "SELECT last_push_at FROM plans_engine WHERE account = ? AND repo = ?",
      account,
      repo,
    )
    .toArray()[0]?.last_push_at;
}

function setLastPush(
  sql: SqlStorage,
  account: string,
  repo: string,
  at: number,
): void {
  sql
    .exec(
      "INSERT INTO plans_engine (account, repo, last_push_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (account, repo) DO UPDATE SET last_push_at = MAX(last_push_at, excluded.last_push_at) RETURNING repo",
      account,
      repo,
      at,
    )
    .toArray();
}

// ---- plans_notices ----

/** Record notice `key`; false when it was recorded before (so it isn't sent again). */
function insertNotice(
  sql: SqlStorage,
  account: string,
  key: string,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO plans_notices (account, key, at) VALUES (?, ?, ?) ON CONFLICT (account, key) DO NOTHING RETURNING key",
        account,
        key,
        at,
      )
      .toArray().length > 0
  );
}

export {
  selectAccountRow as selectAccount,
  setPlanRow as setPlan,
  addStorage,
  setStorageLevel,
  selectMinutes,
  addMinutes,
  insertCharge,
  pruneCharges,
  selectRepoStorage,
  upsertRepoStorage,
  selectLargest,
  selectLastPush,
  setLastPush,
  insertNotice,
};
