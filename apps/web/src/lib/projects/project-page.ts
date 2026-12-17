// A Project view's page, read (program projects/design/projects-ux/VIEWS.md, "One read per page"):
// the Project's number named in the directory, then, at once, the view's Grid with the address's
// overrides, the Project's views (for the tabs) and the Project itself (for the caller's role).
//
// Bounds, in subrequests: projectPage 4 (directory 1, Project 3), 5 with a cell's Load more (its
// page, beside the first); firstViewPath 2 (directory 1, the views 1).

import { HttpError } from "@githost/lib/http-error";
import { projectByNumber } from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  Grid,
  GridGroup,
  ProjectRole,
  ProjectVal,
  ViewVal,
} from "@githost/repo/projects";
import type { DirectoryProject } from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { viewHref, type DrawnLayout, type ViewHref } from "./view-href";

/** Whose Projects a route is under: an organization's (`/orgs/:org`) or a person's (`/users/:user`). */
export type OwnerRoute = "orgs" | "users";

/** The route's parameters, as Astro gives them. */
export interface ProjectRoute {
  readonly kind: OwnerRoute;
  readonly owner: string;
  readonly number: string;
}

/** What a layout may offer the viewer (VIEWS.md LayoutProps `can`). */
export interface ProjectCan {
  readonly write: boolean;
  readonly admin: boolean;
}

/** Where a cell holds a later page right after its first, with the pages between left out. */
export interface CellGap {
  readonly group: string;
  readonly column: string;
}

export interface ProjectPage {
  readonly project: ProjectVal;
  /** The view as saved. */
  readonly view: ViewVal;
  /** Every view, by position: the tabs. */
  readonly views: readonly ViewVal[];
  readonly grid: Grid;
  readonly role: ProjectRole;
  readonly can: ProjectCan;
  /** The address, with overrides that equal the saved view dropped. */
  readonly href: ViewHref;
  /** The layout drawn: the address's, else the view's (a roadmap draws as a table until RoadmapLayout). */
  readonly layout: DrawnLayout;
  readonly gap: CellGap | undefined;
}

const NUMBER = /^[1-9]\d{0,9}$/;

const is404 = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404;

/** The Project a route names, from the directory; undefined for none (or one of another kind of owner). */
async function located(
  s: Services,
  route: ProjectRoute,
): Promise<DirectoryProject | undefined> {
  if (!NUMBER.test(route.number)) return undefined;
  s.budget.spend("directory project by number");
  const found = await projectByNumber(
    await s.directory(),
    route.owner,
    Number(route.number),
  );
  const ownerType = route.kind === "orgs" ? "Organization" : "User";
  return found?.ownerType === ownerType ? found : undefined;
}

/** The views in their order (the Domain answers them so; sorted again, as the tabs depend on it). */
const inOrder = (views: readonly ViewVal[]): ViewVal[] =>
  [...views].sort((a, b) => a.position - b.position);

/** `/projects/:n`'s target: the first view's path; undefined when there's no such Project. */
export async function firstViewPath(
  s: Services,
  route: ProjectRoute,
  base: string,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  try {
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, found.id),
    );
    const first = inOrder(views)[0];
    return first === undefined
      ? undefined
      : base.replace(/\/+$/, "") + "/views/" + String(first.number);
  } catch (e) {
    if (is404(e)) return undefined;
    throw e;
  }
}

/** The cell `more` asked for, its page appended to its first; the rest of the Grid as it was. */
function appended(grid: Grid, page: Grid): Grid {
  const more = page.groups[0];
  const cell = more?.cells[0];
  if (more === undefined || cell === undefined) return grid;
  const groups = grid.groups.map((g): GridGroup =>
    g.key !== more.key
      ? g
      : {
          ...g,
          cells: g.cells.map((c) =>
            c.column !== cell.column
              ? c
              : { ...c, rows: [...c.rows, ...cell.rows], after: cell.after },
          ),
        },
  );
  return { ...grid, groups };
}

/**
 * A view's page: undefined when the route names no Project, or no view of it, or one the viewer
 * can't see (the Project answers 404).
 */
export async function projectPage(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<ProjectPage | undefined> {
  if (!NUMBER.test(viewNumber)) return undefined;
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const n = Number(viewNumber);
  const asked = viewHref(url);
  const moreQuery = asked.moreQuery();
  try {
    // idb-projects is adding `views` and `role` to the Grid's answer: then the two calls after the
    // Grid go, and `views` and `role` below read `grid.views` and `grid.role` (one line each).
    const [grid, more, framedViews, got] = await Promise.all([
      onProject(s, "project grid", (a) =>
        ProjectsClient.grid(a, found.id, n, asked.query()),
      ),
      moreQuery === undefined
        ? Promise.resolve(undefined)
        : onProject(s, "project grid cell", (a) =>
            ProjectsClient.grid(a, found.id, n, moreQuery),
          ),
      onProject(s, "project views", (a) => ProjectsClient.views(a, found.id)),
      onProject(s, "project", (a) => ProjectsClient.get(a, found.id)),
    ]);
    const views = inOrder(framedViews.views);
    const role = got.role;
    const href = asked.settled(grid.view);
    // A later page right after the first: the pages between are left out (the cursor is opaque).
    const first =
      asked.more === undefined
        ? undefined
        : grid.groups
            .find((g) => g.key === asked.more?.group)
            ?.cells.find((c) => c.column === asked.more?.column);
    const gap =
      asked.more !== undefined &&
      first !== undefined &&
      first.after !== asked.more.after
        ? { group: asked.more.group, column: asked.more.column }
        : undefined;
    return {
      project: grid.project,
      view: grid.view,
      views,
      grid: more === undefined ? grid : appended(grid, more),
      role,
      can: {
        write: role === "write" || role === "admin",
        admin: role === "admin",
      },
      href,
      layout:
        href.overrides.layout ??
        (grid.view.layout === "board" ? "board" : "table"),
      gap,
    };
  } catch (e) {
    if (is404(e)) return undefined;
    throw e;
  }
}
