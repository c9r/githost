// GitHub's Projects in the directory, read (anyone's; projects.ts writes them) (migrations/directory/0010-projects.sql): which Project an owner's
// number names, an owner's and a repository's Projects by title, and the numbers given. The Project's
// own object (repo's ProjectDomain, `p<id>`) is the one writer, and decides access: these rows say
// only where a Project is and what it's called, so a list shows what the Project lets the caller see
// once the caller opens it.
import { batch, primary, query, type Query, type Reads } from "./d1.ts";

/** A Project as the directory names it. */
export interface DirectoryProject {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly public: boolean;
  readonly closed: boolean;
  /** An organization's template (0013-project-templates.sql). */
  readonly template: boolean;
  /** The folder it's the board of, `<repoId>:<path>`; undefined for none. */
  readonly folder: string | undefined;
  readonly shortDescription: string | undefined;
  readonly readme: string | undefined;
  /** Its items not archived, and its fields (0011-project-facts.sql). */
  readonly items: number;
  readonly fields: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface ProjectRow {
  id: number;
  owner_id: number;
  login: string;
  type: "User" | "Organization";
  number: number;
  title: string;
  public: number;
  closed: number;
  template: number;
  folder: string | null;
  short_description: string | null;
  readme: string | null;
  items: number;
  fields: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  "p.id, p.owner_id, a.login, a.type, p.number, p.title, p.public, p.closed, p.template, p.folder, p.short_description, p.readme, p.items, p.fields, p.created_at, p.updated_at";

const project = (r: ProjectRow): DirectoryProject => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.login,
  ownerType: r.type,
  number: r.number,
  title: r.title,
  public: r.public === 1,
  closed: r.closed === 1,
  template: r.template === 1,
  folder: r.folder ?? undefined,
  shortDescription: r.short_description ?? undefined,
  readme: r.readme ?? undefined,
  items: r.items,
  fields: r.fields,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The most of an owner's or a repository's Projects one page lists (GitHub's `first` ≤ 100). */
export const MAX_PROJECTS_PAGE = 100;

/** The Project an owner's login and number name. */
export function projectByNumberQuery(
  ownerLogin: string,
  number: number,
): Query<ProjectRow[]> {
  return {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM accounts a JOIN projects p ON p.owner_id = a.id WHERE a.login_lc = ? AND p.number = ?",
    params: [ownerLogin.toLowerCase(), number],
  };
}

/** The Project an owner's login and number name, or undefined. One subrequest. */
export async function projectByNumber(
  r: Reads,
  ownerLogin: string,
  number: number,
): Promise<DirectoryProject | undefined> {
  const [row] = await query(r, projectByNumberQuery(ownerLogin, number));
  return row === undefined ? undefined : project(row);
}

/** The Project by its id, or undefined. One subrequest. */
export async function projectById(
  r: Reads,
  id: number,
): Promise<DirectoryProject | undefined> {
  const [row] = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE p.id = ?",
    params: [id],
  });
  return row === undefined ? undefined : project(row);
}

/** Projects by id, at most MAX_PROJECTS_PAGE; one not there is left out. One subrequest. */
export async function projectsByIds(
  r: Reads,
  ids: readonly number[],
): Promise<ReadonlyMap<number, DirectoryProject>> {
  if (ids.length === 0) return new Map();
  if (ids.length > MAX_PROJECTS_PAGE)
    throw new Error("projectsByIds takes at most " + String(MAX_PROJECTS_PAGE));
  const rows = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE p.id IN (" +
      ids.map(() => "?").join(", ") +
      ")",
    params: [...ids],
  });
  return new Map(rows.map((row) => [row.id, project(row)]));
}

/** The repositories a Project is linked to, by id (linkProjectV2ToRepository). One subrequest. */
export async function linkedRepos(
  r: Reads,
  projectId: number,
): Promise<number[]> {
  const rows = await query<{ repo_id: number }>(r, {
    sql: "SELECT repo_id FROM project_links WHERE project_id = ? ORDER BY repo_id",
    params: [projectId],
  });
  return rows.map((row) => row.repo_id);
}

