// The project-items aspect's routes, within the repository's object `r<repoId>`: a Project joining
// and leaving an issue or pull request it holds as an item (project-items-ops.ts). Only a Project
// calls them, on repo's own claim: S(repo, project-items), which carries the person's seal (`on`)
// where the Project acts for one.
import { service, type Route } from "@githost/lib/route-table";

/** A Project, on repo's own claim, acting on the person's seal. */
const PROJECT_ITEMS = service(["repo"], "project-items");

const PROJECT_ITEMS_ROUTES: readonly Route[] = [
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/:number(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, the org's issue types 2, as GET /issues/:n.
    subrequests: 4,
    summary:
      "A Project adding the issue or pull request as item {projectId, itemId}: it's read as the person may read it (issues:read or pulls:read), and the membership is recorded in the same transaction, so later changes reach the Project (project-items/facts). Issues.Val. 422 on an issue file, which can't be an item until the cutover.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/:number(\\d+)/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    subrequests: 0,
    summary:
      "A Project deleting its item for the issue or pull request: the membership ends. 204, whether or not there was one.",
  },
];

export { PROJECT_ITEMS_ROUTES };
