// A Project brought back from a backup (githost/githost#190), under the number it had and an id of
// this instance's: a site administrator's alone, through api, as its export is (projects-export.ts).
//
// - start: RepoService numbers it in the directory (projects-service.ts) and names this new object,
//   which keeps the manifest and nothing else. Until the commit it's no Project: every other route
//   answers 404.
// - rows: each page staged with its ids made this instance's. `people` come first, by login as a
//   repository's are, then `repositories`, by the name each was restored under.
// - commit: the object built at the export's migrations and the rows put in, in one transaction; then
//   the rest of the migrations run over them, as on any object's start, and the directory's row
//   written. Sent again, it does what's left.
// - repository: one restored repository told which of its issues are items here, and linked again. The
//   client asks for each, so no request's calls grow with how many there are.
// - drop, or the alarm a day on: a restore not committed is given up, its number in the directory too.
//
// What changes on the way: it comes back private, whoever could see it before, for its owner to open
// again. Its collaborators and base role come back. An item of a repository that isn't here keeps
// its place and values, its repository's id moved past any this instance gives (ELSEWHERE), so it
// names none here and shows as one the reader can't see.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { type Writer } from "@githost/directory/write";
import * as DirectoryProjects from "@githost/directory/projects";
import { reposByNames, MAX_LOOKUP } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import {
  applyAspectMigrations,
  hasTable,
  type Migration,
} from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import {
  EXPORT_FORMAT,
  KEEP_MS,
  PAGE_ROWS,
  PEOPLE,
  SEQUENCES,
} from "../export/export.ts";
import { GHOST_ID } from "../export/restore-remap.ts";
import * as RestoreSql from "../export/restore-sql.ts";
import * as ProjectItemsClient from "../project-items/project-items-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { portsFromEnv } from "../repo/ports.ts";
import * as ProjectsAudit from "./projects-audit.ts";
import { REPOSITORIES, wakeBy, withoutContentText } from "./projects-export.ts";
import type * as Projects from "./projects.ts";
import * as ProjectsSql from "./projects-sql.ts";

/**
 * Added to the id of a repository that isn't here: past every id the directory gives (its tables
 * check it), so it names none, now or later. Always added, so two ids never become one, even for a
 * backup of an instance that was itself restored.
 */
const ELSEWHERE = 2 ** 40;

/** Who a restored Project belongs to here. */
interface RestoredOwner {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Organization";
}

/** What starts a restore: the id and owner the directory has for it, and the export's manifest. */
interface RestoreStart {
  readonly id: number;
  readonly owner: RestoredOwner;
  readonly manifest: unknown;
}

/** A restore in progress, as its object keeps it. */
interface Restoring extends RestoreStart {
  readonly number: number;
  readonly migrations: readonly string[];
  /** The tables its rows may be for. */
  readonly tables: readonly string[];
}

const invalid = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};

const noSuchRestore = (): never =>
  invalid(404, "no such restore: it may have expired");

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** What RepoService needs of a manifest to number the Project: whose it was, and its number. */
function projectOf(manifest: unknown): {
  readonly owner: string;
  readonly number: number;
  readonly title: string;
  readonly createdAt: number;
} {
  const p = isObject(manifest) ? manifest.project : undefined;
  if (
    !isObject(manifest) ||
    !isObject(p) ||
    typeof p.owner !== "string" ||
    typeof p.number !== "number" ||
    !Number.isSafeInteger(p.number) ||
    p.number < 1 ||
    typeof p.title !== "string" ||
    typeof p.created_at !== "number"
  )
    return invalid(400, "the manifest isn't a Project's export");
  if (manifest.format !== EXPORT_FORMAT)
    return invalid(
      400,
      `the export's format isn't ${String(EXPORT_FORMAT)}, which this githost restores`,
    );
  return {
    owner: p.owner,
    number: p.number,
    title: p.title,
    createdAt: p.created_at,
  };
}

