// The project-items aspect's table (migrations/project-items): the Projects each issue or pull
// request here is an item of. Every statement reads or writes one issue's rows by key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import {
  PROJECTS_OF_MAX,
  PROJECTS_OF_ROWS,
  type ItemStatus,
  type Listed,
  type ListedPage,
  type Membership,
  type ProjectHolding,
} from "./project-items.ts";
import type * as Projects from "../projects/projects.ts";
import migration0001 from "../../migrations/project-items/0001-project-items.sql";
import migration0002 from "../../migrations/project-items/0002-status.sql";
import migration0003 from "../../migrations/project-items/0003-folders.sql";
import migration0004 from "../../migrations/project-items/0004-auto-add.sql";
import migration0005 from "../../migrations/project-items/0005-linked-pulls.sql";

const projectItemsMigrations: readonly Migration[] = [
  {
    aspect: "project-items",
    version: 1,
    name: "project-items",
    sql: migration0001,
  },
  { aspect: "project-items", version: 2, name: "status", sql: migration0002 },
  { aspect: "project-items", version: 3, name: "folders", sql: migration0003 },
  { aspect: "project-items", version: 4, name: "auto-add", sql: migration0004 },
  {
    aspect: "project-items",
    version: 5,
    name: "linked-pulls",
    sql: migration0005,
  },
];

/** The issue is item `itemId` of Project `projectId`: recorded, or its item id told again. */
function join(
  sql: SqlStorage,
  number: number,
  m: Membership,
  now: number,
): void {
  sql.exec(
    "INSERT INTO project_items (number, project_id, item_id, joined_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (number, project_id) DO UPDATE SET item_id = excluded.item_id",
    number,
    m.projectId,
    m.itemId,
    now,
  );
}

/**
 * What the Project answered or told: its item for the issue, and the item's Status. Only on a
 * membership still here (none is made).
 */
function rejoin(
  sql: SqlStorage,
  number: number,
  m: Membership & { readonly status: ItemStatus },
): void {
  sql.exec(
    "UPDATE project_items SET item_id = ?, status_option = ?, status_name = ? WHERE number = ? AND project_id = ?",
    m.itemId,
    m.status?.optionId ?? null,
    m.status?.name ?? null,
    number,
    m.projectId,
  );
}

/**
 * A restored Project's items here: each membership with its Status, and the folder it's the board of.
 * A number the repository has no issue or pull request for is passed over. The caller's transaction.
 */
function restore(
  sql: SqlStorage,
  projectId: number,
  items: readonly (Pick<Membership, "itemId"> & {
    readonly number: number;
    readonly status: ItemStatus;
  })[],
  folder: string | null,
  now: number,
): void {
  for (const i of items)
    sql.exec(
      "INSERT INTO project_items (number, project_id, item_id, status_option, status_name, joined_at) " +
        "SELECT number, ?, ?, ?, ?, ? FROM issues WHERE number = ? " +
        "ON CONFLICT (number, project_id) DO UPDATE SET item_id = excluded.item_id, status_option = excluded.status_option, status_name = excluded.status_name",
      projectId,
      i.itemId,
      i.status?.optionId ?? null,
      i.status?.name ?? null,
      now,
      i.number,
    );
  if (folder !== null) setFolder(sql, projectId, folder);
}

/** The issue is no longer an item of `projectId`. */
function leave(sql: SqlStorage, number: number, projectId: number): void {
  sql.exec(
    "DELETE FROM project_items WHERE number = ? AND project_id = ?",
    number,
    projectId,
  );
}

/**
 * The issue changed: each of its Projects not already waiting is marked waiting, and returned, so the
 * caller queues one message for each. One waiting already reads the change when it runs.
 */
function markChanged(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "UPDATE project_items SET pending = 1 WHERE number = ? AND pending = 0 RETURNING project_id",
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** A message for it runs: no longer waiting. False when the row is gone (the item left). */
function take(sql: SqlStorage, number: number, projectId: number): boolean {
  return (
    sql
      .exec(
        "UPDATE project_items SET pending = 0 WHERE number = ? AND project_id = ? RETURNING number",
        number,
        projectId,
      )
      .toArray().length > 0
  );
}

/** A page of the Projects the issue is an item of, by Project id: `first` after `after`. */
function memberships(
  sql: SqlStorage,
  number: number,
  q: { readonly first: number; readonly after: number },
): ListedPage {
  const rows = sql
    .exec<{
      project_id: number;
      item_id: number;
      status_option: string | null;
      status_name: string | null;
    }>(
      "SELECT project_id, item_id, status_option, status_name FROM project_items WHERE number = ? AND project_id > ? ORDER BY project_id LIMIT ?",
      number,
      q.after,
      q.first + 1,
    )
    .toArray();
  const total =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM project_items WHERE number = ?",
        number,
      )
      .toArray()[0]?.n ?? 0;
  const page = rows.slice(0, q.first).map((r): Listed => ({
    projectId: r.project_id,
    itemId: r.item_id,
    status:
      r.status_option === null
        ? null
        : { optionId: r.status_option, name: r.status_name ?? "" },
  }));
  return {
    rows: page,
    total,
    after: rows.length > q.first ? (page.at(-1)?.projectId ?? null) : null,
  };
}

