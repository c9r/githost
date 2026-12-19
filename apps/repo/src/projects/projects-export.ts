// A Project's export, for the instance's backup (githost/githost#190): the repository's snapshot
// (export/export-sql.ts) over a Project's own tables, read a page at a time while people go on
// working in it. api's S(api, admin) alone, for a site administrator or the scheduled backup acting
// for one: a Project's own admins have no export.
//
// Beside its tables it holds two lists, so a restore elsewhere can tell who and what its ids name,
// and only the ids its own rows hold: `people` (account id → login) and `repositories` (id →
// owner/name, and whether the Project is linked to it). An issue's or pull request's text isn't in
// it: it's its repository's, in that repository's export. A draft's is, since it's nowhere else.
//
// The snapshot ends with the backup's DELETE, or by the object's alarm once unread for HOLD_MS.
import type { Manifest as ProjectManifest } from "./projects-backup.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { linkedRepos } from "@githost/directory/project-reads";
import { MAX_LOOKUP, reposByIds } from "@githost/directory/read";
import { requireService, type OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { appliedMigrations, hasTable } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import * as ExportSql from "../export/export-sql.ts";
import {
  API_ADMIN,
  EXPORT_FORMAT,
  HOLD_MS,
  PEOPLE,
  PEOPLE_PAGE,
  type IdKind,
  type Page,
  type Snapshot,
  type Table,
} from "../export/export.ts";
import { PROJECT_TABLES } from "../export/owner-tables.ts";
import { portsFromEnv } from "../repo/ports.ts";
import * as ProjectsSql from "./projects-sql.ts";

/** The export's own table of the repositories its rows name: each id, with its owner/name. */
const REPOSITORIES = "repositories";

const isProjectManifest = (m: Snapshot): m is ProjectManifest => "project" in m;

/** Each exported table's id columns. Ids inside JSON are PEOPLE_IN's and projects-restore.ts's. */
const EXPORTED: Readonly<Record<string, Readonly<Record<string, IdKind>>>> = {
  project: { owner_id: "account" },
  fields: {},
  field_options: {},
  field_iterations: {},
  items: { repo_id: "repo" },
  item_values: {},
  item_states: {},
  item_ids: {},
  views: {},
  collaborators: { account_id: "account" },
  workflows: {},
  charts: {},
  auto_adds: { repo_id: "repo", by_id: "account" },
  auto_archive: {},
  auto_archive_kept: {},
};

/** The accounts its JSON names: who made the Project, its items and views, and an item's people. */
const PEOPLE_IN: readonly string[] = [
  "SELECT creator ->> '$.id' AS id FROM project",
  "SELECT creator ->> '$.id' AS id FROM items",
  "SELECT creator ->> '$.id' AS id FROM views",
  "SELECT facts ->> '$.author.id' AS id FROM items",
  "SELECT a.value ->> '$.id' AS id FROM items, json_each(items.facts, '$.assignees') a",
];

const CLASSES: ExportSql.Classes = {
  exported: EXPORTED,
  notExported: { ...PROJECT_TABLES.missing, ...PROJECT_TABLES.leftOut },
  peopleIn: PEOPLE_IN,
};

const noSuchExport = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such export: it may have expired",
  });
};

/** A site administrator's, through api, acting for them: nobody else exports or restores a Project. */
function requireAdministrator(opened: OpenedClaims | undefined): void {
  const c = requireService(opened, API_ADMIN);
  if (c.acting.kind !== "for")
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message: "An administrator's export acts for the administrator",
    });
}

/** Set the object's alarm for `at`, unless it already goes off sooner. */
async function wakeBy(
  storage: DurableObjectStorage,
  at: number,
): Promise<void> {
  const set = await storage.getAlarm();
  if (set === null || set > at) await storage.setAlarm(at);
}

/**
 * The tables in the order a restore takes them: who and what the rows name, then the Project, which
 * its collaborators' entries in the audit log are on, then the rest.
 */
function inOrder(tables: readonly Table[]): Table[] {
  const first = [PEOPLE, REPOSITORIES, "project"];
  const at = (t: Table): number =>
    first.includes(t.name) ? first.indexOf(t.name) : first.length;
  return [...tables].sort((a, b) => at(a) - at(b));
}

