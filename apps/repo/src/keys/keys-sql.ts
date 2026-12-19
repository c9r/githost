// The keys Domain's DO SQL (migrations/keys/0001-initial.sql).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as KeyPlace from "@githost/lib/key-place";
import migration0001 from "../../migrations/keys/0001-initial.sql";
import { UNKNOWN_SHAPE, type Shape } from "@githost/lib/known-keys";
import migration0002 from "../../migrations/keys/0002-shape.sql";
import migration0003 from "../../migrations/keys/0003-audit.sql";
import migration0004 from "../../migrations/keys/0004-jobs.sql";
import migration0005 from "../../migrations/keys/0005-audit-send.sql";
import migration0006 from "../../migrations/keys/0006-used.sql";
import migration0007 from "../../migrations/keys/0007-asks.sql";
import migration0008 from "../../migrations/keys/0008-sent-despite.sql";
import migration0009 from "../../migrations/keys/0009-workflows.sql";
import migration0010 from "../../migrations/keys/0010-sealed-as.sql";
import migration0011 from "../../migrations/keys/0011-mirror.sql";
import migration0012 from "../../migrations/keys/0012-agent-saver.sql";
import migration0013 from "../../migrations/keys/0013-asks-told.sql";
import migration0014 from "../../migrations/keys/0014-used-by-hour.sql";
import type * as Keys from "./keys.ts";

/** Append only. */
const migrations: readonly Migration[] = [
  { aspect: "keys", version: 1, name: "initial", sql: migration0001 },
  { aspect: "keys", version: 2, name: "shape", sql: migration0002 },
  { aspect: "keys", version: 3, name: "audit", sql: migration0003 },
  { aspect: "keys", version: 4, name: "jobs", sql: migration0004 },
  { aspect: "keys", version: 5, name: "audit-send", sql: migration0005 },
  { aspect: "keys", version: 6, name: "used", sql: migration0006 },
  { aspect: "keys", version: 7, name: "asks", sql: migration0007 },
  {
    aspect: "keys",
    version: 8,
    name: "sent-despite",
    sql: migration0008,
  },
  { aspect: "keys", version: 9, name: "workflows", sql: migration0009 },
  { aspect: "keys", version: 10, name: "sealed-as", sql: migration0010 },
  { aspect: "keys", version: 11, name: "mirror", sql: migration0011 },
  { aspect: "keys", version: 12, name: "agent-saver", sql: migration0012 },
  { aspect: "keys", version: 13, name: "asks-told", sql: migration0013 },
  { aspect: "keys", version: 14, name: "used-by-hour", sql: migration0014 },
];

type KeyRow = {
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly box: string;
  readonly place: string;
  readonly shape: string;
  readonly version: number;
  readonly savedBy: number;
  readonly savedAt: number;
  readonly saverHome: number | null;
  readonly changedBy: number;
  readonly changedAt: number;
  readonly sealedAs: string | null;
};

type UserRow = {
  readonly number: number;
  readonly agentId: number;
  readonly fromId: number;
  readonly ownerId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: number;
};

const KEY_COLUMNS =
  "number, name, about, box, place, shape, version, saved_by AS savedBy, saved_at AS savedAt, " +
  "saver_home AS saverHome, changed_by AS changedBy, changed_at AS changedAt, sealed_as AS sealedAs";
const USER_COLUMNS =
  "number, agent_id AS agentId, from_id AS fromId, owner_id AS ownerId, " +
  "given_by AS givenBy, given_at AS givenAt, until, may_pass_on AS mayPassOn";

/** A stored place was checked when it was written, so one that doesn't read is a damaged row. */
function fromKeyRow(row: KeyRow): Keys.Val {
  const place = KeyPlace.readPlace(JSON.parse(row.place));
  if (typeof place === "string") throw new Error("key row: " + place);
  return {
    ...row,
    place,
    shape: row.shape === "" ? UNKNOWN_SHAPE : (JSON.parse(row.shape) as Shape),
    sealedAs: row.sealedAs ?? undefined,
  };
}

const fromUserRow = (row: UserRow): Keys.UserVal => ({
  ...row,
  mayPassOn: row.mayPassOn !== 0,
});

type OwnerRow = { readonly tenantId: number; readonly generation: number };