/** The tables and migrations of the manifest, or why this githost can't restore it. */
function shapeOf(
  manifest: unknown,
  list: readonly Migration[],
): { readonly migrations: string[]; readonly tables: string[] } {
  if (
    !isObject(manifest) ||
    !isStrings(manifest.migrations) ||
    !Array.isArray(manifest.tables)
  )
    return invalid(400, "the manifest isn't a Project's export");
  const tables = manifest.tables.flatMap((t: unknown) =>
    isObject(t) && typeof t.name === "string" && t.unknown !== true
      ? [t.name]
      : [],
  );
  const refused = RestoreSql.versionRefusal(
    {
      migrations: manifest.migrations,
      tables: tables
        .filter((t) => t !== REPOSITORIES)
        .map((name) => ({ name, ids: {} })),
    },
    list,
  );
  return refused === undefined
    ? { migrations: manifest.migrations, tables }
    : invalid(409, refused);
}

const directoryWriter = (env: Env): Writer => ({
  reads: reads(env.directory),
  expected: DIRECTORY_MIGRATIONS.length,
});

// ---- staging ----

const STAGING = ["_r_project", "_r_people", "_r_repos", "_r_rows"] as const;

function dropStaging(sql: SqlStorage): void {
  for (const t of STAGING) sql.exec(`DROP TABLE IF EXISTS ${t}`);
}

/** The restore in progress here, if any; with `id`, only that one. */
function selectRestore(
  sql: SqlStorage,
  id?: string,
): { readonly restoring: Restoring; readonly until: number } | undefined {
  if (!hasTable(sql, "_r_project")) return undefined;
  const [row] = sql
    .exec<{ restore_id: string; body: string; until: number }>(
      "SELECT restore_id, body, until FROM _r_project",
    )
    .toArray();
  if (row === undefined || (id !== undefined && row.restore_id !== id))
    return undefined;
  // Written by start() from a checked RestoreStart.
  return { restoring: JSON.parse(row.body) as Restoring, until: row.until };
}

const restoringOf = (sql: SqlStorage, id: string): Restoring =>
  (selectRestore(sql, id) ?? noSuchRestore()).restoring;

/** Begin a restore in this new object: nothing is the Project's until the commit. */
async function start(
  storage: DurableObjectStorage,
  s: RestoreStart,
  list: readonly Migration[],
): Promise<{ readonly id: string }> {
  const { sql } = storage;
  const { number } = projectOf(s.manifest);
  const restoring: Restoring = {
    id: s.id,
    owner: s.owner,
    number,
    manifest: null,
    ...shapeOf(s.manifest, list),
  };
  const id = crypto.randomUUID();
  const until = Date.now() + KEEP_MS;
  storage.transactionSync(() => {
    dropStaging(sql);
    sql.exec(
      "CREATE TABLE _r_project (restore_id TEXT PRIMARY KEY, body TEXT NOT NULL, until INTEGER NOT NULL)",
    );
    // `login` as the account has it here; `live` 0 for a retired agent, which holds no role.
    sql.exec(
      "CREATE TABLE _r_people (source INTEGER PRIMARY KEY, target INTEGER NOT NULL, login TEXT NOT NULL, live INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE _r_repos (source INTEGER PRIMARY KEY, target INTEGER NOT NULL, linked INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE _r_rows (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, cols TEXT NOT NULL, row TEXT NOT NULL)",
    );
    sql.exec(
      "INSERT INTO _r_project (restore_id, body, until) VALUES (?, ?, ?)",
      id,
      JSON.stringify(restoring),
      until,
    );
  });
  await wakeBy(storage, until);
  return { id };
}

// ---- ids ----

interface Maps {
  readonly person: (id: number) =>
    | {
        readonly target: number;
        readonly login: string;
        readonly live: boolean;
      }
    | undefined;
  readonly repo: (id: number) => number | undefined;
}

function mapsOf(sql: SqlStorage): Maps {
  const people = new Map(
    sql
      .exec<{ source: number; target: number; login: string; live: number }>(
        "SELECT source, target, login, live FROM _r_people",
      )
      .toArray()
      .map((r) => [
        r.source,
        { target: r.target, login: r.login, live: r.live === 1 },
      ]),
  );
  const repos = new Map(
    sql
      .exec<{ source: number; target: number }>(
        "SELECT source, target FROM _r_repos",
      )
      .toArray()
      .map((r) => [r.source, r.target]),
  );
  return { person: (id) => people.get(id), repo: (id) => repos.get(id) };
}

