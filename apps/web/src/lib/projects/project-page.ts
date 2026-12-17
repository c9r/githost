// A Project view's page, read (program projects/design/projects-ux/VIEWS.md, "One read per page"):
// the Project's number named in the directory, then, at once, the view's Grid with the address's
// overrides, which carries the view tabs and the caller's role too.
//
// Bounds, in subrequests: projectPage 2 (directory 1, the Grid 1), 3 with a cell's Load more (its
// page); a saved roadmap 3 (the Grid tells the saved layout, then the roadmap's read), 4 with a group's
// Show more; an address that asks for a roadmap 2, 3 with Show more; firstViewPath 2 (directory 1, the
// views 1).

import { HttpError } from "@githost/lib/http-error";
import { projectByNumber } from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  Grid,
  GridGroup,
  Roadmap,
  RoadmapGroup,
  RoadmapZoom,
  ProjectRole,
  ProjectVal,
  ViewTab,
  ViewVal,
} from "@githost/repo/projects";
import type { DirectoryProject } from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { viewHref, type DrawnLayout, type ViewHref } from "./view-href";
import { dayOf, isoOf, windowOf } from "../roadmap";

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
  /** Every view, in order: the tabs. */
  readonly views: readonly ViewTab[];
  /** What every layout's read answers alike: the filter applied, its errors, the count, the fields. */
  readonly frame: Frame;
  /** The Grid, for a board or a table; undefined for a roadmap. */
  readonly grid: Grid | undefined;
  readonly role: ProjectRole;
  readonly can: ProjectCan;
  /** The address, with overrides that equal the saved view dropped. */
  readonly href: ViewHref;
  /** The layout drawn: the address's, else the view's. */
  readonly layout: DrawnLayout;
  readonly gap: CellGap | undefined;
  /** A roadmap's read, when the layout drawn is a roadmap. */
  readonly roadmap: Roadmap | undefined;
  /** Today (YYYY-MM-DD, UTC): where a roadmap opens. */
  readonly today: string;
}

/** The parts of a Grid that a roadmap's read answers too. */
export type Frame = Pick<
  Grid,
  | "project"
  | "view"
  | "views"
  | "role"
  | "applied"
  | "filterErrors"
  | "manualOrder"
  | "fields"
  | "total"
>;

/** A page from its read. */
function framed(
  frame: Frame,
  href: ViewHref,
  layout: DrawnLayout,
  grid: Grid | undefined,
  roadmap: Roadmap | undefined,
  gap: CellGap | undefined,
  today: string,
): ProjectPage {
  return {
    project: frame.project,
    view: frame.view,
    views: frame.views,
    frame,
    grid,
    role: frame.role,
    can: {
      write: frame.role === "write" || frame.role === "admin",
      admin: frame.role === "admin",
    },
    href,
    layout,
    gap,
    roadmap,
    today,
  };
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

/** The group `more` asked for, its page appended to its first. */
function appendedRoadmap(first: Roadmap, page: Roadmap): Roadmap {
  const more = page.groups[0];
  if (more === undefined) return first;
  const groups = first.groups.map((g): RoadmapGroup =>
    g.key !== more.key
      ? g
      : { ...g, rows: [...g.rows, ...more.rows], after: more.after },
  );
  return { ...first, groups };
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
  const today = new Date().toISOString().slice(0, 10);
  try {
    // A roadmap's read answers the view, its tabs and the caller's role as the Grid does, so an address
    // that asks for a roadmap reads only that. Otherwise the Grid comes first; it says whether the saved
    // view is a roadmap, and only then is the roadmap read. A cell's Load more rides beside the Grid when
    // the address names the layout, and follows it when the saved layout decides.
    //
    // The roadmap's read, with a group's Show more beside it, lists its milestones for the window the
    // zoom draws around `at`. Before the saved zoom is known, that's Year's, which holds the others'.
    const roadmapPage = async (
      savedZoom: RoadmapZoom,
    ): Promise<ProjectPage> => {
      const w = windowOf(
        asked.overrides.zoom ?? savedZoom,
        dayOf(asked.overrides.at ?? today),
      );
      const window = { from: isoOf(w.start), to: isoOf(w.end - 1) };
      const roadmapMore = asked.roadmapMoreQuery(window);
      const [first, page] = await Promise.all([
        onProject(s, "project roadmap", (a) =>
          ProjectsClient.roadmap(a, found.id, n, asked.roadmapQuery(window)),
        ),
        roadmapMore === undefined
          ? Promise.resolve(undefined)
          : onProject(s, "project roadmap group", (a) =>
              ProjectsClient.roadmap(a, found.id, n, roadmapMore),
            ),
      ]);
      const roadmap = page === undefined ? first : appendedRoadmap(first, page);
      return framed(
        roadmap,
        asked.settled(roadmap.view),
        "roadmap",
        undefined,
        roadmap,
        undefined,
        today,
      );
    };
    if (asked.overrides.layout === "roadmap") return await roadmapPage("year");

    const gridMore = asked.moreQuery();
    const named = asked.overrides.layout !== undefined;
    const [grid, early] = await Promise.all([
      onProject(s, "project grid", (a) =>
        ProjectsClient.grid(a, found.id, n, asked.query()),
      ),
      named && gridMore !== undefined
        ? onProject(s, "project grid cell", (a) =>
            ProjectsClient.grid(a, found.id, n, gridMore),
          )
        : Promise.resolve(undefined),
    ]);
    if (!named && grid.view.layout === "roadmap")
      return await roadmapPage(grid.view.roadmap.zoom);
    const layout: DrawnLayout =
      asked.overrides.layout ??
      (grid.view.layout === "board" ? "board" : "table");

    const more =
      early ??
      (gridMore === undefined
        ? undefined
        : await onProject(s, "project grid cell", (a) =>
            ProjectsClient.grid(a, found.id, n, gridMore),
          ));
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
    const whole = more === undefined ? grid : appended(grid, more);
    return framed(
      whole,
      asked.settled(grid.view),
      layout,
      whole,
      undefined,
      gap,
      today,
    );
  } catch (e) {
    if (is404(e)) return undefined;
    throw e;
  }
}
