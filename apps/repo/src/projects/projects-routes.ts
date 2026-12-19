// The Project Domain's routes, within its object `p<id>` (projects.ts). The fronts call them on the
// caller's seal, or none for a stranger; the Project decides who may (projects-ops.ts). Its owner's
// Tenant alone constructs one. Bounds: the owner's Tenant for the caller's standing (1), and per
// route what more it reaches: an item's Repo, the directory.
import type * as Projects from "./projects.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import {
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/**
 * Written here because config reads this table and may load only data (config/check.ts). Its type is
 * projects.ts's own number, so the two can't differ.
 */
const MAX_TEXT_REPOS: typeof Projects.MAX_TEXT_REPOS = 20;

/** The owner's Tenant making the Project it just numbered. */
const CONSTRUCT = service(["repo"], "projects");

/** An item's Repo telling it its issue changed (project-items-ops.ts). */
const FACTS = service(["repo"], "project-facts");

/** mcp's Projects tools, on the caller's seal: the Project judges the principal under it. */
const MCP = service(["mcp"], "projects");

/**
 * The principal mcp's Projects tools act on and its seal, when the claims are mcp's for `projects`.
 * A route open to a signed-out caller lets any claims through, so this names the issuer and purpose
 * itself: another service's claim on a person's seal stays a stranger's.
 */
function underMcp(opened: OpenedClaims | undefined) {
  if (opened?.iss !== "mcp" || opened.claims.kind !== "service")
    return undefined;
  const { purpose, acting } = opened.claims;
  return purpose === "projects" && acting.kind === "on" ? acting : undefined;
}

/** api for a site administrator, or for the instance's backup acting as one: a Project's export and restore. */
const ADMIN = service(["api"], "admin");

// A Project's export and restore touch the whole Project, so their rows are bounded by its limits,
// not by a page: what backing a Project up costs. Written here for the same reason as MAX_TEXT_REPOS.
const MAX_ITEMS: typeof Projects.MAX_ITEMS = 50_000;
const MAX_FIELDS: typeof Projects.MAX_FIELDS = 50;
const MAX_STANDING_REPOS: typeof Projects.MAX_STANDING_REPOS = 1000;
/** export.ts's PAGE_ROWS: a table's page, and twice it a restore's staged page. */
const PAGE_ROWS = 5000;
/**
 * The rows a Project holds at its limits: each item with a value in every field, its kept-from-archive
 * row and its number, and 10,000 for the small tables (fields, their options and iterations, views,
 * collaborators, workflows, charts, auto-adds).
 */
const PROJECT_ROWS = MAX_ITEMS * (MAX_FIELDS + 3) + 10_000;
/** Rows one written row costs at most, its indexes' entries counted: an item and its three indexes. */
const PER_ROW = 4;
/** The accounts its rows can name: each item's creator, author and at most 10 assignees. */
const PROJECT_PEOPLE = MAX_ITEMS * 12;
/** The repositories they can name: each item's, and those it's linked to. */
const PROJECT_REPOS = MAX_ITEMS + MAX_STANDING_REPOS;
/** Schema rows an export or a restore makes or drops: a table, its index and triggers, per table. */
const SCHEMA_ROWS = 500;

const READ = [anonymous, principal, MCP];
const WRITE = [principal, MCP];