/** Which Projects `numbers` (at most PROJECTS_OF_MAX) are items of: those holding the most first. */
function projectsOf(
  sql: SqlStorage,
  numbers: readonly number[],
): ProjectHolding[] {
  const rows = sql
    .exec<{ project_id: number; number: number }>(
      // In the primary key's order, so the LIMIT stops the read: at most PROJECTS_OF_ROWS memberships.
      "SELECT project_id, number FROM project_items WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number, project_id LIMIT ?",
      JSON.stringify(numbers.slice(0, PROJECTS_OF_MAX)),
      PROJECTS_OF_ROWS,
    )
    .toArray();
  const held = new Map<number, number[]>();
  for (const r of rows)
    held.set(r.project_id, [...(held.get(r.project_id) ?? []), r.number]);
  return [...held]
    .map(([projectId, ns]) => ({ projectId, numbers: ns }))
    .sort((a, b) =>
      a.numbers.length !== b.numbers.length
        ? b.numbers.length - a.numbers.length
        : a.projectId - b.projectId,
    );
}

/**
 * The pull requests here that named issue `number` (its cross-references, as its page lists them),
 * the latest to name it first: a seek on issue_events_xref.
 */
function linkedPulls(
  sql: SqlStorage,
  repoId: number,
  number: number,
  limit: number,
): Projects.LinkedPull[] {
  return sql
    .exec<{
      number: number;
      title: string;
      state: string;
      mergedAt: number | null;
      draft: number;
    }>(
      "SELECT p.number, p.title, p.state, p.merged_at AS mergedAt, d.draft AS draft " +
        "FROM issue_events e JOIN issues p ON p.number = json_extract(e.data, '$.sourceNumber') " +
        "JOIN pulls d ON d.number = p.number " +
        "WHERE e.event = 'cross-referenced' AND e.number = ? AND json_extract(e.data, '$.sourceRepoId') = ? " +
        "AND p.is_pull = 1 ORDER BY e.event_id DESC LIMIT ?",
      number,
      repoId,
      limit,
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      state: r.state === "closed" ? "closed" : "open",
      merged: r.mergedAt !== null,
      draft: r.draft !== 0,
    }));
}

/** The most issues one change to a pull request tells the Projects of. */
const MAX_NAMED = 100;

/**
 * The issues here that pull `number` named and that are items of a Project, the latest named first:
 * a seek on issue_events_xref_source, whose expressions this query repeats exactly.
 */
function issuesNamedBy(
  sql: SqlStorage,
  repoId: number,
  number: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT e.number FROM issue_events e WHERE e.event = 'cross-referenced' " +
        "AND json_extract(e.data, '$.sourceRepoId') = ? AND json_extract(e.data, '$.sourceNumber') = ? " +
        "AND EXISTS (SELECT 1 FROM project_items m WHERE m.number = e.number) " +
        "ORDER BY e.event_id DESC LIMIT ?",
      repoId,
      number,
      MAX_NAMED,
    )
    .toArray()
    .map((r) => r.number);
}

/** Project `projectId` is the board of folder `path` here, or (null) of none here. */
function setFolder(
  sql: SqlStorage,
  projectId: number,
  path: string | null,
): void {
  if (path === null)
    sql.exec("DELETE FROM folder_projects WHERE project_id = ?", projectId);
  else
    sql.exec(
      "INSERT INTO folder_projects (project_id, path) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET path = excluded.path",
      projectId,
      path,
    );
}

/** The folder Project `projectId` is the board of here, if any. */
function folderOf(sql: SqlStorage, projectId: number): string | undefined {
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM folder_projects WHERE project_id = ?",
      projectId,
    )
    .toArray()[0]?.path;
}

/** The folders of every folder-Project the issue is an item of. */
function foldersOf(sql: SqlStorage, number: number): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT DISTINCT f.path FROM project_items m JOIN folder_projects f ON f.project_id = m.project_id WHERE m.number = ? ORDER BY f.path",
      number,
    )
    .toArray()
    .map((r) => r.path);
}

/** Project `projectId` adds from here by itself, or no longer does. */
function setAutoAdd(sql: SqlStorage, projectId: number, on: boolean): void {
  if (on)
    sql.exec(
      "INSERT INTO auto_add_projects (project_id) VALUES (?) ON CONFLICT DO NOTHING",
      projectId,
    );
  else {
    sql.exec("DELETE FROM auto_add_projects WHERE project_id = ?", projectId);
    sql.exec("DELETE FROM auto_add_waiting WHERE project_id = ?", projectId);
  }
}

/** How many other Projects add from here by themselves. */
function countAutoAddsBut(sql: SqlStorage, projectId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM auto_add_projects WHERE project_id <> ?",
      projectId,
    )
    .one().n;
}

/**
 * The issue opened or changed: each Project adding from here that hasn't it and isn't already
 * waiting is marked waiting, and returned, so the caller queues one offer for each.
 */
function markOffered(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "INSERT INTO auto_add_waiting (number, project_id) SELECT ?, a.project_id FROM auto_add_projects a " +
        "WHERE NOT EXISTS (SELECT 1 FROM project_items m WHERE m.number = ? AND m.project_id = a.project_id) " +
        "ON CONFLICT DO NOTHING RETURNING project_id",
      number,
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** An offer runs: no longer waiting. False when the Project stopped listening, or has it already. */
function takeOffer(
  sql: SqlStorage,
  number: number,
  projectId: number,
): boolean {
  const waited =
    sql
      .exec(
        "DELETE FROM auto_add_waiting WHERE number = ? AND project_id = ? RETURNING number",
        number,
        projectId,
      )
      .toArray().length > 0;
  return (
    waited &&
    sql
      .exec(
        "SELECT 1 FROM project_items WHERE number = ? AND project_id = ?",
        number,
        projectId,
      )
      .toArray().length === 0
  );
}

export type { ItemStatus, Listed, ListedPage, Membership };
export {
  projectsOf,
  issuesNamedBy,
  linkedPulls,
  projectItemsMigrations as migrations,
  folderOf,
  foldersOf,
  join,
  leave,
  markChanged,
  memberships,
  rejoin,
  restore,
  setFolder,
  setAutoAdd,
  countAutoAddsBut,
  markOffered,
  take,
  takeOffer,
};