/** Who answers for the agents here; undefined before the first key. */
function selectOwner(sql: SqlStorage): Keys.Owner | undefined {
  return sql
    .exec<OwnerRow>(
      "SELECT tenant_id AS tenantId, generation FROM keys_home WHERE one = 1",
    )
    .toArray()[0];
}

/** `scope`: the first part of its keys' ids, which the audit log's triggers name them by. */
function putOwner(sql: SqlStorage, owner: Keys.Owner, scope: string): void {
  sql
    .exec(
      "INSERT INTO keys_home (one, tenant_id, generation, next, scope) VALUES (1, ?, ?, 1, ?) " +
        "ON CONFLICT (one) DO UPDATE SET tenant_id = excluded.tenant_id, " +
        "generation = excluded.generation, scope = excluded.scope RETURNING one",
      owner.tenantId,
      owner.generation,
      scope,
    )
    .toArray();
}

/** The next key's number, taken whether or not the key is then saved. */
function takeNumber(sql: SqlStorage): number {
  return sql
    .exec<{ taken: number }>(
      "UPDATE keys_home SET next = next + 1 WHERE one = 1 RETURNING next - 1 AS taken",
    )
    .one().taken;
}

function countKeys(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM keys_saved").one()
    .n;
}

function selectKey(sql: SqlStorage, ref: Keys.Ref): Keys.Val | undefined {
  const row = sql
    .exec<KeyRow>(
      "SELECT " + KEY_COLUMNS + " FROM keys_saved WHERE number = ?",
      ref.number,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromKeyRow(row);
}

function hasName(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("SELECT number FROM keys_saved WHERE name = ?", name).toArray()
      .length > 0
  );
}

/** Every key, by name: at most MAX_KEYS. */
function selectKeys(sql: SqlStorage): readonly Keys.Val[] {
  return sql
    .exec<KeyRow>("SELECT " + KEY_COLUMNS + " FROM keys_saved ORDER BY name")
    .toArray()
    .map(fromKeyRow);
}

/** `sentDespite`: the service the value looked like the key of, when the person sent it elsewhere anyway. */
function insertKey(
  sql: SqlStorage,
  key: Keys.Def,
  sentDespite: string | null = null,
): Keys.Val {
  return fromKeyRow(
    sql
      .exec<KeyRow>(
        "INSERT INTO keys_saved (number, name, about, box, place, shape, version, saved_by, saved_at, " +
          "saver_home, changed_by, changed_at, sent_despite) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?) RETURNING " +
          KEY_COLUMNS,
        key.number,
        key.name,
        key.about,
        key.box,
        JSON.stringify(key.place),
        JSON.stringify(key.shape),
        key.savedBy,
        key.savedAt,
        key.saverHome,
        key.savedBy,
        key.savedAt,
        sentDespite,
      )
      .one(),
  );
}

/**
 * `key` as it's now to be, at its next version. A new box was sealed here, under this repository's own
 * id, so a restored key's `sealed_as` goes with the box it named. `sentDespite`: the service the new value looked like the key of,
 * when its writer sent it elsewhere anyway (in this change's audit entry); null for any other change.
 */
function updateKey(
  sql: SqlStorage,
  key: Keys.Val,
  sentDespite: string | null = null,
): Keys.Val {
  return fromKeyRow(
    sql
      .exec<KeyRow>(
        "UPDATE keys_saved SET sealed_as = iif(box IS ?, sealed_as, NULL), about = ?, box = ?, place = ?, " +
          "shape = ?, version = version + 1, saved_by = ?, saved_at = ?, saver_home = ?, changed_by = ?, " +
          "changed_at = ?, sent_despite = ? WHERE number = ? RETURNING " +
          KEY_COLUMNS,
        key.box,
        key.about,
        key.box,
        JSON.stringify(key.place),
        JSON.stringify(key.shape),
        key.savedBy,
        key.savedAt,
        key.saverHome,
        key.changedBy,
        key.changedAt,
        sentDespite,
        key.number,
      )
      .one(),
  );
}

