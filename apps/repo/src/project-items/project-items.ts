// The project-items aspect's shapes, apart from its SQL (./project-items-sql.ts) so the typed client
// (./project-items-client.ts), which the web imports, carries no migrations with it.

/** One Project an issue is an item of. */
interface Membership {
  readonly projectId: number;
  readonly itemId: number;
}

/** An item's Status option, as its Project told it; null for none. */
type ItemStatus = { readonly optionId: string; readonly name: string } | null;

/** A membership as `projectItems` reads it: with the item's Status. */
interface Listed extends Membership {
  readonly status: ItemStatus;
}

/** A page of an issue's memberships, by Project id. */
interface ListedPage {
  readonly rows: readonly Listed[];
  readonly total: number;
  /** The Project id to page on from; null at the end. */
  readonly after: number | null;
}

/** The most issues one ask of `projectsOf` names. */
export const PROJECTS_OF_MAX = 20;
/** The most memberships one ask of `projectsOf` reads, so its rows don't grow with how many Projects an issue is on. */
export const PROJECTS_OF_ROWS = 200;

/** A Project and the asked issues it holds, as `projectsOf` answers. */
interface ProjectHolding {
  readonly projectId: number;
  readonly numbers: readonly number[];
}

export type { ItemStatus, Listed, ListedPage, Membership, ProjectHolding };
