// A repository's file board drawn with the Projects' own parts (program projects/design/views-work/
// notebooks/file-board.md): /<owner>/<repo>/projects/<path>/-/views/<slug>, and /projects/-/views/<slug>
// for the whole repository. One read of the repository's record (GET /record/board/grid) gives the
// view's Grid or roadmap, which the page draws with ViewBar and the Table, Board and Roadmap layouts,
// as a database Project's page does. Its writes are commits by their author (file-board-write.ts).

import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as RecordClient from "@githost/repo/record-client";
import type { SavedView } from "@githost/repo/record-views-file";
import { viewerCan } from "../can";
import { load } from "../page";
import { onRepo } from "../repo/collab";
import { repoPage, type FoundRepo } from "../repo/page";
import { dayOf, isoOf, windowOf } from "../roadmap";
import type { ProjectPage } from "./project-page";
import { outcomeOf } from "./moves";
import { viewHref, type DrawnLayout } from "./view-href";

/** What the file board's page draws. */
export interface FileBoardPage {
  readonly repo: FoundRepo["detail"];
  readonly repoId: FoundRepo["repoId"];
  readonly openPulls: FoundRepo["openPulls"];
  /** The repository, `owner/name`. */
  readonly name: string;
  /** The project folder ("" for the whole repository). */
  readonly project: string;
  readonly page: ProjectPage;
  /** A view's address, by its number. */
  readonly tabHref: (n: number) => string;
  readonly warnings: readonly string[];
  /** The view as views.yaml has it: what a save changes. */
  readonly saved: SavedView;
  /** The viewer may change the views, each change a commit to views.yaml (contents:write). */
  readonly canViews: boolean;
  /** The schema's and views.yaml's paths, null where the board uses the default. */
  readonly sources: {
    readonly schema: string | null;
    readonly views: string | null;
  };
  /** The record is behind the latest push: the page says so. */
  readonly pending: boolean;
  /** The project has more issue files than the board reads. */
  readonly truncated: boolean;
}

/** Where `/-/views/` splits a path under /projects/ into its project and its view; undefined for none. */
export function fileBoardRoute(
  path: string,
): { readonly project: string; readonly view: string } | undefined {
  const m = /^(?:(.*)\/)?-\/views\/([^/]+)$/.exec(path);
  return m === null ? undefined : { project: m[1] ?? "", view: m[2] ?? "" };
}

/** A file board view's address. */
export function fileViewPath(
  name: string,
  project: string,
  slug: string,
): string {
  const under =
    project === ""
      ? ""
      : `${project.split("/").map(encodeURIComponent).join("/")}/`;
  return `/${name}/projects/${under}-/views/${encodeURIComponent(slug)}`;
}

/** The page: the repository (its read), then the board's one read. Not found for no such project or view. */
export async function fileBoardPage(
  Astro: AstroGlobal,
  name: string,
  project: string,
  slug: string,
): Promise<FileBoardPage | Response> {
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const s = Astro.locals.services;
  const asked = viewHref(Astro.url);
  const today = new Date().toISOString().slice(0, 10);
  const w = windowOf(
    asked.overrides.zoom ?? "year",
    dayOf(asked.overrides.at ?? today),
  );
  const query = asked.roadmapQuery({
    from: isoOf(w.start),
    to: isoOf(w.end - 1),
  });
  const read = await load(Astro, () =>
    onRepo(s, "repo file grid", (a) =>
      RecordClient.readFileGrid(a, found.repoId, project, slug, query),
    ).catch((e: unknown) => {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }),
  );
  if (read instanceof Response) return read;
  if (read === null) return Astro.rewrite("/404");
  const frame =
    read.page.kind === "roadmap" ? read.page.roadmap : read.page.grid;
  const layout: DrawnLayout =
    read.page.kind === "roadmap"
      ? "roadmap"
      : (asked.overrides.layout ??
        (frame.view.layout === "board" ? "board" : "table"));
  const canViews =
    Astro.locals.me !== null &&
    found.detail.defaultBranch !== null &&
    viewerCan(found.detail, "contents:write");
  const page: ProjectPage = {
    project: frame.project,
    view: frame.view,
    views: frame.views,
    frame,
    grid: read.page.kind === "grid" ? read.page.grid : undefined,
    role: frame.role,
    // A writer moves cards and sets Status, Start and Due, each a commit by them (file-board-write.ts).
    can: {
      write: frame.role !== "read",
      admin: false,
      files: true,
      columns: canViews,
    },
    href: asked.settled(frame.view),
    layout,
    gap: undefined,
    roadmap: read.page.kind === "roadmap" ? read.page.roadmap : undefined,
    today,
    outcome: outcomeOf(Astro.url.searchParams),
  };
  return {
    repo: found.detail,
    repoId: found.repoId,
    openPulls: found.openPulls,
    name,
    project,
    page,
    tabHref: (n) => fileViewPath(name, project, read.slugs[n - 1] ?? "board"),
    warnings: read.warnings,
    saved: read.saved,
    canViews,
    sources: read.sources,
    pending: read.pending,
    truncated: read.truncated,
  };
}