/** The key and everyone's use of it. False when there was none. */
function deleteKey(sql: SqlStorage, ref: Keys.Ref): boolean {
  sql
    .exec(
      "DELETE FROM keys_users WHERE number = ? RETURNING number",
      ref.number,
    )
    .toArray();
  deleteWorkflows(sql, ref);
  deleteMirror(sql, ref);
  sql
    .exec("DELETE FROM keys_used WHERE number = ? RETURNING number", ref.number)
    .toArray();
  return (
    sql
      .exec(
        "DELETE FROM keys_saved WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

/** Every agent given a key, in the order they were: at most MAX_USERS. */
function selectUsers(sql: SqlStorage, ref: Keys.Ref): readonly Keys.UserVal[] {
  return sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        " FROM keys_users WHERE number = ? ORDER BY given_at, agent_id",
      ref.number,
    )
    .toArray()
    .map(fromUserRow);
}

/** What one agent was given by a person, and hasn't run out: `limit` at most, by the key's number. */
function selectUsesOf(
  sql: SqlStorage,
  agentId: number,
  now: number,
  limit: number,
): readonly Keys.UserVal[] {
  return sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        " FROM keys_users WHERE agent_id = ? AND from_id = 0 AND (until IS NULL OR until > ?) " +
        "ORDER BY number LIMIT ?",
      agentId,
      now,
      limit,
    )
    .toArray()
    .map(fromUserRow);
}

/** Each key's first `most` agents, with how many it has in all. */
function selectFirstUsers(
  sql: SqlStorage,
  most: number,
): readonly (Keys.UserVal & { readonly count: number })[] {
  return sql
    .exec<UserRow & { readonly count: number }>(
      "SELECT * FROM (SELECT " +
        USER_COLUMNS +
        ", COUNT(*) OVER (PARTITION BY number) AS count, ROW_NUMBER() OVER " +
        "(PARTITION BY number ORDER BY given_at, agent_id) AS place FROM keys_users) " +
        "WHERE place <= ? ORDER BY number, place",
      most,
    )
    .toArray()
    .map((row) => ({ ...fromUserRow(row), count: row.count }));
}

/** The use of a key `agentId` was given by a person. */
function selectUser(
  sql: SqlStorage,
  ref: Keys.UserRef,
): Keys.UserVal | undefined {
  const row = sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        " FROM keys_users WHERE number = ? AND agent_id = ? AND from_id = ?",
      ref.number,
      ref.agentId,
      ref.fromId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromUserRow(row);
}

function upsertUser(sql: SqlStorage, user: Keys.UserVal): Keys.UserVal {
  return fromUserRow(
    sql
      .exec<UserRow>(
        "INSERT INTO keys_users (number, agent_id, from_id, owner_id, given_by, given_at, " +
          "until, may_pass_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (number, agent_id, from_id) DO UPDATE SET owner_id = excluded.owner_id, " +
          "given_by = excluded.given_by, given_at = excluded.given_at, until = excluded.until, " +
          "may_pass_on = excluded.may_pass_on RETURNING " +
          USER_COLUMNS,
        user.number,
        user.agentId,
        user.fromId,
        user.ownerId,
        user.givenBy,
        user.givenAt,
        user.until,
        user.mayPassOn ? 1 : 0,
      )
      .one(),
  );
}

/** However the agent came by it. False when it had none. */
function deleteUser(
  sql: SqlStorage,
  ref: Keys.Ref & { readonly agentId: number },
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_users WHERE number = ? AND agent_id = ? RETURNING number",
        ref.number,
        ref.agentId,
      )
      .toArray().length > 0
  );
}

function deleteUsers(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_users RETURNING number").toArray();
}

/** Jobs past their end that one write clears, at most. */
const PRUNE_JOBS = 20;

/** Job `jobId` may use exactly `numbers` until `endsAt`; what it had before is replaced. */
function putJob(
  sql: SqlStorage,
  jobId: number,
  endsAt: number,
  numbers: readonly number[],
  now: number,
): void {
  const ended = sql
    .exec<{ job_id: number }>(
      "DELETE FROM keys_jobs WHERE job_id IN (SELECT job_id FROM keys_jobs WHERE ends_at <= ? LIMIT ?) RETURNING job_id",
      now,
      PRUNE_JOBS,
    )
    .toArray()
    .map((r) => r.job_id);
  for (const id of [...ended, jobId])
    sql
      .exec("DELETE FROM keys_job_keys WHERE job_id = ? RETURNING number", id)
      .toArray();
  sql
    .exec(
      "INSERT INTO keys_jobs (job_id, ends_at) VALUES (?, ?) " +
        "ON CONFLICT (job_id) DO UPDATE SET ends_at = excluded.ends_at RETURNING job_id",
      jobId,
      endsAt,
    )
    .toArray();
  for (const number of numbers)
    sql
      .exec(
        "INSERT INTO keys_job_keys (job_id, number) VALUES (?, ?) RETURNING number",
        jobId,
        number,
      )
      .toArray();
}

