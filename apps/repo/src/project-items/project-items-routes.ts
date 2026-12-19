// The project-items aspect's routes, within the repository's object `r<repoId>`: a Project joining
// and leaving an issue or pull request it holds as an item (project-items-ops.ts). Only a Project
// calls them, on repo's own claim: S(repo, project-items), which carries the person's seal (`on`)
// where the Project acts for one.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A Project, on repo's own claim, acting on the person's seal. */
const PROJECT_ITEMS = service(["repo"], "project-items");

/** A reader of the issue, as GET /issues/:n takes one. */
const READ = [anonymous, principal, job, service(FRONTS, "collab")];

/** A Project brought back from a backup, telling a repository restored with it (projects-restore.ts). */
const RESTORED = service(["repo"], "project-restored");

const PROJECT_ITEMS_ROUTES: readonly Route[] = [
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/batch",
    accepts: [PROJECT_ITEMS],
    // can() for issues and for pull requests, 2 each at most; the org's issue types 2.
    subrequests: 6,
    summary:
      "A Project adding up to MAX_BATCH_ADD issues and pull requests here at once (Projects.BatchJoin {projectId, items: [{number, itemId, status}]}): each is read as the person may read it (issues:read or pulls:read), and its membership recorded with its Status, in one transaction; to a folder's Project, the person's paths must cover its folder (the path rule; 403 for the whole batch). Projects.BatchJoinAnswer: those joined, and the numbers that aren't there, are issue files, or the person can't read, together.",
    // Three issues measured 25 read and 6 written, about 3 and 2 an issue: so for MAX_BATCH_ADD, 50.
    rows: { read: 240, written: 150 },
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/restored/:projectId(\\d+)",
    accepts: [RESTORED],
    subrequests: 0,
    summary:
      "A restored Project's items here {items: [{number, itemId, status}], folder, autoAdd}, at most a Project's: the memberships recorded, the folder it's the board of, and whether an auto-add of its that's on takes from here. A number with no issue or pull request here is passed over. 204.",
    // At most a Project's items (Projects.MAX_ITEMS, 50,000): each one's issue looked up and its membership written.
    rows: { read: 150_010, written: 150_010 },
  },
  {
    aspect: "project-items",
    method: "GET",
    path: "/project-items/:number(\\d+)",
    accepts: READ,
    // can() 2.
    subrequests: 2,
    summary:
      "A page of the Projects the issue or pull request is an item of (issues:read or pulls:read), by Project id: ?first ≤ 100, ?after a Project id. Each with its item's id and Status as the Project last told it (ProjectItemsSql.ListedPage). Which of them the caller may see is the Projects' to say: GraphQL's `projectItems` asks the directory.",
  },
  {
    aspect: "project-items",
    method: "GET",
    path: "/project-items/projects",
    accepts: READ,
    // can() 2.
    subrequests: 2,
    // The numbers (≤ 20) and the memberships they find, at most PROJECTS_OF_ROWS, by key.
    rows: { read: 240, written: 0 },
    summary:
      "Which Projects the issues ?numbers= (comma-separated, at most 20) are items of (issues:read): each Project id with the numbers it holds, most first (ProjectItemsSql.ProjectsOf). One read for Home's \"What comes first\", whatever the number of Projects; which of them the caller may see is the Projects' to say.",
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/:number(\\d+)/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    subrequests: 0,
    summary:
      "A Project telling its item's Status {itemId, status: {optionId, name} | null}, after a write set or cleared it. 204; nothing is made for a membership not here.",
  },
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/:number(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, the org's issue types 2, as GET /issues/:n.
    subrequests: 4,
    summary:
      "A Project adding the issue or pull request as item {projectId, itemId}: it's read as the person may read it (issues:read or pulls:read); to a folder's Project, the person's paths must cover its folder (the path rule; 403). The membership is recorded in the same transaction, so later changes reach the Project (project-items/facts). Issues.Val. 422 on an issue file, which can't be an item until the cutover.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/:number(\\d+)/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, only when the Project is a folder's here.
    subrequests: 2,
    summary:
      "A Project deleting its item for the issue or pull request: the membership ends. From a folder's Project, the person's paths must cover its folder (the path rule; 403). 204, whether or not there was one.",
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/auto/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 4: issues:read and pulls:read, 2 each.
    subrequests: 4,
    summary:
      "A Project adding from here by itself (GitHub's auto-add), as the person who sets it reads the issues and pull requests here (issues:read, pulls:read); to a folder's Project, their paths must cover its folder. From then on each issue or pull request opened or changed is offered to it (project-items/offer). 204; 422 past 20 Projects.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/auto/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    subrequests: 0,
    summary: "A Project no longer adding from here by itself. 204.",
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/folders/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2.
    subrequests: 2,
    summary:
      "A Project becoming the board of folder {path} here (its admin's link): the person writes the repository (contents:write), within paths covering the folder, and the folder it replaces here if any. From then on the path rule holds its items' writers to the folder. 204.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/folders/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, when it was a folder's here.
    subrequests: 2,
    summary:
      "A Project no longer the board of a folder here: it lifts the folder's narrowing, so the person writes the repository within paths covering that folder (403 else). 204.",
  },
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/folders/:projectId(\\d+)/writes",
    accepts: [PROJECT_ITEMS],
    // can() 2, when it's a folder's here.
    subrequests: 2,
    summary:
      "Whether the person may write the items of a folder's Project (values, Status, position, drafts): their paths here must cover its folder (the path rule; 403). Someone with no role here isn't narrowed by it. 204.",
  },
];

export { PROJECT_ITEMS_ROUTES };