const PROJECTS_ROUTES: readonly Route[] = [
  {
    aspect: "projects",
    method: "POST",
    path: "/",
    accepts: [CONSTRUCT],
    subrequests: 2,
    summary:
      "Projects.ProjectCreate: the Project its owner's Tenant numbered, with GitHub's built-in fields, and a copy's template applied. 201 Projects.ProjectVal; 409 once made. The directory's counts (1), a copy's description and README (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.ProjectView: the Project, the caller's role, its items and fields counted. The owner's Tenant for the caller's standing (1).",
    // Measured 6 to 10 with the fields and views kept (projects-sql.ts Kept). The first request after
    // the object wakes reads them whole, about 100 to 250 rows more; the ceilings here price a warm use.
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "Projects.ProjectPatch (updateProjectV2; an admin's, closing a writer's too) → the Project. The Tenant (1), the directory's row: title, visibility, state, description and readme (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "deleteProjectV2 (an admin's) → Projects.ProjectView as it was; the object is emptied. Its audit log's last copies to the owner's Tenant first (1; 409 `audit-not-sent` while they haven't arrived), the Tenant (1), a folder's repository letting go of it, judged on the person's paths (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/links/:repoId(\\d+)",
    accepts: WRITE,
    subrequests: 3,
    summary:
      "linkProjectV2ToRepository (an admin's, for a repository the caller writes: 403 for one it only reads). 204. The Tenant (1), the Repo's GET / (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/links/:repoId(\\d+)",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "unlinkProjectV2FromRepository (an admin's). 204. The Tenant (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/folder",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "githost's own: the Project becomes the board of folder {repoId, path} (an admin's; the folder's repository takes contents:write within the person's paths, 403 else) → Projects.ProjectVal. Its items' writers are then held to the folder (the path rule). The Tenant (1), a folder's repository judging the write on the person's paths (1) when its own Repo doesn't, the new folder's Repo (1), the old one's (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/folder",
    accepts: WRITE,
    subrequests: 3,
    summary:
      "githost's own: the Project is no folder's board → Projects.ProjectVal. The Tenant (1), the old folder's Repo (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields",
    accepts: READ,
    subrequests: 1,
    summary:
      "Every field in order (≤ 50): Projects.FieldVal[]. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/fields",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "Projects.FieldCreate (a writer's) → 201 the field. 422 for a name taken, past 50 fields, or a single select without options. The Tenant (1), the directory's counts (1).",
    // §4's figure: the fields kept, the items counted on the Project's row, so nothing grows here.
    rows: { read: 40, written: 6 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields/:fieldId(\\d+)",
    accepts: READ,
    subrequests: 1,
    summary: "One field. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields/:fieldId(\\d+)/use",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.FramedFieldUse (a writer's): the field, how many items have a value in it, and how many have each option or iteration, counted up to Projects.FIELD_USE_COUNTED values. The Tenant (1).",
    // The values counted (≤ FIELD_USE_COUNTED, each an index entry and its row, since
    // item_values_field is on field_id alone), the fields with their options and iterations, and
    // the caller's role, whatever the Project's size. Estimated from the query, not measured yet.
    rows: { read: 2_200, written: 0 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/fields/:fieldId(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.FieldPatch (a writer's): renamed, options replaced, or the iterations it showed (the active one, 50 upcoming, the last 3 completed) replaced, older ones kept; values naming one gone are cleared. 409 when expectUpdatedAt is given and the field has changed since. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/fields/:fieldId(\\d+)/option",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.OptionPatch {id, name, color, description} (a writer's): one option of a single select, the field's others left as they are → Projects.FramedField. The Tenant (1).",
    // The field's row rewritten whole with its options (≤ 50), and the Project's touched: as a view's PATCH.
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/fields/:fieldId(\\d+)",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "A custom field and its values go (a writer's) → the field as it was. The Tenant (1), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items",
    accepts: READ,
    subrequests: 1,
    summary:
      "A page of items in order (?first ≤ 100, ?after the last page's cursor, ?archived=no|yes|all): Projects.Page<ItemVal>. With ?texts=1 the page ends before its items come from more than MAX_TEXT_REPOS repositories. The Tenant (1).",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/texts",
    accepts: READ,
    subrequests: 1 + MAX_TEXT_REPOS,
    summary:
      "Projects.ItemTexts: what the issue or pull request of each of `items` (comma-separated ids, at most 100) says now, read from its repository as the caller may; one the caller can't read is left out. The Tenant (1), then each repository's GET /issues/texts (1 each, at most MAX_TEXT_REPOS: a page asked with `texts=1` holds no more; more is a 422).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/contains",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.Contains: which of `numbers` (comma-separated, at most MAX_BATCH_ADD) of the repository `repoId`'s issues and pull requests are items here, archived ones included, ascending; none for a repository the caller doesn't read. The Tenant (1).",
    // Measured 11 read for none asked, and about one more for each number (63 at 50), with a fifth over.
    rows: { read: 76, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/archive",
    accepts: READ,
    subrequests: 1,
    summary:
      "The archived items, the latest archived first (?first ≤ 100, ?after the last page's cursor, ?query words of a title, matched only in what the caller reads): Projects.FramedArchive. The Tenant (1).",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/archive",
    accepts: WRITE,
    subrequests: 3,
    summary:
      "Projects.ArchiveSet {items ≤ 100, archived} (a writer's): items archived, or brought back, in one write → Projects.FramedArchived, the ones it changed. The Tenant (1), a folder's repository judging the write on the person's paths (1), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items/batch",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.ItemsAdd {repoId, owner, repo, numbers ≤ MAX_BATCH_ADD, values} (a writer's): GitHub's Add item from repository, each taking `values` → 201 Projects.FramedItemsAdded: those added, those already here, and those not there or the caller can't read, together. A value that doesn't fit, or more items than the Project holds, refuses all of them (422). The Tenant (1), the Repo's POST /project-items/batch, which reads them and records their memberships with their Status (1), the directory's logins (1), its counts (1).",
    // Three issues measured 333 read (the fields' and options' reads, the same for any batch) and 16
    // written, about 5 an issue: so for MAX_BATCH_ADD, 50.
    rows: { read: 600, written: 400 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.ItemAdd (a writer's, for an issue or pull request the caller reads) → 201 the item, or the one it already is. 422 for an issue file. The Tenant (1), the Repo's POST /project-items/:n, which reads the issue and records the membership (1), the directory's logins (1), its counts (1), its Repo told the Status the \"Item added\" workflow set (1). One it already is: the Tenant (1), the Repo's GET /issues/:n (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/drafts",
    accepts: WRITE,
    subrequests: 3,
    summary:
      "Projects.DraftAdd (a writer's) → 201 the draft's item. The Tenant (1), a folder's repository judging the write on the person's paths (1), the directory's counts (1).",
    // §4's figure: the items counted on the Project's row, so a draft costs the same at any size.
    rows: { read: 30, written: 15 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/template",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.ProjectTemplate (?drafts=1 with its drafts, ≤ MAX_COPIED_DRAFTS): what a copy of it takes. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/copy",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "Projects.ProjectCopy {ownerId, ownerLogin, title, includeDrafts} (copyProjectV2; a reader's here) → 201 the copy's Projects.ProjectVal, made by its owner's Tenant as the caller, who must be able to make a Project there. The Tenant (1), the new owner's Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/workflows",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.FramedWorkflows: GitHub's built-in workflows (ProjectV2Workflow) as the Project runs them, each on or off with the Status option it sets. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/workflows/:workflowNumber(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.WorkflowPatch {enabled, optionId} (an admin's) → Projects.FramedWorkflows. 422 for an option that isn't Status's. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/insights",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.Insights: GitHub's Insights (current charts), one chart drawn from the items (`chart`, a saved chart's number, else the first or the default by Status), with unsaved `layout`, `xField`, `groupField`, `sumField` (empty: none) and `filter`; and every saved chart. Redacted before filtering. The Tenant (1), whatever the items.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/insights/burnup",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.Burnup: GitHub's burn-up, the items open, completed, not planned and closed at the end of each day (a week past BURNUP_DAILY_DAYS) over `range` (2w, 1m, 3m, max), through `filter`; with where the kept history starts and how many items the caller can't read. Redacted before filtering. The Tenant (1), whatever the items.",
    // The changes in range, MAX_STATE_ROWS at most, one entry each of the covering item_states_at;
    // the Project, its fields and the caller's role. The open items' copy is kept warm, as the
    // Project page's is (its first read after a wake reads them whole). Estimated from the query.
    rows: { read: 5_200, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/charts",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.ChartSave {name, layout, xField, groupField, sumField, filter} (a writer's) → 201 {number}. 422 for a field that can't go there, or past MAX_CHARTS. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/charts/:chartNumber(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Part of a Projects.ChartSave (a writer's; present and null clears groupField, sumField or filter) → {number}. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/charts/:chartNumber(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary: "A chart deleted (a writer's) → 204. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items/:itemId(\\d+)/convert",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.ItemConvert {repoId, owner, repo} (convertProjectV2DraftIssueItemToIssue; a writer's): the draft opens an issue there as the caller, and the item, its id, place and values kept, is that issue → Projects.FramedItem. 422 for an item that isn't a draft. The Tenant (1), a folder's repository judging the write (1), the Repo's POST /issues (1), its POST /project-items/:n (1), the directory's logins (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/:itemId(\\d+)",
    accepts: READ,
    subrequests: 1,
    summary: "One item with its values. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/items/:itemId(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.ItemPatch (a writer's): values set or cleared, archived or not, a draft's title and body; for githost's web a move in the same write and `expect` → Projects.ChangedItem (the item, and what it changed as it was), or 409 conflict with the item now. The Tenant (1), a folder's repository judging the write on the person's paths (1), the directory's counts when archiving (1), an issue's Repo told its Status when Status changed (1).",
    // The answer is the item with all its values: 20, and 1 for each (≤ 50 fields). Writes are 2, and
    // 2 for each value set, up to all 50 in one call (MECHANISMS §4).
    rows: { read: 70, written: 102 },
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/:itemId(\\d+)/position",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "Projects.ItemMove {after: item id | null, expect} (updateProjectV2ItemPosition; a writer's) → Projects.ChangedItem, or 409 conflict. The Tenant (1), a folder's repository judging the write on the person's paths (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/items/:itemId(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "The item goes, with its values (a writer's). 204; from a folder's Project, 403 unless the person's paths cover its folder (the path rule). The Tenant (1), an issue's Repo forgetting the membership first (1), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/workflows/auto-archive",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.AutoArchiveSave {enabled, filter} (an admin's) → Projects.FramedWorkflows: GitHub's auto-archive, run by the object's alarm, at once and then every six hours. 422 for an empty filter, one that doesn't apply whole, or @me. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/workflows/auto-add",
    accepts: WRITE,
    subrequests: 3,
    summary:
      "Projects.AutoAddSave {repoId, owner, repo, filter, enabled} (an admin's who reads the repository) → 201 Projects.FramedWorkflows: its issues and pull requests the filter takes are added as they open or change. 422 past MAX_AUTO_ADDS, or for a filter that doesn't apply whole. The Tenant (1), the repository (1, 2 when made off).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/workflows/auto-add/:autoAddNumber(\\d+)",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "Projects.AutoAddPatch {filter, enabled} (an admin's; on, one who reads the repository) → Projects.FramedWorkflows. The Tenant (1), the repository (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/workflows/auto-add/:autoAddNumber(\\d+)",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "An auto-add deleted (an admin's) → Projects.FramedWorkflows; what it added stays. The Tenant (1), the repository (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/offer",
    accepts: [FACTS],
    subrequests: 2,
    summary:
      "Projects.FactsTold, from a repository this Project adds from (S(repo, project-facts)) → Projects.OfferAnswer: the item it's added as, or already is, or null where no auto-add's filter takes it. The directory's logins (1), its counts (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/facts",
    accepts: [FACTS],
    subrequests: 1,
    summary:
      "Projects.FactsTold, from an item's Repo (S(repo, project-facts)): the item's copy of its issue or pull request told again, and GitHub's default workflows (closed or merged → Status Done, from open). → {itemId}; 404 when the Project or its item for the issue is gone. The directory's logins (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.FramedViews: every view, in order (≤ MAX_VIEWS), with the Project and its fields. The Tenant (1).",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/views",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.ViewCreate (createProjectV2View; REST's POST …/views; a writer's; githost's own settings too, so a duplicate is one create) → 201 Projects.FramedView. 422 for a field that isn't here, can't be grouped by, or a second group field. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)",
    accepts: READ,
    subrequests: 1,
    summary: "Projects.FramedView: one view by its number. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/views/:viewNumber(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.ViewPatch (updateProjectV2View, updateProjectV2ViewPosition's `after`, and githost's own settings: slice, sums, roadmap, columns; a writer's) → Projects.FramedView. A move renumbers the views' positions (≤ MAX_VIEWS rows). The Tenant (1).",
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/views/:viewNumber(\\d+)/column",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "Projects.ColumnPatch {key, limit?, hidden?} (a writer's): one column of a board, limit null for none, the view's others left as they are → Projects.FramedView. The Tenant (1).",
    // The view's row rewritten with its columns, and the Project's touched: as a view's PATCH.
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/views/:viewNumber(\\d+)",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "deleteProjectV2View (a writer's) → Projects.FramedView as it was; 422 for a Project's last view. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/grid",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.Grid: a board's or a table's one read (projects-grid.ts). The view, with the query's unsaved overrides (filter, sortBy, groupBy, verticalGroupBy), its items filtered, grouped by columns and paged per cell, \"No <field>\" first; or one cell's next page. The Tenant (1), whatever the items, groups or cells.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/access",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.FramedAccess (an admin's): every collaborator with their role, and the base role on the Project. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/base-role",
    accepts: WRITE,
    subrequests: 1,
    summary:
      "{role: none | read | write | admin} (an admin's, an organization's Project): what every member may do here, recorded in the audit log → Projects.FramedAccess. 422 on a person's Project. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/collaborators",
    accepts: WRITE,
    subrequests: 2,
    summary:
      "updateProjectV2Collaborators (an admin's): {collaborators: [{id, login, type, role}]}, each a person's or an agent's role on this Project, or none to take it away → Projects.FramedCollaborators, every collaborator after it. A collaborator's role applies when it's higher than their standing gives. A retired agent's role is deleted first; a revoked one's is kept, unlisted; neither is given one (422). The Tenant (1), the directory's agents (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/page",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.ViewPage: a view page's one read (roadmap-ux). The roadmap's (as /roadmap) when the applied layout, the query's else the view's, is a roadmap; else the grid's (as /grid). Takes both queries; a board or table ignores startField, targetField, from and to. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/roadmap",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.Roadmap: a roadmap's one read (projects-grid.ts roadmap). The grid's groups (one column), each with its span over the whole group and a page of rows with their start, target, marker dates and milestone; the iterations and milestones its markers draw. startField/targetField override the saved ones; from/to bound the milestones. The Tenant (1), whatever the items or groups.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/items",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.FramedViewItems: GitHub's view items, the view's filter applied, in its order, a page (first, after, texts as GET /items's), with the view and every view (≤ MAX_VIEWS); view 0 is the first view. The Tenant (1).",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/export",
    accepts: [ADMIN],
    subrequests: 2,
    summary:
      "A snapshot of the Project started for the instance's backup, any open one replaced (projects-export.ts). 201 its manifest. The directory: the repositories it's linked to (1), its owner's login (1).",
    rows: {
      read: PROJECT_ROWS + 4 * MAX_ITEMS + 100,
      written: PROJECT_PEOPLE + PROJECT_REPOS + SCHEMA_ROWS,
    },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/export/:export",
    accepts: [ADMIN],
    subrequests: 0,
    summary: "The open snapshot's manifest, held longer. 404 once it's gone.",
    rows: { read: 2, written: 2 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/export/:export/tables/:table",
    accepts: [ADMIN],
    subrequests: 1,
    summary:
      "?after=: a page of a table at the snapshot's moment {columns, rows, next}; `people` and `repositories` name the accounts and repositories its rows hold, from the directory (1).",
    rows: { read: 2 * PAGE_ROWS + 10, written: 2 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/export/:export",
    accepts: [ADMIN],
    subrequests: 0,
    summary: "The snapshot ended. 204.",
    rows: {
      read: 2 * PROJECT_ROWS + PROJECT_PEOPLE + PROJECT_REPOS + SCHEMA_ROWS,
      written: 2 * PROJECT_ROWS + PROJECT_PEOPLE + PROJECT_REPOS + SCHEMA_ROWS,
    },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/restore",
    accepts: [ADMIN],
    subrequests: 0,
    summary:
      "{id, owner, manifest}, from RepoService once the directory has numbered it (projects-service.ts): a restore begun in this new object (projects-restore.ts). 201 {id}; 409 for a Project that's made already, or an export this githost can't restore.",
    rows: { read: 10, written: 20 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/restore/:restore/tables/:table",
    accepts: [ADMIN],
    subrequests: 3,
    summary:
      "{columns, rows}: a page staged, its ids made this instance's → {staged}. The directory, for a page of `people` (3) or of `repositories` (1).",
    rows: {
      read: PROJECT_PEOPLE + PROJECT_REPOS + 2 * PAGE_ROWS + 20,
      written: 2 * PAGE_ROWS + 10,
    },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/restore/:restore/commit",
    accepts: [ADMIN],
    subrequests: 2,
    summary:
      "The staged rows made the Project, private → {rows, repositories}. The directory's row (1) and counts (1).",
    rows: {
      read: 2 * PROJECT_ROWS + PROJECT_PEOPLE + PROJECT_REPOS + 100,
      written:
        PROJECT_ROWS * (PER_ROW + 1) +
        PROJECT_PEOPLE +
        PROJECT_REPOS +
        SCHEMA_ROWS,
    },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/restore/:restore/repositories/:repoId(\\d+)",
    accepts: [ADMIN],
    subrequests: 2,
    summary:
      "One repository restored with it told its issues that are items here (1), and linked again if it was (the directory, 1). 204.",
    rows: { read: 4 * MAX_ITEMS + 50, written: 0 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/restore/:restore",
    accepts: [ADMIN],
    subrequests: 1,
    summary:
      "The restore over. One not committed gives its number back (the directory, 1) and the object is emptied. 204.",
    rows: {
      read:
        PROJECT_ROWS * PER_ROW + PROJECT_PEOPLE + PROJECT_REPOS + SCHEMA_ROWS,
      written:
        PROJECT_ROWS * PER_ROW + PROJECT_PEOPLE + PROJECT_REPOS + SCHEMA_ROWS,
    },
  },
];

/** RepoService's, before a restored Project has an object (projects-service.ts). */
const PROJECTS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "projects",
    method: "POST",
    path: "/projects/restore",
    accepts: [ADMIN],
    subrequests: 4,
    summary:
      "{manifest}: a backup's Project numbered in the directory as it was, under the owner's login (2), and its restore begun in its new object (1); the number given back if that refuses (1). 201 {id, restore}; 404 no such owner; 409 the number is taken.",
  },
];

export { CONSTRUCT, PROJECTS_ROUTES, PROJECTS_SERVICE_ROUTES, underMcp };