/** The keys job `jobId` may use now; none once it has ended or been removed. */
function selectJobKeys(
  sql: SqlStorage,
  jobId: number,
  now: number,
): ReadonlySet<number> {
  return new Set(
    sql
      .exec<{ number: number }>(
        // Given to workflows still: taken away, the job's next use fails.
        "SELECT k.number FROM keys_jobs j JOIN keys_job_keys k ON k.job_id = j.job_id " +
          "JOIN keys_workflows w ON w.number = k.number " +
          "WHERE j.job_id = ? AND j.ends_at > ? AND (w.until IS NULL OR w.until > ?)",
        jobId,
        now,
        now,
      )
      .toArray()
      .map((r) => r.number),
  );
}

/** Job `jobId` uses nothing more. */
function deleteJob(sql: SqlStorage, jobId: number): void {
  sql
    .exec("DELETE FROM keys_job_keys WHERE job_id = ? RETURNING number", jobId)
    .toArray();
  sql
    .exec("DELETE FROM keys_jobs WHERE job_id = ? RETURNING job_id", jobId)
    .toArray();
}

/** No job uses anything: the repository changed hands. */
function deleteJobs(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_job_keys RETURNING number").toArray();
  sql.exec("DELETE FROM keys_jobs RETURNING job_id").toArray();
}

/** Every key and every use of one, each with its entry: the repository is purged. */
function deleteKeys(sql: SqlStorage): void {
  deleteUsers(sql);
  deleteAllWorkflows(sql);
  deleteAllMirror(sql);
  sql.exec("DELETE FROM keys_saved RETURNING number").toArray();
}

type WorkflowsRow = {
  readonly number: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
};

const WORKFLOWS_COLUMNS =
  "number, given_by AS givenBy, given_at AS givenAt, until";

/** Key `number` given to the repository's workflows, until `until` (null: until taken away). */
function putWorkflows(sql: SqlStorage, row: WorkflowsRow): WorkflowsRow {
  return sql
    .exec<WorkflowsRow>(
      "INSERT INTO keys_workflows (number, given_by, given_at, until) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (number) DO UPDATE SET given_by = excluded.given_by, given_at = excluded.given_at, " +
        "until = excluded.until RETURNING " +
        WORKFLOWS_COLUMNS,
      row.number,
      row.givenBy,
      row.givenAt,
      row.until,
    )
    .one();
}

/** Each key given to workflows (or only `number`'s), by number. */
function selectWorkflows(
  sql: SqlStorage,
  number?: number,
): Map<number, WorkflowsRow> {
  const rows =
    number === undefined
      ? sql.exec<WorkflowsRow>(
          "SELECT " + WORKFLOWS_COLUMNS + " FROM keys_workflows",
        )
      : sql.exec<WorkflowsRow>(
          "SELECT " +
            WORKFLOWS_COLUMNS +
            " FROM keys_workflows WHERE number = ?",
          number,
        );
  return new Map(rows.toArray().map((r) => [r.number, r]));
}

/** Whether it was there to take away. */
function deleteWorkflows(sql: SqlStorage, ref: Keys.Ref): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_workflows WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

function deleteAllWorkflows(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_workflows RETURNING number").toArray();
}

type MirrorRow = {
  readonly number: number;
  readonly givenBy: number;
  readonly givenAt: number;
};

const MIRROR_COLUMNS = "number, given_by AS givenBy, given_at AS givenAt";

/** Key `number` given to the repository's mirror, until it's taken away. */
function putMirror(sql: SqlStorage, row: MirrorRow): MirrorRow {
  return sql
    .exec<MirrorRow>(
      "INSERT INTO keys_mirror (number, given_by, given_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (number) DO UPDATE SET given_by = excluded.given_by, given_at = excluded.given_at " +
        "RETURNING " +
        MIRROR_COLUMNS,
      row.number,
      row.givenBy,
      row.givenAt,
    )
    .one();
}

