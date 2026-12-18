// The codespaces aspect's DO SQL (migrations/codespaces/0001-secrets.sql). Only codespaces-ops writes it.
// A value here is always a box sealed to the engine's keys ring; nothing here opens it.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as KeyPlace from "@githost/lib/key-place";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/codespaces/0001-secrets.sql";
import migration0002 from "../../migrations/codespaces/0002-agents.sql";
import migration0003 from "../../migrations/codespaces/0003-sealed-as.sql";
import * as Codespaces from "./codespaces.ts";

/** Append only. */
const migrations: readonly Migration[] = [
  { aspect: "codespaces", version: 1, name: "secrets", sql: migration0001 },
  { aspect: "codespaces", version: 2, name: "agents", sql: migration0002 },
  { aspect: "codespaces", version: 3, name: "sealed-as", sql: migration0003 },
];

type Row = {
  readonly name: string;
  readonly box: string;
  readonly version: number;
  readonly place: string | null;
  readonly visibility: Codespaces.Visibility;
  readonly created_at: number;
  readonly updated_at: number;
  readonly updated_by: number;
  readonly agents: Codespaces.Agents;
  readonly shape: string | null;
  readonly sealed_as: string | null;
  readonly selected_count: number;
  readonly selected_agents_count: number;
};

/** A stored place was checked when it was written, so one that doesn't read is a damaged row. */
function placeOf(text: string | null): KeyPlace.Place | null {
  if (text === null) return null;
  const place = KeyPlace.readPlace(JSON.parse(text));
  if (typeof place === "string") throw new Error("codespaces secret: " + place);
  return place;
}

const secretOf = (r: Row): Codespaces.SecretVal => ({
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
  version: r.version,
  visibility: r.visibility,
  place: placeOf(r.place),
  selectedCount: r.selected_count,
  // Never a choice for the Remote Control login (codespaces-ops.ts chosenPerAgent): one kept for it applies nowhere.
  ...(r.name === Codespaces.LOGIN_NAME
    ? { agents: "all" as const, selectedAgentsCount: 0 }
    : { agents: r.agents, selectedAgentsCount: r.selected_agents_count }),
});

/** A stored shape was made by keyShapeOf as the value was set; none (older rows): the unknown one. */
function shapeOf(text: string | null): Codespaces.StandInShape {
  if (text === null) return Codespaces.UNKNOWN_SHAPE;
  const v: unknown = JSON.parse(text);
  const r =
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return typeof r["prefix"] === "string" &&
    typeof r["length"] === "number" &&
    (r["alphabet"] === "base64url" ||
      r["alphabet"] === "base62" ||
      r["alphabet"] === "hex")
    ? { prefix: r["prefix"], length: r["length"], alphabet: r["alphabet"] }
    : Codespaces.UNKNOWN_SHAPE;
}

/** A secret's row with its selections' sizes: one indexed count each, by the selection's primary key. */
const WITH_COUNT =
  "SELECT s.*, (SELECT COUNT(*) FROM codespaces_selected c WHERE c.name = s.name) AS selected_count, (SELECT COUNT(*) FROM codespaces_selected_agents a WHERE a.name = s.name) AS selected_agents_count FROM codespaces_secrets s";

function selectSecret(
  sql: SqlStorage,
  name: string,
): Codespaces.SecretVal | undefined {
  const [row] = sql.exec<Row>(WITH_COUNT + " WHERE s.name = ?", name).toArray();
  return row === undefined ? undefined : secretOf(row);
}