/** A person as JSON keeps one, as this instance knows them: the ghost when it doesn't. */
function personHere(maps: Maps, v: unknown): unknown {
  if (!isObject(v)) return v;
  const here = typeof v.id === "number" ? maps.person(v.id) : undefined;
  return here === undefined
    ? { ...v, id: GHOST_ID, login: "ghost" }
    : { ...v, id: here.target, login: here.login };
}

const repoHere = (maps: Maps, id: number): number =>
  maps.repo(id) ?? ELSEWHERE + id;

/** An item's facts: its repository, and everyone in them. */
function factsHere(maps: Maps, text: string): string {
  const facts: unknown = JSON.parse(text);
  if (!isObject(facts)) return text;
  const out: Record<string, unknown> = { ...facts };
  if (typeof facts.repoId === "number")
    out.repoId = repoHere(maps, facts.repoId);
  if ("author" in facts) out.author = personHere(maps, facts.author);
  if (Array.isArray(facts.assignees))
    out.assignees = facts.assignees.map((a: unknown) => personHere(maps, a));
  return JSON.stringify(out);
}

/** One row as this instance has it; undefined for one that doesn't come across. */
function rowHere(
  maps: Maps,
  to: Restoring,
  table: string,
  columns: readonly string[],
  given: readonly unknown[],
): readonly unknown[] | undefined {
  const row = table === "items" ? withoutContentText(columns, given) : given;
  const is = Object.fromEntries(columns.map((c, i) => [c, row[i]]));
  const set: Record<string, unknown> = {};
  if (typeof is["creator"] === "string")
    set["creator"] = JSON.stringify(
      personHere(maps, JSON.parse(is["creator"]) as unknown),
    );
  if (table === "project") {
    set["id"] = to.id;
    set["owner_id"] = to.owner.id;
    set["owner_login"] = to.owner.login;
    set["owner_type"] = to.owner.type;
    set["number"] = to.number;
    set["public"] = 0;
    const folder = /^(\d+):(.*)$/s.exec(
      typeof is["folder"] === "string" ? is["folder"] : "",
    );
    const repo =
      folder === null ? undefined : maps.repo(Number(folder[1] ?? ""));
    set["folder"] =
      repo === undefined ? null : String(repo) + ":" + (folder?.[2] ?? "");
  } else if (table === "items") {
    if (typeof is["repo_id"] === "number")
      set["repo_id"] = repoHere(maps, is["repo_id"]);
    if (typeof is["facts"] === "string")
      set["facts"] = factsHere(maps, is["facts"]);
  } else if (table === "collaborators") {
    const id = is["account_id"];
    const who = typeof id === "number" ? maps.person(id) : undefined;
    // Nobody here by that login: no role is given.
    if (who === undefined || who.target === GHOST_ID || !who.live)
      return undefined;
    set["account_id"] = who.target;
    set["login"] = who.login;
  } else if (table === "auto_adds") {
    // An auto-add takes a repository's new issues: one whose repository didn't come back has
    // nothing to take from. Who set it up is the ghost when nobody here is them.
    const repo =
      typeof is["repo_id"] === "number" ? maps.repo(is["repo_id"]) : undefined;
    if (repo === undefined) return undefined;
    set["repo_id"] = repo;
    const by =
      typeof is["by_id"] === "number" ? maps.person(is["by_id"]) : undefined;
    set["by_id"] = by?.target ?? GHOST_ID;
    set["by_login"] = by?.login ?? "ghost";
  }
  return columns.map((c, i) => (c in set ? set[c] : row[i]));
}