/** Each key given to the mirror (or only `number`'s), by number. */
function selectMirror(
  sql: SqlStorage,
  number?: number,
): Map<number, MirrorRow> {
  const rows =
    number === undefined
      ? sql.exec<MirrorRow>("SELECT " + MIRROR_COLUMNS + " FROM keys_mirror")
      : sql.exec<MirrorRow>(
          "SELECT " + MIRROR_COLUMNS + " FROM keys_mirror WHERE number = ?",
          number,
        );
  return new Map(rows.toArray().map((r) => [r.number, r]));
}

/** Whether it was there to take away. */
function deleteMirror(sql: SqlStorage, ref: Keys.Ref): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_mirror WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

function deleteAllMirror(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_mirror RETURNING number").toArray();
}

/** When a key was last sent with, by each kind of user; absent: never, or not in the record any more. */
type LastSent = Partial<Record<Keys.UsedBy["kind"], number>>;

/**
 * When each key (or only `number`) was last sent with, by any agent, CI job or mirror: the latest in the last hour
 * that kind sent anything, so it costs that hour's rows, and any refused since, not the record's 90 days.
 */
function selectLastSent(
  sql: SqlStorage,
  number?: number,
): Map<number, LastSent> {
  const sent = new Map<number, LastSent>();
  const rows = sql
    .exec<{
      readonly number: number;
      readonly kind: Keys.UsedBy["kind"];
      readonly at: number | null;
    }>(
      "SELECT k.number, w.kind, (SELECT MAX(u.last_sent_at) FROM keys_used u WHERE u.number = k.number " +
        "AND u.who_kind = w.kind AND u.last_sent_at IS NOT NULL AND u.hour = (SELECT h.hour FROM keys_used h " +
        "WHERE h.number = k.number AND h.who_kind = w.kind AND h.last_sent_at IS NOT NULL ORDER BY h.hour DESC LIMIT 1)) AS at " +
        "FROM keys_saved k CROSS JOIN (SELECT 'agent' AS kind UNION ALL SELECT 'job' UNION ALL SELECT 'mirror') w" +
        (number === undefined ? "" : " WHERE k.number = ?"),
      ...(number === undefined ? [] : [number]),
    )
    .toArray();
  for (const { number: key, kind, at } of rows)
    if (at !== null) sent.set(key, { ...sent.get(key), [kind]: at });
  return sent;
}

/** This object's name (`r7`), which its keys' ids start with; undefined before the first key. */
function selectScope(sql: SqlStorage): string | undefined {
  return sql
    .exec<{ readonly scope: string }>(
      "SELECT scope FROM keys_home WHERE one = 1",
    )
    .toArray()[0]?.scope;
}

/** The tries at sending audit copies that have failed in a row. */
function selectSendFailed(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly failed: number }>(
        "SELECT failed FROM keys_audit_send WHERE one = 1",
      )
      .toArray()[0]?.failed ?? 0
  );
}

function putSendFailed(sql: SqlStorage, failed: number): void {
  sql
    .exec(
      "INSERT INTO keys_audit_send (one, failed) VALUES (1, ?) " +
        "ON CONFLICT (one) DO UPDATE SET failed = excluded.failed RETURNING one",
      failed,
    )
    .toArray();
}

/** Rows of the record of use older than the cut that one new row clears, at most: more than it adds. */
const PRUNE_USED = 3;

/** Count each use into its hour's row; a new row clears a few from before `keepFrom`. */
function recordUses(
  sql: SqlStorage,
  uses: readonly Keys.UseRecord[],
  now: number,
  keepFrom: number,
): void {
  const hour = now - (now % 3_600_000);
  let added = false;
  for (const u of uses) {
    const [row] = sql
      .exec<{ readonly asks: number }>(
        "INSERT INTO keys_used (number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (number, who_kind, who_id, hour, host, call) DO UPDATE SET " +
          "sent = sent + excluded.sent, refused = refused + excluded.refused, last_at = excluded.last_at, " +
          "last_sent_at = coalesce(excluded.last_sent_at, last_sent_at), why = coalesce(excluded.why, why) RETURNING sent + refused AS asks",
        u.number,
        u.by.kind,
        u.by.id,
        hour,
        u.host,
        u.call,
        u.why === null ? 1 : 0,
        u.why === null ? 0 : 1,
        now,
        u.why === null ? now : null,
        u.why,
      )
      .toArray();
    added ||= row?.asks === 1;
  }
  if (!added) return;
  sql
    .exec(
      "DELETE FROM keys_used WHERE rowid IN (SELECT rowid FROM keys_used WHERE hour < ? LIMIT ?) RETURNING number",
      keepFrom,
      PRUNE_USED,
    )
    .toArray();
}