function selectSecrets(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Codespaces.SecretVal[] {
  return sql
    .exec<Row>(WITH_COUNT + " ORDER BY s.name LIMIT ? OFFSET ?", limit, offset)
    .toArray()
    .map(secretOf);
}

const countSecrets = (sql: SqlStorage): number =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codespaces_secrets").one()
    .n;

interface Write {
  readonly name: string;
  /** Undefined: the value is kept. */
  readonly box: string | undefined;
  readonly place: KeyPlace.Place | null;
  readonly visibility: Codespaces.Visibility;
  readonly agents: Codespaces.Agents;
  /** Undefined: kept with the value (only a new value has a new shape). */
  readonly shape: Codespaces.StandInShape | undefined;
  readonly now: number;
  readonly by: number;
}

/** Insert or update; the caller checked the box is given for a new one. */
function putSecret(sql: SqlStorage, w: Write): void {
  const place = w.place === null ? null : JSON.stringify(w.place);
  if (w.box === undefined)
    sql.exec(
      "UPDATE codespaces_secrets SET place = ?, visibility = ?, agents = ?, updated_at = ?, updated_by = ? WHERE name = ?",
      place,
      w.visibility,
      w.agents,
      w.now,
      w.by,
      w.name,
    );
  else
    sql.exec(
      `INSERT INTO codespaces_secrets (name, box, version, place, visibility, agents, shape, created_at, updated_at, updated_by)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET box = excluded.box, version = version + 1, place = excluded.place,
         visibility = excluded.visibility, agents = excluded.agents, shape = excluded.shape,
         sealed_as = NULL, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      w.name,
      w.box,
      place,
      w.visibility,
      w.agents,
      w.shape === undefined ? null : JSON.stringify(w.shape),
      w.now,
      w.now,
      w.by,
    );
}

/**
 * A holder's write-back (a refreshed login): the box replaced, its version kept, and only while it is still
 * `version`. Whether it was.
 */
function writeBack(
  sql: SqlStorage,
  name: string,
  version: number,
  box: string,
  now: number,
): boolean {
  return (
    sql.exec(
      "UPDATE codespaces_secrets SET box = ?, updated_at = ? WHERE name = ? AND version = ?",
      box,
      now,
      name,
      version,
    ).rowsWritten > 0
  );
}

/**
 * The one-time carry of a live login from auth's old Claude store (codespaces-claude-ops carry): inserted at its
 * old generation as its version, and only when there's none already, so a person's own secret always wins.
 */
function insertCarried(
  sql: SqlStorage,
  w: {
    readonly name: string;
    readonly box: string;
    readonly version: number;
    readonly now: number;
    readonly by: number;
  },
): boolean {
  return (
    sql.exec(
      `INSERT INTO codespaces_secrets (name, box, version, place, visibility, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, NULL, 'selected', ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
      w.name,
      w.box,
      w.version,
      w.now,
      w.now,
      w.by,
    ).rowsWritten > 0
  );
}

/** Whether there was one; its selections go with it. */
function deleteSecret(sql: SqlStorage, name: string): boolean {
  sql.exec("DELETE FROM codespaces_selected WHERE name = ?", name);
  sql.exec("DELETE FROM codespaces_selected_agents WHERE name = ?", name);
  return (
    sql.exec("DELETE FROM codespaces_secrets WHERE name = ?", name)
      .rowsWritten > 0
  );
}

function selectSelected(
  sql: SqlStorage,
  name: string,
  limit: number,
  offset: number,
): number[] {
  return sql
    .exec<{ repo_id: number }>(
      "SELECT repo_id FROM codespaces_selected WHERE name = ? ORDER BY repo_id LIMIT ? OFFSET ?",
      name,
      limit,
      offset,
    )
    .toArray()
    .map((r) => r.repo_id);
}

const countSelected = (sql: SqlStorage, name: string): number =>
  sql
    .exec<{
      n: number;
    }>("SELECT COUNT(*) AS n FROM codespaces_selected WHERE name = ?", name)
    .one().n;

function setSelected(
  sql: SqlStorage,
  name: string,
  repoIds: readonly number[],
): void {
  sql.exec("DELETE FROM codespaces_selected WHERE name = ?", name);
  for (const id of new Set(repoIds)) addSelected(sql, name, id);
}

function addSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "INSERT INTO codespaces_selected (name, repo_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
    name,
    repoId,
  );
}

function removeSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "DELETE FROM codespaces_selected WHERE name = ? AND repo_id = ?",
    name,
    repoId,
  );
}

/**
 * The secrets that apply to a start in `repoId`, with their boxes: every one at "all", the "private" ones
 * when it's private, and the "selected" ones selected for it. With no repository, only "all". At most
 * MAX_SECRETS, which is all a level keeps. Never the login (Codespaces.LOGIN_NAME): it's handed only to its
 * lease's holder, through the container door, and never goes in a start's answer or an environment.
 */