/**
 * Stage a page of `people` (the directory, 3), of `repositories` (the directory, 1) or of one of the
 * Project's tables. A `repositories` row is one the client restored, by the name it has here.
 * That it did is the client's word: nothing here can tell a repository this restore put back from
 * another of the same name, whose issues the Project's items would then show. So a caller sends only
 * the ones it restored (scripts/backup-projects.ts), and only a site administrator can call this.
 */
async function rows(
  env: Env,
  storage: DurableObjectStorage,
  id: string,
  table: string,
  columns: readonly string[],
  page: readonly (readonly unknown[])[],
): Promise<{ readonly staged: number }> {
  const { sql } = storage;
  const to = restoringOf(sql, id);
  if (!to.tables.includes(table))
    return invalid(404, "no such table in this restore's manifest");
  if (!hasTable(sql, "_r_rows"))
    return invalid(409, "this restore is committed already");
  const most = table === REPOSITORIES ? MAX_LOOKUP : PAGE_ROWS * 2;
  if (page.length > most)
    return invalid(400, `a page of ${table} is at most ${String(most)} rows`);
  const cell = (row: readonly unknown[], c: string): unknown =>
    row[columns.indexOf(c)];
  if (table === PEOPLE) {
    const asked = page.flatMap((r) => {
      const source = cell(r, "id");
      const login = cell(r, "login");
      return typeof source === "number" && typeof login === "string"
        ? [{ source, login: login.toLowerCase() }]
        : [];
    });
    if (asked.length === 0) return { staged: 0 };
    const { directory } = portsFromEnv(env);
    const logins = asked.map((a) => a.login);
    // Retired agents too: an item's history names whoever acted.
    const [all, live] = await Promise.all([
      directory.ids(logins, "retired-too"),
      directory.ids(logins),
    ]);
    const named = await directory.logins([...new Set(all.values())]);
    return storage.transactionSync(() => {
      let staged = 0;
      for (const { source, login } of asked) {
        const target = all.get(login);
        if (target === undefined) continue;
        sql.exec(
          "INSERT OR REPLACE INTO _r_people (source, target, login, live) VALUES (?, ?, ?, ?)",
          source,
          target,
          named.get(target) ?? login,
          live.has(login) ? 1 : 0,
        );
        staged++;
      }
      return { staged };
    });
  }
  if (table === REPOSITORIES) {
    const asked = page.flatMap((r) => {
      const source = cell(r, "id");
      const full = cell(r, "full_name");
      const [owner, name, more] =
        typeof full === "string" ? full.split("/") : [];
      return typeof source === "number" &&
        owner !== undefined &&
        name !== undefined &&
        more === undefined
        ? [{ source, owner, name, linked: cell(r, "linked") === 1 ? 1 : 0 }]
        : [];
    });
    const found = await reposByNames(reads(env.directory), asked);
    return storage.transactionSync(() => {
      let staged = 0;
      asked.forEach((a, i) => {
        const repo = found[i];
        // An old name's repository isn't the one restored under it.
        if (repo === undefined || repo.redirected) return;
        sql.exec(
          "INSERT OR REPLACE INTO _r_repos (source, target, linked) VALUES (?, ?, ?)",
          a.source,
          repo.id,
          a.linked,
        );
        staged++;
      });
      return { staged };
    });
  }
  return storage.transactionSync(() => {
    const maps = mapsOf(sql);
    const kept = page.flatMap((r) => {
      const row =
        table === SEQUENCES ? r : rowHere(maps, to, table, columns, r);
      return row === undefined ? [] : [row];
    });
    RestoreSql.insertRows(sql, table, columns, kept);
    return { staged: kept.length };
  });
}

/** What a restored repository is told: the issues and pulls that are items here, and their Status. */
interface RestoredItems {
  readonly items: readonly {
    readonly number: number;
    readonly itemId: number;
    readonly status: Projects.ItemStatus;
  }[];
  /** The folder this Project is the board of there; null for none. */
  readonly folder: string | null;
}

/**
 * Make the staged rows the Project: one transaction, recorded in its audit log as the
 * administrator's; then the directory's row (2). Answers the repositories still to be told
 * (repository()), by id here. Safe to repeat: the rows go in once.
 */