type UsedRow = {
  readonly kind: Keys.UsedBy["kind"];
  readonly id: number;
  readonly hour: number;
  readonly host: string;
  readonly call: string;
  readonly sent: number;
  readonly refused: number;
  readonly lastAt: number;
  readonly lastSentAt: number | null;
  readonly why: string | null;
};

/** Where a page of the record ends: the last row's hour and its rowid. */
interface UsedCursor {
  readonly hour: number;
  readonly row: number;
}

/** One key's record, the latest hour first: `limit` rows after `after` (null: from the latest). */
function selectUsed(
  sql: SqlStorage,
  ref: Keys.Ref,
  after: UsedCursor | null,
  limit: number,
): { readonly used: Keys.Used; readonly cursor: UsedCursor }[] {
  const hour = after?.hour ?? Number.MAX_SAFE_INTEGER;
  const row = after?.row ?? Number.MAX_SAFE_INTEGER;
  return sql
    .exec<UsedRow & { readonly row: number }>(
      "SELECT rowid AS row, who_kind AS kind, who_id AS id, hour, host, call, sent, refused, last_at AS lastAt, " +
        "last_sent_at AS lastSentAt, why FROM keys_used WHERE number = ? AND (hour, rowid) < (?, ?) " +
        "ORDER BY hour DESC, rowid DESC LIMIT ?",
      ref.number,
      hour,
      row,
      limit,
    )
    .toArray()
    .map(({ row: r, kind, id, ...rest }) => ({
      used: { by: { kind, id }, ...rest },
      cursor: { hour: rest.hour, row: r },
    }));
}

/**
 * The subquery for when agent `u.agent_id` last sent a request with key `u.number`: the latest in its last hour
 * with one. An agent refused since reads past its refused hours.
 */
const AGENT_LAST_SENT =
  "(SELECT MAX(last_sent_at) FROM keys_used WHERE number = u.number AND who_kind = 'agent' AND who_id = u.agent_id " +
  "AND hour = (SELECT hour FROM keys_used WHERE number = u.number AND who_kind = 'agent' AND who_id = u.agent_id " +
  "AND last_sent_at IS NOT NULL ORDER BY hour DESC LIMIT 1))";

/** When each agent given key `number` last sent a request with it (none refused counts). */
function selectUsersLastSent(
  sql: SqlStorage,
  number: number,
): Map<number, number> {
  return new Map(
    sql
      .exec<{ readonly id: number; readonly at: number | null }>(
        "SELECT u.agent_id AS id, " +
          AGENT_LAST_SENT +
          " AS at FROM keys_users u WHERE u.number = ?",
        number,
      )
      .toArray()
      .flatMap((r) => (r.at === null ? [] : [[r.id, r.at] as const])),
  );
}

/** When agent `agentId` last sent a request with each key it was given, by key number (none refused counts). */
function selectAgentLastSent(
  sql: SqlStorage,
  agentId: number,
): Map<number, number> {
  return new Map(
    sql
      .exec<{ readonly number: number; readonly at: number | null }>(
        "SELECT u.number, " +
          AGENT_LAST_SENT +
          " AS at FROM keys_users u WHERE u.agent_id = ?",
        agentId,
      )
      .toArray()
      .flatMap((r) => (r.at === null ? [] : [[r.number, r.at] as const])),
  );
}

type AskRow = {
  readonly id: number;
  readonly agentId: number;
  readonly ownerId: number;
  readonly name: string;
  readonly place: string;
  readonly why: string;
  readonly askedAt: number;
  readonly told: string;
};

const ASK_COLUMNS =
  "id, agent_id AS agentId, owner_id AS ownerId, name, place, why, asked_at AS askedAt, told";