/** A Project as the instance's backup lists it. */
export interface InstanceProject {
  readonly id: number;
  readonly owner: string;
  readonly number: number;
}

/** The most Projects one page of the instance's lists. */
export const INSTANCE_PROJECTS_PAGE = 500;

/** Every Project on the instance, by id, after `afterId`: a site administrator's backup alone. One subrequest. */
export async function instanceProjects(
  r: Reads,
  afterId: number,
  limit: number,
): Promise<{
  readonly items: readonly InstanceProject[];
  readonly next: number | undefined;
}> {
  const n = Math.max(1, Math.min(limit, INSTANCE_PROJECTS_PAGE));
  const paged: Query<{ id: number; owner: string; number: number }[]> = {
    sql:
      "SELECT p.id AS id, a.login AS owner, p.number AS number FROM projects p " +
      "JOIN accounts a ON a.id = p.owner_id WHERE p.id > ? ORDER BY p.id LIMIT ?",
    params: [afterId, n + 1],
  };
  const [rows] = await primary(r, [paged] as const);
  const items = rows.slice(0, n);
  return {
    items,
    next: rows.length > n ? items.at(-1)?.id : undefined,
  };
}

const like = (q: string): string =>
  "%" + q.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";

/** Who is asking, for which Projects a list may show them: the public ones, and some private. */
export interface ProjectsSeen {
  /** The viewer's account; undefined for a stranger. Their own private Projects show. */
  readonly viewerId: number | undefined;
  /** An owner whose private Projects show too (the viewer isn't outside it); undefined for none. */
  readonly insideOf: number | undefined;
}

/**
 * Which way a list of Projects goes: GitHub's `sort:` qualifiers (`title-asc`, `updated-desc`, …),
 * and GraphQL's `ProjectV2Order` (NUMBER, TITLE, CREATED_AT, UPDATED_AT).
 */
export interface ListSort {
  readonly by: "updated" | "created" | "title" | "number";
  readonly dir: "asc" | "desc";
}

/** GitHub's default for a list of Projects: recently updated first. */
export const RECENTLY_UPDATED: ListSort = { by: "updated", dir: "desc" };

/** GitHub's API's default for `projectsV2` (ProjectV2Order): newest number first. */
export const NEWEST_NUMBER: ListSort = { by: "number", dir: "desc" };

/** Whose Projects a list holds: an owner's, or those linked to a repository. */
export type ListScope =
  | { readonly owner: number; readonly repo?: undefined }
  | { readonly repo: number; readonly owner?: undefined };

/** A list of Projects: open, closed or both, titles holding `query`, in `sort`'s order. */
export interface ListQuery {
  /** Words the title must hold, without regard to case; "" for any. */
  readonly query: string;
  /**
   * The closed ones (`is:closed`) or the open ones (`is:open`), as the web's lists show one or the
   * other; undefined for both in one order, as the API's lists have them.
   */
  readonly closed: boolean | undefined;
  /** Only public (`is:public`) or only private (`is:private`) ones; undefined for both. */
  readonly visibility?: "public" | "private" | undefined;
  /** Only templates (`is:template`). */
  readonly template?: boolean | undefined;
  /** RECENTLY_UPDATED when undefined. */
  readonly sort?: ListSort | undefined;
  /** How many, ≤ MAX_PROJECTS_PAGE. */
  readonly first: number;
  /**
   * The id of the last row of the page before, or undefined for the first. The page goes on from
   * that row's place in the order (its sort key, then its id), read in the same query.
   */
  readonly after: number | undefined;
}

export interface ListPage {
  readonly projects: readonly DirectoryProject[];
  /** How many the query matches, open and closed, of those the caller may see. */
  readonly open: number;
  readonly closed: number;
  /** The `after` of the page after this one; undefined on the last. */
  readonly next: number | undefined;
}

const SORT_COLUMN = {
  updated: "p.updated_at",
  created: "p.created_at",
  title: "p.title_lc",
  number: "p.number",
} as const;