/** The repositories the rows name, and those the Project is linked to, kept with the snapshot. */
function copyRepositories(sql: SqlStorage, linked: readonly number[]): number {
  const t = ExportSql.copied(REPOSITORIES);
  sql.exec(
    `CREATE TABLE ${t} (repo_id INTEGER PRIMARY KEY, linked INTEGER NOT NULL)`,
  );
  sql.exec(
    `INSERT INTO ${t} (repo_id, linked) SELECT value, 1 FROM json_each(?)`,
    JSON.stringify(linked),
  );
  sql.exec(
    `INSERT OR IGNORE INTO ${t} (repo_id, linked)
     SELECT repo_id, 0 FROM items WHERE repo_id IS NOT NULL
     UNION SELECT CAST(substr(folder, 1, instr(folder, ':') - 1) AS INTEGER), 0 FROM project WHERE folder IS NOT NULL`,
  );
  return sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${t}`).one().n;
}

/**
 * Snapshot the Project and describe it; replaces any snapshot open. The directory for the
 * repositories it's linked to and its owner's login (2).
 */
async function start(
  env: Env,
  storage: DurableObjectStorage,
): Promise<ProjectManifest> {
  const { sql } = storage;
  const project = ProjectsSql.selectProject(sql);
  if (project === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const linked = await linkedRepos(reads(env.directory), project.id);
  const owner =
    (await portsFromEnv(env).directory.logins([project.ownerId])).get(
      project.ownerId,
    ) ?? project.ownerLogin;
  const now = Date.now();
  const until = now + HOLD_MS;
  const made = storage.transactionSync(() => {
    const { tables, tops, unlisted } = ExportSql.snapshot(sql, true, CLASSES);
    const m: ProjectManifest = {
      format: EXPORT_FORMAT,
      id: crypto.randomUUID(),
      project: {
        id: project.id,
        owner,
        number: project.number,
        title: project.title,
        created_at: project.createdAt,
      },
      exported_at: new Date(now).toISOString(),
      migrations: [...appliedMigrations(sql)].sort(),
      tables: inOrder([
        ...tables,
        {
          name: REPOSITORIES,
          columns: ["id", "full_name", "linked"],
          rows: copyRepositories(sql, linked),
          ids: { id: "repo" },
        },
      ]),
      packs: [],
      prefixes: [],
      not_exported: CLASSES.notExported,
      unlisted,
    };
    ExportSql.insert(
      sql,
      m,
      { ...tops, [REPOSITORIES]: "copied" as const },
      until,
    );
    return m;
  });
  await wakeBy(storage, until);
  return made;
}

/** The open snapshot `id`, held for its reader HOLD_MS again. */
function openExport(
  sql: SqlStorage,
  id: string,
): { readonly manifest: ProjectManifest; readonly open: ExportSql.OpenExport } {
  const open = ExportSql.select(sql, id) ?? noSuchExport();
  const { manifest } = open;
  if (!isProjectManifest(manifest)) return noSuchExport();
  ExportSql.hold(sql, id, Date.now() + HOLD_MS);
  return { manifest, open };
}

const manifest = (sql: SqlStorage, id: string): ProjectManifest =>
  openExport(sql, id).manifest;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An items row without the text of its issue or pull request, which a Project keeps no copy of
 * (projects/0007) and one from before that may hold: an export and a restore both leave it out. A
 * draft's row stays whole.
 */
function withoutContentText(
  columns: readonly string[],
  row: readonly unknown[],
): readonly unknown[] {
  const at = columns.indexOf("facts");
  const text = row[at];
  if (
    row[columns.indexOf("content_type")] === "DraftIssue" ||
    typeof text !== "string"
  )
    return row;
  const facts: unknown = JSON.parse(text);
  if (!isObject(facts) || !("body" in facts)) return row;
  const { body: _, ...rest } = facts;
  return row.with(at, JSON.stringify(rest));
}

/** A page of `table` as it was at the snapshot's moment, after row `after`. The directory for a list's names (1). */
async function page(
  env: Env,
  sql: SqlStorage,
  id: string,
  table: string,
  after: number,
): Promise<Page> {
  const { manifest: m, open } = openExport(sql, id);
  const t = m.tables.find((x) => x.name === table);
  if (t === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such table in this export",
    });
  if (table === PEOPLE) {
    const ids = ExportSql.selectPeople(sql, after, PEOPLE_PAGE);
    const logins =
      ids.length === 0
        ? new Map<number, string>()
        : await portsFromEnv(env).directory.logins(ids);
    return {
      columns: t.columns,
      rows: ids.map((n) => [n, logins.get(n) ?? null]),
      next: ids.length === PEOPLE_PAGE ? (ids.at(-1) ?? null) : null,
    };
  }
  if (table === REPOSITORIES) {
    const rows = sql
      .exec<{ repo_id: number; linked: number }>(
        `SELECT repo_id, linked FROM ${ExportSql.copied(REPOSITORIES)} WHERE repo_id > ? ORDER BY repo_id LIMIT ?`,
        after,
        MAX_LOOKUP,
      )
      .toArray();
    const named = await reposByIds(
      reads(env.directory),
      rows.map((r) => r.repo_id),
    );
    return {
      columns: t.columns,
      // One deleted since has no name: a restore has nothing to match it to.
      rows: rows.map((r) => {
        const repo = named.get(r.repo_id);
        return [
          r.repo_id,
          repo === undefined ? null : repo.owner + "/" + repo.name,
          r.linked,
        ];
      }),
      next: rows.length === MAX_LOOKUP ? (rows.at(-1)?.repo_id ?? null) : null,
    };
  }
  const top = open.tops[table];
  if (top === undefined) return noSuchExport();
  const got = ExportSql.selectPage(sql, t, top, after);
  return table === "items"
    ? {
        ...got,
        rows: got.rows.map((r) => withoutContentText(got.columns, r)),
      }
    : got;
}

/** End the snapshot `id`, if it's the one open. */
function drop(storage: DurableObjectStorage, id: string): void {
  storage.transactionSync(() => {
    if (ExportSql.select(storage.sql, id) !== undefined)
      ExportSql.drop(storage.sql);
  });
}

/** The alarm's: a snapshot nobody has read for HOLD_MS ends; one still read is looked at again when its hold does. */
async function expire(storage: DurableObjectStorage): Promise<void> {
  const { sql } = storage;
  if (!hasTable(sql, "exports")) return;
  const until = storage.transactionSync(() => {
    const [open] = sql
      .exec<{ until: number }>("SELECT until FROM exports")
      .toArray();
    if (open === undefined || open.until > Date.now()) return open?.until;
    ExportSql.drop(sql);
    return undefined;
  });
  if (until !== undefined) await wakeBy(storage, until);
}

export {
  CLASSES,
  REPOSITORIES,
  drop,
  expire,
  manifest,
  page,
  requireAdministrator,
  start,
  wakeBy,
  withoutContentText,
};