async function commit(
  env: Env,
  storage: DurableObjectStorage,
  id: string,
  params: {
    readonly actor: Audit.Actor;
    /** Every migration the object takes, the audit log's first. */
    readonly list: readonly Migration[];
    readonly auditList: readonly Migration[];
    readonly build: () => void;
  },
): Promise<{ readonly rows: number; readonly repositories: number[] }> {
  const { sql } = storage;
  const now = Date.now();
  const n = storage.transactionSync(() => {
    const to = restoringOf(sql, id);
    // Committed already: asked again, it's only the directory's row that may be behind.
    if (!hasTable(sql, "_r_rows")) return 0;
    const tables = RestoreSql.restoredTables({
      tables: to.tables
        .filter((t) => t !== REPOSITORIES)
        .map((name) => ({ name, ids: {} })),
    });
    // The export's githost's tables, the audit log's among them whatever it had: it records this.
    const had = new Set(to.migrations);
    applyAspectMigrations(storage, [
      ...params.auditList,
      ...params.list.filter(
        (m) =>
          !params.auditList.includes(m) &&
          had.has(m.aspect + "/" + String(m.version)),
      ),
    ]);
    return ProjectsAudit.act(
      storage,
      {
        actor: params.actor,
        ownerId: to.owner.id,
        now,
        from: { act: null, why: "restored" },
      },
      () => {
        const put = RestoreSql.putRows(sql, tables);
        if (ProjectsSql.selectProject(sql) === undefined)
          return invalid(409, "the export has no Project row");
        // An export with migration 0011 brought its counts, and its items went in through the
        // triggers that count them too: set them from the items. One without it gets them when
        // `build` runs 0011, which fills them the same way.
        if (had.has("projects/11")) ProjectsSql.recountItems(sql);
        sql.exec("DROP TABLE _r_rows");
        sql.exec("DROP TABLE _r_people");
        return put;
      },
    );
  });
  // This githost's own from here, as any object comes on its next start.
  params.build();
  await tellDirectory(env, sql);
  return {
    rows: n,
    repositories: sql
      .exec<{ target: number }>("SELECT target FROM _r_repos ORDER BY target")
      .toArray()
      .map((r) => r.target),
  };
}

/** The directory's row as the Project now is: what lists show of it, and its counts (2). */
async function tellDirectory(env: Env, sql: SqlStorage): Promise<void> {
  const p = ProjectsSql.selectProject(sql) ?? noSuchRestore();
  const w = directoryWriter(env);
  await DirectoryProjects.setProject(
    w,
    p.id,
    {
      title: p.title,
      public: p.public,
      closed: p.closedAt !== null,
      folder: p.folder ?? undefined,
      shortDescription: p.shortDescription ?? undefined,
      readme: p.readme ?? undefined,
      template: p.template,
    },
    p.updatedAt,
  );
  await DirectoryProjects.setCounts(w, p.id, {
    items: ProjectsSql.countOpenItems(sql),
    fields: ProjectsSql.countFields(sql),
  });
}

/** Every item of `repoId`'s, with its Status option. */
function itemsOf(sql: SqlStorage, repoId: number): RestoredItems["items"] {
  return sql
    .exec<{
      number: number;
      item_id: number;
      option_id: string | null;
      name: string | null;
    }>(
      `SELECT i.number, i.item_id, o.option_id, o.name FROM items i
       LEFT JOIN fields f ON f.name_lc = 'status' AND f.data_type = 'SINGLE_SELECT'
       LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = f.field_id AND v.kind = 'option'
       LEFT JOIN field_options o ON o.field_id = f.field_id AND o.option_id = v.text
       WHERE i.repo_id = ? ORDER BY i.number`,
      repoId,
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      itemId: r.item_id,
      status:
        r.option_id === null
          ? null
          : { optionId: r.option_id, name: r.name ?? "" },
    }));
}

/**
 * One restored repository: told its issues that are items here, so it tells this Project when they
 * change, and linked to the Project again if it was. The Repo (1), the directory (1). Safe to repeat.
 */