/**
 * A list of Projects as GitHub's lists have them (an organization's or a person's Projects, a
 * repository's Projects tab, and the API's `projectsV2`): open, closed or both with both counts, a
 * search by title, sorted by update, creation, title or number, only those the caller may see
 * (public ones, the caller's own, and `seen.insideOf`'s). The page and the counts in one batch: one
 * subrequest, however many there are.
 *
 * Rows read: an owner's counts are one kept row (project_counts) unless the list searches titles;
 * a search's counts, and a repository's, read every row they count (the owner's, or the links). An
 * owner's page walks the index for its order (projects_owner_number, _updated, _created, _title:
 * owner_id, the column, then the rowid) from the cursor, so it reads about the page in any order. A repository's page sorts its linked Projects in a
 * temporary b-tree: a repository links few, so no index holds those orders.
 */
export async function listedProjects(
  r: Reads,
  scope: ListScope,
  seen: ProjectsSeen,
  q: ListQuery,
): Promise<ListPage> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const sort = q.sort ?? RECENTLY_UPDATED;
  // A repository's page sorts its linked Projects (few) in a temporary b-tree; the DO SQL plan
  // check doesn't see D1, so this is said here rather than checked there.
  const from =
    scope.repo !== undefined
      ? "project_links l JOIN projects p ON p.id = l.project_id"
      : "projects p";
  const visible =
    q.visibility === "public"
      ? " AND p.public = 1"
      : q.visibility === "private"
        ? " AND p.public = 0"
        : "";
  const templates = q.template === true ? " AND p.template = 1" : "";
  const where =
    (scope.repo !== undefined ? "l.repo_id = ?" : "p.owner_id = ?") +
    " AND p.title_lc LIKE ? ESCAPE '\\' AND (p.public = 1 OR p.owner_id = ? OR p.owner_id = ?)" +
    visible +
    templates;
  const params = [
    scope.repo ?? scope.owner,
    like(q.query),
    seen.viewerId ?? null,
    seen.insideOf ?? null,
  ];
  const counted: Query<{ n: number; closed: number }[]> =
    scope.owner !== undefined && q.query === ""
      ? keptCounts(scope.owner, seen, q.visibility)
      : // One aggregate row, not GROUP BY closed: a group needs a temporary b-tree, billed as its
        // rows again. A repository links few; a title search counts what it matches.
        {
          sql:
            "SELECT count(*) AS n, coalesce(sum(p.closed), 0) AS closed FROM " +
            from +
            " WHERE " +
            where,
          params,
        };
  const col = SORT_COLUMN[sort.by];
  const past = sort.dir === "desc" ? "<" : ">";
  const dir = sort.dir === "desc" ? "DESC" : "ASC";
  const after = q.after;
  const paged: Query<ProjectRow[]> = {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM " +
      from +
      " JOIN accounts a ON a.id = p.owner_id WHERE " +
      where +
      (q.closed === undefined ? "" : " AND p.closed = ?") +
      // A row value, so an owner's page seeks its order's index (owner_id, the column, then the
      // rowid) to the cursor rather than reading every row before it.
      (after === undefined
        ? ""
        : ` AND (${col}, p.id) ${past} (SELECT ${col}, p.id FROM projects p WHERE p.id = ?)`) +
      ` ORDER BY ${col} ${dir}, p.id ${dir} LIMIT ?`,
    params: [
      ...params,
      ...(q.closed === undefined ? [] : [q.closed ? 1 : 0]),
      ...(after === undefined ? [] : [after]),
      first + 1,
    ],
  };
  const [counts, rows] = await batch(r, [counted, paged]);
  const n = counts[0]?.n ?? 0;
  const closed = counts[0]?.closed ?? 0;
  const last = rows.slice(0, first).at(-1);
  return {
    projects: rows.slice(0, first).map(project),
    open: n - closed,
    closed,
    next: rows.length > first && last !== undefined ? last.id : undefined,
  };
}

/** The most templates New project offers. */
export const MAX_TEMPLATES = 50;

/**
 * The templates an owner's New project starts from: its open ones the caller may see, by title. One
 * subrequest.
 */
