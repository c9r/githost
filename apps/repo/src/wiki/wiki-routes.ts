// The wiki aspect's routes within a repository's object `r<repoId>` (wiki.ts): in a parent, its wiki
// made; in a wiki, a page saved, and what it follows of its parent's row.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** The fronts' writes on the caller's seal. */
const COLLAB = service(FRONTS, "collab");
/** A parent telling its wiki what changed (wiki/sync). */
const SYNC = service(["repo"], "wiki");

const WIKI_ROUTES: readonly Route[] = [
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki",
    accepts: [principal, COLLAB],
    subrequests: 6,
    summary:
      "In a repository: its wiki ({} → Wiki.Made {wikiId, name, created}), made now if it has none, by a writer (contents:write). can() ≤2, then only when it's made: the directory's claim 1 (2 when another made it meanwhile), the wiki's construct 1, the directory's settle 1. 422 in a wiki; 409 while the repository, or another make of its wiki, isn't finished.",
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/pages",
    accepts: [principal, COLLAB],
    subrequests: 32,
    summary:
      "In a wiki: one page saved as one commit by the caller ({path, content, base, message?} → Wiki.Saved), on its default branch, through the commits path (commits-routes.ts's ≤32 for a try). A page that moved since `base` answers saved: false with the page as it is now (contents 1), until the merge lands. 422 a path that isn't a page's (`*.md`, no `..`), content over 1 MiB, or a repository that isn't a wiki.",
  },
  {
    aspect: "wiki",
    method: "POST",
    path: "/wiki/sync",
    accepts: [SYNC],
    subrequests: 0,
    summary:
      "In a wiki, from its parent (wiki/sync): its name, owner, payer, visibility and state follow the parent's row (Wiki.Sync), unless an older version than the last applied. 204. 422 in a repository that isn't this parent's wiki.",
  },
];

export { WIKI_ROUTES };