function selectForStart(
  sql: SqlStorage,
  repoId: number | null,
  isPrivate: boolean,
  agentId: number | null,
  max: number,
): Codespaces.StartSecret[] {
  return sql
    .exec<Row>(
      `SELECT * FROM codespaces_secrets s
       WHERE s.name <> ?
         AND (s.visibility = 'all'
          OR (s.visibility = 'private' AND ?)
          OR (s.visibility = 'selected' AND EXISTS (
                SELECT 1 FROM codespaces_selected c WHERE c.name = s.name AND c.repo_id = ?)))
         AND (s.agents = 'all' OR EXISTS (
                SELECT 1 FROM codespaces_selected_agents a WHERE a.name = s.name AND a.agent_id = ?))
       ORDER BY s.name LIMIT ?`,
      Codespaces.LOGIN_NAME,
      repoId !== null && isPrivate ? 1 : 0,
      repoId ?? 0,
      agentId ?? 0,
      max,
    )
    .toArray()
    .map((r) => {
      const place = placeOf(r.place);
      // With a place, no box leaves: the value goes only through the key door, asked per use.
      return {
        name: r.name,
        box: place === null ? r.box : null,
        place,
        shape: place === null ? null : shapeOf(r.shape),
        updatedAt: r.updated_at,
        ...(r.sealed_as === null ? {} : { sealedAs: r.sealed_as }),
      };
    });
}

/** A page of every secret with its box, by name, for a repository's export. */
function selectExported(
  sql: SqlStorage,
  after: string,
  limit: number,
): Codespaces.ExportedSecret<number>[] {
  return sql
    .exec<Row>(
      "SELECT * FROM codespaces_secrets WHERE name > ? ORDER BY name LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      name: r.name,
      box: r.box,
      version: r.version,
      place: placeOf(r.place),
      shape: r.shape === null ? null : shapeOf(r.shape),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      updatedBy: r.updated_by,
      restored: r.sealed_as !== null,
    }));
}

/** The level a secret's box was sealed for if a restore brought it; null for one set here; undefined: none. */
function selectSealedAs(
  sql: SqlStorage,
  name: string,
): string | null | undefined {
  const [row] = sql
    .exec<{
      sealed_as: string | null;
    }>("SELECT sealed_as FROM codespaces_secrets WHERE name = ?", name)
    .toArray();
  return row?.sealed_as;
}

