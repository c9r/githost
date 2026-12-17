// What every Projects layout is given (program projects/design/projects-ux/VIEWS.md, "Layout
// contract"): it draws these and reads nothing.

import type { ProjectVal, ViewVal } from "@githost/repo/projects";
import type { CellGap, ProjectCan } from "./project-page";
import type { ViewHref } from "./view-href";

export interface LayoutProps<R> {
  project: ProjectVal;
  /** As saved. */
  view: ViewVal;
  /** The Grid, or the roadmap's read. */
  read: R;
  href: ViewHref;
  can: ProjectCan;
  /** Where a cell shows a later page right after its first (Load more past its second page). */
  gap: CellGap | undefined;
  /** The item the viewer's last write was about, marked where it's drawn; undefined for none. */
  marked: number | undefined;
}