/** `told` as kept: [{id, login}], written here alone. */
function toldOf(text: string): readonly Keys.Told[] {
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error("ask row: told isn't a list");
  return v.map((t: unknown): Keys.Told => {
    const id: unknown = Reflect.get(Object(t), "id");
    const login: unknown = Reflect.get(Object(t), "login");
    const chain: unknown = Reflect.get(Object(t), "chain");
    if (
      typeof id !== "number" ||
      typeof login !== "string" ||
      typeof chain !== "boolean"
    )
      throw new Error("ask row: told of no known form");
    return { id, login, chain };
  });
}

function fromAskRow(row: AskRow): Keys.Ask {
  const place = KeyPlace.readPlace(JSON.parse(row.place));
  if (typeof place === "string") throw new Error("ask row: " + place);
  return { ...row, place, told: toldOf(row.told) };
}

/** An agent's ask, replacing its last for that name. */
function putAsk(sql: SqlStorage, ask: Omit<Keys.Ask, "id" | "told">): Keys.Ask {
  return fromAskRow(
    sql
      .exec<AskRow>(
        "INSERT INTO keys_asks (agent_id, owner_id, name, place, why, asked_at) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (agent_id, name) DO UPDATE SET owner_id = excluded.owner_id, place = excluded.place, " +
          "why = excluded.why, asked_at = excluded.asked_at RETURNING " +
          ASK_COLUMNS,
        ask.agentId,
        ask.ownerId,
        ask.name,
        JSON.stringify(ask.place),
        ask.why,
        ask.askedAt,
      )
      .one(),
  );
}

function selectAsk(sql: SqlStorage, id: number): Keys.Ask | undefined {
  const row = sql
    .exec<AskRow>("SELECT " + ASK_COLUMNS + " FROM keys_asks WHERE id = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromAskRow(row);
}

/** Every open ask, oldest first (at most MAX_ASKS). */
function selectAsks(sql: SqlStorage): Keys.Ask[] {
  return sql
    .exec<AskRow>("SELECT " + ASK_COLUMNS + " FROM keys_asks ORDER BY id")
    .toArray()
    .map(fromAskRow);
}

/** Whether `agentId` has an open ask for `name`, which a new one would replace rather than add to. */
function hasAsk(sql: SqlStorage, agentId: number, name: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM keys_asks WHERE agent_id = ? AND name = ?",
        agentId,
        name,
      )
      .toArray().length > 0
  );
}

function countAsksBy(sql: SqlStorage, agentId: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM keys_asks WHERE agent_id = ?",
      agentId,
    )
    .one().n;
}

function countAsks(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT count(*) AS n FROM keys_asks")
    .one().n;
}

/** The ask gone, as it stood; undefined when there was none. */
function deleteAsk(sql: SqlStorage, id: number): Keys.Ask | undefined {
  const row = sql
    .exec<AskRow>(
      "DELETE FROM keys_asks WHERE id = ? RETURNING " + ASK_COLUMNS,
      id,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAskRow(row);
}

/** Who an ask's line went to. */
function setTold(
  sql: SqlStorage,
  id: number,
  told: readonly Keys.Told[],
): void {
  sql.exec(
    "UPDATE keys_asks SET told = ? WHERE id = ?",
    JSON.stringify(told),
    id,
  );
}

/** No ask stands: the repository changed hands. */
function deleteAsks(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_asks RETURNING id").toArray();
}

export type { LastSent, MirrorRow, UsedCursor, WorkflowsRow };
export {
  countAsks,
  countAsksBy,
  deleteAsk,
  setTold,
  deleteAsks,
  hasAsk,
  putAsk,
  selectAsk,
  selectAsks,
  countKeys,
  recordUses,
  selectAgentLastSent,
  selectLastSent,
  selectUsed,
  deleteAllWorkflows,
  deleteKeys,
  putSendFailed,
  selectScope,
  selectSendFailed,
  deleteJob,
  deleteJobs,
  putJob,
  selectJobKeys,
  deleteKey,
  deleteUser,
  deleteUsers,
  hasName,
  insertKey,
  migrations,
  putOwner,
  selectFirstUsers,
  selectKey,
  selectKeys,
  selectOwner,
  selectUser,
  selectUsers,
  selectUsesOf,
  takeNumber,
  updateKey,
  upsertUser,
  putWorkflows,
  selectWorkflows,
  deleteWorkflows,
  selectUsersLastSent,
  putMirror,
  selectMirror,
  deleteMirror,
  deleteAllMirror,
};