async function repository(
  env: Env,
  storage: DurableObjectStorage,
  id: string,
  repoId: number,
): Promise<void> {
  const { sql } = storage;
  restoringOf(sql, id);
  const project =
    (hasTable(sql, "project") ? ProjectsSql.selectProject(sql) : undefined) ??
    invalid(409, "commit the restore first");
  const [row] = sql
    .exec<{ linked: number }>(
      "SELECT linked FROM _r_repos WHERE target = ?",
      repoId,
    )
    .toArray();
  if (row === undefined)
    return invalid(404, "no such repository in this restore");
  const at = String(repoId) + ":";
  await ProjectItemsClient.restored(
    {
      RepoDomain: env.RepoDomain,
      token: await mintRepoSeal(env.SERVICE_KEYS, {
        sub: {
          kind: "service",
          purpose: "project-restored",
          anonymous: true,
        },
        rid: crypto.randomUUID(),
      }),
    },
    repoId,
    project.id,
    {
      items: itemsOf(sql, repoId),
      folder:
        project.folder !== null && project.folder.startsWith(at)
          ? project.folder.slice(at.length)
          : null,
      // Mapped to this repository by the restore's rows (rowHere); one left out isn't here.
      autoAdd: ProjectsSql.selectAutoAdds(sql).some(
        (a) => a.repoId === repoId && a.enabled,
      ),
    },
  );
  if (row.linked === 1)
    await DirectoryProjects.setLink(
      directoryWriter(env),
      project.id,
      repoId,
      true,
    );
}

/**
 * End restore `id`: what it staged goes, and for one never committed, its number in the directory (1)
 * and the whole object.
 */
async function drop(
  env: Env,
  storage: DurableObjectStorage,
  id: string,
  built: boolean,
): Promise<void> {
  const found = selectRestore(storage.sql, id);
  if (found === undefined) return;
  if (built) {
    storage.transactionSync(() => {
      dropStaging(storage.sql);
    });
    return;
  }
  await DirectoryProjects.releaseProject(
    directoryWriter(env),
    found.restoring.id,
  );
  await storage.deleteAlarm();
  await storage.deleteAll();
}

/** The alarm's: a restore a day old ends as drop() ends it; a younger one is looked at again then. */
async function expire(
  env: Env,
  storage: DurableObjectStorage,
  built: boolean,
): Promise<void> {
  const { sql } = storage;
  const open = selectRestore(sql);
  if (open === undefined) return;
  if (open.until > Date.now()) return wakeBy(storage, open.until);
  const [row] = sql
    .exec<{ restore_id: string }>("SELECT restore_id FROM _r_project")
    .toArray();
  if (row !== undefined) await drop(env, storage, row.restore_id, built);
}

/** RepoService's POST body for this object (projects-service.ts). */
function parseStart(v: unknown): RestoreStart {
  const owner = isObject(v) ? v.owner : undefined;
  if (
    !isObject(v) ||
    !isObject(owner) ||
    typeof v.id !== "number" ||
    typeof owner.id !== "number" ||
    typeof owner.login !== "string" ||
    (owner.type !== "User" && owner.type !== "Organization")
  )
    return invalid(400, "a restore starts with {id, owner, manifest}");
  return {
    id: v.id,
    owner: { id: owner.id, login: owner.login, type: owner.type },
    manifest: v.manifest,
  };
}

/** A page of rows: {columns, rows}. */
function parseRows(v: unknown): {
  readonly columns: string[];
  readonly rows: (readonly unknown[])[];
} {
  const isRows = (x: unknown): x is (readonly unknown[])[] =>
    Array.isArray(x) && x.every((r) => Array.isArray(r));
  if (!isObject(v) || !isStrings(v.columns) || !isRows(v.rows))
    return invalid(400, "a page is {columns, rows}");
  return { columns: v.columns, rows: v.rows };
}

export type { RestoreStart, RestoredItems, RestoredOwner };
export {
  ELSEWHERE,
  commit,
  drop,
  expire,
  parseRows,
  parseStart,
  projectOf,
  repository,
  rows,
  selectRestore,
  start,
};