export async function ownerTemplates(
  r: Reads,
  ownerId: number,
  seen: ProjectsSeen,
): Promise<readonly DirectoryProject[]> {
  const rows = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id" +
      " WHERE p.owner_id = ? AND p.template = 1 AND p.closed = 0" +
      " AND (p.public = 1 OR p.owner_id = ? OR p.owner_id = ?)" +
      " ORDER BY p.title_lc, p.id LIMIT ?",
    params: [
      ownerId,
      seen.viewerId ?? null,
      seen.insideOf ?? null,
      MAX_TEMPLATES,
    ],
  });
  return rows.map(project);
}

/**
 * An owner's counts, kept on its project_counts row (directory 0018): all of them for a caller who
 * sees its private Projects (the owner, or one inside it), the public ones for anyone else. One row.
 */
function keptCounts(
  owner: number,
  seen: ProjectsSeen,
  visibility: ListQuery["visibility"],
): Query<{ n: number; closed: number }[]> {
  const whole = seen.viewerId === owner || seen.insideOf === owner;
  const [n, closed] =
    visibility === "public"
      ? ["public", "public_closed"]
      : !whole
        ? visibility === "private"
          ? ["0", "0"]
          : ["public", "public_closed"]
        : visibility === "private"
          ? ["n - public", "closed - public_closed"]
          : ["n", "closed"];
  return {
    sql: `SELECT ${n} AS n, ${closed} AS closed FROM project_counts WHERE owner_id = ?`,
    params: [owner],
  };
}

/**
 * A list's cursor on the API's wire (GraphQL's `after`, REST's `after`, mcp's `before`): the id of the
 * page's last row, which listedProjects goes on from, base64url and opaque as GitHub's cursors are.
 */
export const listCursor = (id: number): string =>
  btoa("I" + String(id))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/**
 * The `after` a list's cursor names; "older" for a cursor from before the lists took an order (a
 * Project's number, bare or GraphQL's `P` and a number), which named a place in number order alone and
 * so is refused rather than read as some other page; "invalid" for anything else.
 */
export function listAfter(cursor: string): number | "older" | "invalid" {
  if (/^\d{1,15}$/.test(cursor)) return "older";
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "invalid";
  }
  if (/^P\d{1,12}$/.test(text)) return "older";
  const id = Number(/^I(\d{1,15})$/.exec(text)?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : "invalid";
}

/** A Project a repository's Link a project menu holds: linked there now, or one it could link. */
export interface LinkChoice extends DirectoryProject {
  readonly linked: boolean;
}

/**
 * What a repository's Link a project menu offers: the Projects linked there first (closed ones too,
 * so they can be unlinked), then its owner's other open ones, each recently updated first; only those
 * the caller may see, titles holding `query`. One subrequest, at most `first` of them, with whether
 * there are more.
 */
export async function linkChoices(
  r: Reads,
  repo: { readonly id: number; readonly ownerId: number },
  seen: ProjectsSeen,
  q: { readonly query: string; readonly first: number },
): Promise<{
  readonly projects: readonly LinkChoice[];
  readonly more: boolean;
}> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const rows = await query<ProjectRow & { linked: number }>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      ", l.project_id IS NOT NULL AS linked FROM projects p JOIN accounts a ON a.id = p.owner_id" +
      " LEFT JOIN project_links l ON l.project_id = p.id AND l.repo_id = ?" +
      " WHERE (l.project_id IS NOT NULL OR (p.owner_id = ? AND p.closed = 0))" +
      " AND (p.public = 1 OR p.owner_id = ? OR p.owner_id = ?) AND p.title_lc LIKE ? ESCAPE '\\'" +
      " ORDER BY linked DESC, p.updated_at DESC, p.id DESC LIMIT ?",
    params: [
      repo.id,
      repo.ownerId,
      seen.viewerId ?? null,
      seen.insideOf ?? null,
      like(q.query),
      first + 1,
    ],
  });
  return {
    projects: rows
      .slice(0, first)
      .map((row) => ({ ...project(row), linked: row.linked === 1 })),
    more: rows.length > first,
  };
}