/** A restored secret, new or in place of one restored before. */
function putRestored(
  sql: SqlStorage,
  s: Codespaces.ExportedSecret<number>,
  sealedAs: string,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO codespaces_secrets (name, box, version, place, visibility, agents, shape, created_at, updated_at, updated_by, sealed_as)
     VALUES (?, ?, ?, ?, 'all', 'all', ?, ?, ?, ?, ?)`,
    s.name,
    s.box,
    s.version,
    s.place === null ? null : JSON.stringify(s.place),
    s.shape === null ? null : JSON.stringify(s.shape),
    s.createdAt,
    s.updatedAt,
    s.updatedBy,
    sealedAs,
  );
}

/**
 * One secret as it applies, now, to a start in `repoId` for `agentId`: its box and place, by the same rule as
 * selectForStart. Undefined when it no longer applies (deleted, deselected, its repository or agent no longer
 * selected). The key door's per-use ask of a held-back secret (codespaces-ops useFor): a primary-key read and
 * at most two indexed probes.
 */
function selectApplying(
  sql: SqlStorage,
  name: string,
  repoId: number | null,
  isPrivate: boolean,
  agentId: number | null,
):
  | {
      readonly box: string;
      readonly place: KeyPlace.Place | null;
      readonly sealedAs: string | null;
    }
  | undefined {
  const [row] = sql
    .exec<{ box: string; place: string | null; sealed_as: string | null }>(
      `SELECT box, place, sealed_as FROM codespaces_secrets s
       WHERE s.name = ? AND s.name <> ?
         AND (s.visibility = 'all'
          OR (s.visibility = 'private' AND ?)
          OR (s.visibility = 'selected' AND EXISTS (
                SELECT 1 FROM codespaces_selected c WHERE c.name = s.name AND c.repo_id = ?)))
         AND (s.agents = 'all' OR EXISTS (
                SELECT 1 FROM codespaces_selected_agents a WHERE a.name = s.name AND a.agent_id = ?))`,
      name,
      Codespaces.LOGIN_NAME,
      repoId !== null && isPrivate ? 1 : 0,
      repoId ?? 0,
      agentId ?? 0,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        box: row.box,
        place: placeOf(row.place),
        sealedAs: row.sealed_as,
      };
}

/**
 * The secrets at this level that `agentId` uses, whatever their repositories (access.md §5's sentence, and
 * "never more than it has" at an agent's making): every 'all' one, and those selecting it. At most
 * MAX_SECRETS rows read, plus the agent's range of the selection index.
 */
function selectForAgent(
  sql: SqlStorage,
  agentId: number,
): Codespaces.AgentSecret[] {
  return sql
    .exec<{ name: string; place: string | null }>(
      `SELECT name, place FROM codespaces_secrets s
       WHERE s.name <> ? AND (s.agents = 'all' OR EXISTS (
         SELECT 1 FROM codespaces_selected_agents a WHERE a.name = s.name AND a.agent_id = ?))
       ORDER BY s.name LIMIT ?`,
      Codespaces.LOGIN_NAME,
      agentId,
      Codespaces.MAX_SECRETS,
    )
    .toArray()
    .map((r) => ({ name: r.name, place: placeOf(r.place) }));
}

function selectSelectedAgents(
  sql: SqlStorage,
  name: string,
  limit: number,
  offset: number,
): number[] {
  return sql
    .exec<{ agent_id: number }>(
      "SELECT agent_id FROM codespaces_selected_agents WHERE name = ? ORDER BY agent_id LIMIT ? OFFSET ?",
      name,
      limit,
      offset,
    )
    .toArray()
    .map((r) => r.agent_id);
}

const countSelectedAgents = (sql: SqlStorage, name: string): number =>
  sql
    .exec<{
      n: number;
    }>(
      "SELECT COUNT(*) AS n FROM codespaces_selected_agents WHERE name = ?",
      name,
    )
    .one().n;

function setSelectedAgents(
  sql: SqlStorage,
  name: string,
  agentIds: readonly number[],
): void {
  sql.exec("DELETE FROM codespaces_selected_agents WHERE name = ?", name);
  for (const id of new Set(agentIds)) addSelectedAgent(sql, name, id);
}

function addSelectedAgent(
  sql: SqlStorage,
  name: string,
  agentId: number,
): void {
  sql.exec(
    "INSERT INTO codespaces_selected_agents (name, agent_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
    name,
    agentId,
  );
}

function removeSelectedAgent(
  sql: SqlStorage,
  name: string,
  agentId: number,
): void {
  sql.exec(
    "DELETE FROM codespaces_selected_agents WHERE name = ? AND agent_id = ?",
    name,
    agentId,
  );
}

/** One secret's box, whoever it's for: the login, whose lease says which agent holds it. */
function selectBox(sql: SqlStorage, name: string): string | undefined {
  const [row] = sql
    .exec<{
      box: string;
    }>("SELECT box FROM codespaces_secrets WHERE name = ?", name)
    .toArray();
  return row?.box;
}

/** One secret's box, and whether `agentId` is among the agents it's for (an organization's is for all). */
function selectBoxFor(
  sql: SqlStorage,
  name: string,
  agentId: number,
): { readonly box: string; readonly chosen: boolean } | undefined {
  const [row] = sql
    .exec<{ box: string; chosen: number }>(
      `SELECT box, (s.agents = 'all' OR EXISTS (
         SELECT 1 FROM codespaces_selected_agents a WHERE a.name = s.name AND a.agent_id = ?)) AS chosen
       FROM codespaces_secrets s WHERE s.name = ?`,
      agentId,
      name,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { box: row.box, chosen: row.chosen === 1 };
}

interface KeyRow {
  readonly keyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

function selectKey(sql: SqlStorage): KeyRow | undefined {
  const [row] = sql
    .exec<{ key_id: string; public_key: string; private_key: string }>(
      "SELECT key_id, public_key, private_key FROM codespaces_key WHERE one = 1",
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        keyId: row.key_id,
        publicKey: row.public_key,
        privateKey: row.private_key,
      };
}

function putKey(sql: SqlStorage, key: KeyRow): void {
  sql.exec(
    `INSERT INTO codespaces_key (one, key_id, public_key, private_key) VALUES (1, ?, ?, ?)
     ON CONFLICT (one) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key,
       private_key = excluded.private_key`,
    key.keyId,
    key.publicKey,
    key.privateKey,
  );
}

export type { KeyRow, Write };
export {
  shapeOf,
  addSelected,
  addSelectedAgent,
  countSelectedAgents,
  removeSelectedAgent,
  selectApplying,
  selectForAgent,
  selectSelectedAgents,
  setSelectedAgents,
  countSecrets,
  countSelected,
  deleteSecret,
  migrations,
  putKey,
  putSecret,
  removeSelected,
  selectBox,
  selectExported,
  selectSealedAs,
  putRestored,
  selectBoxFor,
  selectForStart,
  selectKey,
  selectSecret,
  selectSecrets,
  selectSelected,
  setSelected,
  writeBack,
  insertCarried,
};
