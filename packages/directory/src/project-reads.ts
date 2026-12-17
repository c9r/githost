// GitHub's Projects in the directory, read (anyone's; projects.ts writes them) (migrations/directory/0010-projects.sql): which Project an owner's
// number names, an owner's and a repository's Projects by title, and the numbers given. The Project's
// own object (repo's ProjectDomain, `p<id>`) is the one writer, and decides access: these rows say
// only where a Project is and what it's called, so a list shows what the Project lets the caller see
// once the caller opens it.
import { batch, query, type Query, type Reads } from "./d1.ts";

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
  folder: string | null;
  short_description: string | null;
  readme: string | null;
  items: number;
  fields: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  "p.id, p.owner_id, a.login, a.type, p.number, p.title, p.public, p.closed, p.folder, p.short_description, p.readme, p.items, p.fields, p.created_at, p.updated_at";

const project = (r: ProjectRow): DirectoryProject => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.login,
  ownerType: r.type,
  number: r.number,
  title: r.title,
  public: r.public === 1,
  closed: r.closed === 1,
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

/** Which Projects a page lists: closed ones too unless `open`, titles containing `query`. */
export interface ProjectsQuery {
  /** Words the title must hold, without regard to case; "" for any. */
  readonly query: string;
  /** How many, ≤ MAX_PROJECTS_PAGE. */
  readonly first: number;
  /** The last number of the page before (lists go by number, newest first), or undefined. */
  readonly before: number | undefined;
}

export interface ProjectsPage {
  readonly projects: readonly DirectoryProject[];
  /** How many match in all. */
  readonly total: number;
  readonly more: boolean;
}

const like = (q: string): string =>
  "%" + q.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";

/** An owner's Projects, newest number first. One subrequest. */
export async function ownerProjects(
  r: Reads,
  ownerId: number,
  q: ProjectsQuery,
): Promise<ProjectsPage> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const where = "p.owner_id = ? AND p.title_lc LIKE ? ESCAPE '\\'";
  const rows = await query<ProjectRow & { total: number }>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      ", (SELECT count(*) FROM projects p WHERE " +
      where +
      ") AS total FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE " +
      where +
      " AND (? IS NULL OR p.number < ?) ORDER BY p.number DESC LIMIT ?",
    params: [
      ownerId,
      like(q.query),
      ownerId,
      like(q.query),
      q.before ?? null,
      q.before ?? 0,
      first + 1,
    ],
  });
  return pageOf(rows, first);
}

/** A repository's linked Projects, by title. One subrequest. */
export async function repoProjects(
  r: Reads,
  repoId: number,
  q: ProjectsQuery,
): Promise<ProjectsPage> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const where =
    "p.id IN (SELECT project_id FROM project_links WHERE repo_id = ?) AND p.title_lc LIKE ? ESCAPE '\\'";
  const rows = await query<ProjectRow & { total: number }>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      ", (SELECT count(*) FROM projects p WHERE " +
      where +
      ") AS total FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE " +
      where +
      " AND (? IS NULL OR p.number < ?) ORDER BY p.number DESC LIMIT ?",
    params: [
      repoId,
      like(q.query),
      repoId,
      like(q.query),
      q.before ?? null,
      q.before ?? 0,
      first + 1,
    ],
  });
  return pageOf(rows, first);
}

/** Who is asking, for which Projects a list may show them: the public ones, and some private. */
export interface ProjectsSeen {
  /** The viewer's account; undefined for a stranger. Their own private Projects show. */
  readonly viewerId: number | undefined;
  /** An owner whose private Projects show too (the viewer isn't outside it); undefined for none. */
  readonly insideOf: number | undefined;
}

/** A repository's Projects tab: open or closed, titles holding `query`, recently updated first. */
export interface LinkedQuery {
  /** Words the title must hold, without regard to case; "" for any. */
  readonly query: string;
  readonly closed: boolean;
  /** How many, ≤ MAX_PROJECTS_PAGE. */
  readonly first: number;
  /** The last row of the page before (its update, then its id), or undefined for the first. */
  readonly after: LinkedCursor | undefined;
}

/** Where a page of a repository's linked Projects left off. */
export interface LinkedCursor {
  readonly updatedAt: number;
  readonly id: number;
}

export interface LinkedPage {
  readonly projects: readonly DirectoryProject[];
  /** How many the query matches, open and closed, of those the caller may see. */
  readonly open: number;
  readonly closed: number;
  /** The cursor of the page after this one; undefined on the last. */
  readonly next: LinkedCursor | undefined;
}

/**
 * A repository's linked Projects as its Projects tab lists them (GitHub's repository Projects:
 * recently updated first, an Open / Closed toggle with both counts, a search by title), only those
 * the caller may see: public, the caller's own, and `seen.insideOf`'s. The page and the counts in
 * one batch: one subrequest, whatever the number linked.
 */
export async function repoLinkedProjects(
  r: Reads,
  repoId: number,
  seen: ProjectsSeen,
  q: LinkedQuery,
): Promise<LinkedPage> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const where =
    "l.repo_id = ? AND p.title_lc LIKE ? ESCAPE '\\' AND (p.public = 1 OR p.owner_id = ? OR p.owner_id = ?)";
  const params = [
    repoId,
    like(q.query),
    seen.viewerId ?? null,
    seen.insideOf ?? null,
  ];
  const counted: Query<{ closed: number; n: number }[]> = {
    sql:
      "SELECT p.closed AS closed, count(*) AS n FROM project_links l JOIN projects p ON p.id = l.project_id WHERE " +
      where +
      " GROUP BY p.closed",
    params,
  };
  const paged: Query<ProjectRow[]> = {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM project_links l JOIN projects p ON p.id = l.project_id JOIN accounts a ON a.id = p.owner_id WHERE " +
      where +
      " AND p.closed = ? AND (? IS NULL OR p.updated_at < ? OR (p.updated_at = ? AND p.id < ?))" +
      " ORDER BY p.updated_at DESC, p.id DESC LIMIT ?",
    params: [
      ...params,
      q.closed ? 1 : 0,
      q.after?.updatedAt ?? null,
      q.after?.updatedAt ?? 0,
      q.after?.updatedAt ?? 0,
      q.after?.id ?? 0,
      first + 1,
    ],
  };
  const [counts, rows] = await batch(r, [counted, paged]);
  const shown = rows.slice(0, first).map(project);
  const last = shown.at(-1);
  return {
    projects: shown,
    open: counts.find((c) => c.closed === 0)?.n ?? 0,
    closed: counts.find((c) => c.closed === 1)?.n ?? 0,
    next:
      rows.length > first && last !== undefined
        ? { updatedAt: last.updatedAt, id: last.id }
        : undefined,
  };
}

function pageOf(
  rows: readonly (ProjectRow & { total: number })[],
  first: number,
): ProjectsPage {
  return {
    projects: rows.slice(0, first).map(project),
    total: rows[0]?.total ?? 0,
    more: rows.length > first,
  };
}
