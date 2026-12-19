// The Project Domain's typed client (backend-client): one function per route in projects-routes.ts,
// each one call to the Project's object `p<id>`, on the seal the caller passes (none for a stranger).
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import * as Projects from "./projects.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function callProject(
  access: Projects.ProjectAccess,
  projectId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.ProjectDomain.getByName(Projects.projectName(projectId));
  const response = await fetchDomain(stub, "https://project.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/**
 * An item write's answer: what it changed, or, when githost's web's `expect` found the item changed
 * meanwhile, the item as it is now (the Domain's 409 `conflict`). Without `expect` it's always `changed`.
 */
type ItemWrite =
  | { readonly changed: Projects.ChangedItem }
  | { readonly conflict: Projects.FramedItem };

async function writeItem(
  access: Projects.ProjectAccess,
  projectId: number,
  method: Method,
  path: string,
  body: Projects.ItemPatch | Projects.ItemMove,
): Promise<ItemWrite> {
  const stub = access.ProjectDomain.getByName(Projects.projectName(projectId));
  const response = await fetchDomain(stub, "https://project.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (response.status === 409)
    return { conflict: await response.json<Projects.FramedItem>() };
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return { changed: await response.json<Projects.ChangedItem>() };
}

/** A write sent without `expect` (GitHub's shapes): always changed; a conflict is a bug. */
function changed(w: ItemWrite): Projects.ChangedItem {
  if ("changed" in w) return w.changed;
  throw new Error("projects: a conflict on a write without expect");
}

/** `POST /` (the owner's Tenant, under repo's `projects` seal). */
async function createProject(
  access: Projects.ProjectAccess,
  c: Projects.ProjectCreate,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, c.id, "POST", "/", c)
  ).json<Projects.ProjectVal>();
}

async function getProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectView> {
  return (
    await callProject(access, projectId, "GET", "/")
  ).json<Projects.ProjectView>();
}

async function patchProject(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ProjectPatch,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, projectId, "PATCH", "/", p)
  ).json<Projects.ProjectVal>();
}

async function deleteProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectView> {
  return (
    await callProject(access, projectId, "DELETE", "/")
  ).json<Projects.ProjectView>();
}

async function linkRepo(
  access: Projects.ProjectAccess,
  projectId: number,
  repoId: number,
  linked: boolean,
): Promise<void> {
  await (
    await callProject(
      access,
      projectId,
      linked ? "PUT" : "DELETE",
      "/links/" + seg(repoId),
      linked ? {} : undefined,
    )
  ).text();
}

async function listFields(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.Framed> {
  return (
    await callProject(access, projectId, "GET", "/fields")
  ).json<Projects.Framed>();
}

async function getField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "GET", "/fields/" + seg(fieldId))
  ).json<Projects.FramedField>();
}

/** The field, and how many items have each of its values: a writer's. */
async function fieldUse(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedFieldUse> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/fields/" + seg(fieldId) + "/use",
    )
  ).json<Projects.FramedFieldUse>();
}

async function createField(
  access: Projects.ProjectAccess,
  projectId: number,
  f: Projects.FieldCreate,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "POST", "/fields", f)
  ).json<Projects.FramedField>();
}

async function patchField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
  p: Projects.FieldPatch,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "PATCH", "/fields/" + seg(fieldId), p)
  ).json<Projects.FramedField>();
}

/** One option of a single select, the others left as they are. */
async function patchOption(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
  o: Projects.OptionPatch,
): Promise<Projects.FramedField> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/fields/" + seg(fieldId) + "/option",
      o,
    )
  ).json<Projects.FramedField>();
}

async function deleteField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "DELETE", "/fields/" + seg(fieldId))
  ).json<Projects.FramedField>();
}

async function listItems(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.ItemsQuery,
): Promise<Projects.FramedItems> {
  const params = new URLSearchParams({
    archived: q.archived,
    first: String(q.first),
  });
  if (q.after !== undefined) params.set("after", q.after);
  if (q.texts) params.set("texts", "1");
  return (
    await callProject(access, projectId, "GET", "/items?" + params.toString())
  ).json<Projects.FramedItems>();
}

/**
 * What these items' issues and pull requests say now, by item (GET /items/texts, 1; none for drafts
 * alone): a page asked with `texts`, or one item. One the caller can't read isn't there.
 */
async function itemTexts(
  access: Projects.ProjectAccess,
  projectId: number,
  items: readonly Projects.ItemVal[],
): Promise<ReadonlyMap<number, string>> {
  const ids = items
    .filter((i) => Projects.contentFacts(i.content) !== undefined)
    .map((i) => i.itemId);
  if (ids.length === 0) return new Map();
  const got = await (
    await callProject(
      access,
      projectId,
      "GET",
      "/items/texts?items=" + ids.join(","),
    )
  ).json<Projects.ItemTexts>();
  return new Map(got.texts.map((t) => [t.itemId, t.body]));
}

/**
 * Which of one repository's issue and pull request numbers are items in the Project, archived ones
 * included (GET /items/contains, 1): at most MAX_BATCH_ADD. None for a repository the caller can't read.
 */
async function contains(
  access: Projects.ProjectAccess,
  projectId: number,
  repoId: number,
  numbers: readonly number[],
): Promise<readonly number[]> {
  if (numbers.length === 0) return [];
  const got = await (
    await callProject(
      access,
      projectId,
      "GET",
      "/items/contains?repoId=" +
        String(repoId) +
        "&numbers=" +
        numbers.join(","),
    )
  ).json<Projects.Contains>();
  return got.numbers;
}

/** GET /archive: the archived items, the latest archived first, by words of their titles. */
async function listArchive(
  access: Projects.ProjectAccess,
  projectId: number,
  q: {
    readonly query: string;
    readonly first: number;
    readonly after: string | undefined;
  },
): Promise<Projects.FramedArchive> {
  const params = new URLSearchParams({
    query: q.query,
    first: String(q.first),
  });
  if (q.after !== undefined) params.set("after", q.after);
  return (
    await callProject(access, projectId, "GET", "/archive?" + params.toString())
  ).json<Projects.FramedArchive>();
}

/** POST /archive: items archived, or brought back; the answer holds the ones it changed. */
async function setArchived(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ArchiveSet,
): Promise<Projects.FramedArchived> {
  return (
    await callProject(access, projectId, "POST", "/archive", p)
  ).json<Projects.FramedArchived>();
}

async function getItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "GET", "/items/" + seg(itemId))
  ).json<Projects.FramedItem>();
}

async function addItem(
  access: Projects.ProjectAccess,
  projectId: number,
  add: Projects.ItemAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/items", add)
  ).json<Projects.FramedItem>();
}

/** POST /items/batch: up to MAX_BATCH_ADD of one repository's issues and pull requests at once. */
async function addItems(
  access: Projects.ProjectAccess,
  projectId: number,
  add: Projects.ItemsAdd,
): Promise<Projects.FramedItemsAdded> {
  return (
    await callProject(access, projectId, "POST", "/items/batch", add)
  ).json<Projects.FramedItemsAdded>();
}

async function addDraft(
  access: Projects.ProjectAccess,
  projectId: number,
  d: Projects.DraftAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/drafts", d)
  ).json<Projects.FramedItem>();
}

/** POST /copy (copyProjectV2): the copy, made by its owner's Tenant as the caller. */
async function copyProject(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ProjectCopy,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, projectId, "POST", "/copy", c)
  ).json<Projects.ProjectVal>();
}

/** GET /workflows: GitHub's built-in workflows as the Project runs them. */
async function listWorkflows(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "GET", "/workflows")
  ).json<Projects.FramedWorkflows>();
}

/** PATCH /workflows/:number: one turned on or off, or set to another Status option. */
async function patchWorkflow(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.WorkflowPatch,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/workflows/" + seg(number),
      p,
    )
  ).json<Projects.FramedWorkflows>();
}

/** GET /insights's query, as projects-parse.ts parseInsightsQuery reads it. */
function insightsParams(q: Projects.InsightsQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.chart !== null) p.set("chart", String(q.chart));
  if (q.layout !== null) p.set("layout", q.layout);
  if (q.xField !== null) p.set("xField", String(q.xField));
  if (q.groupField !== null)
    p.set(
      "groupField",
      q.groupField.field === null ? "" : String(q.groupField.field),
    );
  if (q.sumField !== null)
    p.set(
      "sumField",
      q.sumField.field === null ? "" : String(q.sumField.field),
    );
  if (q.filter !== null) p.set("filter", q.filter);
  return p;
}

/** GET /insights: one chart drawn, and the saved charts. */
async function insights(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.InsightsQuery,
): Promise<Projects.Insights> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/insights?" + insightsParams(q).toString(),
    )
  ).json<Projects.Insights>();
}

/** GET /insights/burnup: GitHub's burn-up over a range, through a filter. */
async function burnup(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.BurnupQuery,
): Promise<Projects.Burnup> {
  const p = new URLSearchParams({ range: q.range });
  if (q.filter !== null) p.set("filter", q.filter);
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/insights/burnup?" + p.toString(),
    )
  ).json<Projects.Burnup>();
}

/** POST /charts: a chart saved; its number. */
async function createChart(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ChartSave,
): Promise<number> {
  return (
    await (
      await callProject(access, projectId, "POST", "/charts", c)
    ).json<{ number: number }>()
  ).number;
}

/** PATCH /charts/:n: part of a chart changed. */
async function patchChart(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Partial<Projects.ChartSave>,
): Promise<number> {
  return (
    await (
      await callProject(access, projectId, "PATCH", "/charts/" + seg(number), p)
    ).json<{ number: number }>()
  ).number;
}

/** DELETE /charts/:n. */
async function deleteChart(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<void> {
  await callProject(access, projectId, "DELETE", "/charts/" + seg(number));
}

/** PUT /workflows/auto-archive: on or off, with its filter. */
async function setAutoArchive(
  access: Projects.ProjectAccess,
  projectId: number,
  a: Projects.AutoArchiveSave,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "PUT", "/workflows/auto-archive", a)
  ).json<Projects.FramedWorkflows>();
}

/** POST /workflows/auto-add: one made. */
async function createAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  a: Projects.AutoAddSave,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "POST", "/workflows/auto-add", a)
  ).json<Projects.FramedWorkflows>();
}

/** PATCH /workflows/auto-add/:n: its filter, or on or off. */
async function patchAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.AutoAddPatch,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/workflows/auto-add/" + seg(number),
      p,
    )
  ).json<Projects.FramedWorkflows>();
}

/** DELETE /workflows/auto-add/:n. */
async function deleteAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "DELETE",
      "/workflows/auto-add/" + seg(number),
    )
  ).json<Projects.FramedWorkflows>();
}

/** POST /items/:id/convert: a draft becomes an issue in the repository (convertProjectV2DraftIssueItemToIssue). */
async function convertDraft(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  to: Projects.ItemConvert,
): Promise<Projects.FramedItem> {
  return (
    await callProject(
      access,
      projectId,
      "POST",
      "/items/" + seg(itemId) + "/convert",
      to,
    )
  ).json<Projects.FramedItem>();
}

async function patchItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  p: Projects.ItemPatch,
): Promise<ItemWrite> {
  return await writeItem(
    access,
    projectId,
    "PATCH",
    "/items/" + seg(itemId),
    p,
  );
}

async function moveItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  move: Projects.ItemMove,
): Promise<ItemWrite> {
  return await writeItem(
    access,
    projectId,
    "PUT",
    "/items/" + seg(itemId) + "/position",
    move,
  );
}

/** Deletes an item, answering it as it was (as the caller may see it). */
async function deleteItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "DELETE", "/items/" + seg(itemId))
  ).json<Projects.FramedItem>();
}

/**
 * githost's own: `PUT /folder` (the Project becomes the board of folder `path` in `repoId`) or
 * `DELETE /folder` (null). The web and the cutover's import call it; GitHub has no such field.
 */
async function setFolder(
  access: Projects.ProjectAccess,
  projectId: number,
  to: { readonly repoId: number; readonly path: string } | null,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(
      access,
      projectId,
      to === null ? "DELETE" : "PUT",
      "/folder",
      to ?? undefined,
    )
  ).json<Projects.ProjectVal>();
}

async function listViews(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedViews> {
  return (
    await callProject(access, projectId, "GET", "/views")
  ).json<Projects.FramedViews>();
}

async function getView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "GET", "/views/" + seg(number))
  ).json<Projects.FramedView>();
}

async function createView(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ViewCreate,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "POST", "/views", c)
  ).json<Projects.FramedView>();
}

async function patchView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.ViewPatch,
): Promise<Projects.FramedView> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/views/" + seg(number),
      viewPatchBody(p),
    )
  ).json<Projects.FramedView>();
}

/** One column of a board: its limit, and whether the view hides it. */
async function patchColumn(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  c: Projects.ColumnPatch,
): Promise<Projects.FramedView> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/views/" + seg(number) + "/column",
      c,
    )
  ).json<Projects.FramedView>();
}

/**
 * A ViewPatch on the wire (projects-parse.ts parseViewPatch): what it leaves (null) is absent, and
 * the slice and the place are bare, so a null there is "clear it" and "first", never "leave it".
 */
function viewPatchBody(p: Projects.ViewPatch): Record<string, unknown> {
  const { sliceBy, after, ...rest } = p;
  return {
    ...Object.fromEntries<unknown>(
      Object.entries(rest).filter(([, v]) => v !== null),
    ),
    ...(sliceBy === null ? {} : { sliceBy: sliceBy.field }),
    ...(after === null ? {} : { after: after.viewNumber }),
  };
}

async function deleteView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "DELETE", "/views/" + seg(number))
  ).json<Projects.FramedView>();
}

/** A grid's query as projects-parse.ts parseGridQuery reads it. */
function gridParams(q: Projects.GridQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.filter !== null) p.set("filter", q.filter);
  if (q.sortBy !== null)
    p.set(
      "sortBy",
      q.sortBy.map((s) => String(s.fieldId) + ":" + s.direction).join(","),
    );
  if (q.groupBy !== null) p.set("groupBy", q.groupBy.join(","));
  if (q.verticalGroupBy !== null)
    p.set("verticalGroupBy", q.verticalGroupBy.join(","));
  p.set("perCell", String(q.perCell));
  if (q.layout !== null) p.set("layout", q.layout);
  if (q.slice !== null) p.set("slice", q.slice);
  if (q.sliceBy !== null) p.set("sliceBy", String(q.sliceBy.field ?? ""));
  if (q.visibleFields !== null)
    p.set("visibleFields", q.visibleFields.join(","));
  if (q.fieldSums !== null)
    p.set(
      "fieldSums",
      [...(q.fieldSums.count ? ["count"] : []), ...q.fieldSums.fields].join(
        ",",
      ),
    );
  if ("cell" in q.page) {
    p.set("group", q.page.cell.group);
    p.set("column", q.page.cell.column);
    p.set("after", q.page.cell.after);
  } else if (q.page.groups.after !== null) p.set("after", q.page.groups.after);
  return p;
}

/** A view's grid (GET /views/:n/grid). */
async function gridOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.GridQuery,
): Promise<Projects.Grid> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/grid?" + gridParams(q).toString(),
    )
  ).json<Projects.Grid>();
}

/** A roadmap's query as parseViewPageQuery reads it. */
function roadmapParams(q: Projects.RoadmapQuery): URLSearchParams {
  const p = gridParams(q);
  if (q.startField !== null) p.set("startField", String(q.startField));
  if (q.targetField !== null) p.set("targetField", String(q.targetField));
  if (q.markers !== null)
    p.set(
      "markers",
      q.markers
        .map((m) =>
          m.kind === "milestone" ? m.kind : m.kind + ":" + String(m.fieldId),
        )
        .join(","),
    );
  if (q.window !== null) {
    p.set("from", q.window.from);
    p.set("to", q.window.to);
  }
  return p;
}

/** GET /access: every collaborator, and the base role on the Project. */
async function accessOf(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedAccess> {
  return (
    await callProject(access, projectId, "GET", "/access")
  ).json<Projects.FramedAccess>();
}

/** PUT /base-role: what every member of the organization may do here. */
async function setBaseRole(
  access: Projects.ProjectAccess,
  projectId: number,
  role: Projects.ProjectRole | "none",
): Promise<Projects.FramedAccess> {
  return (
    await callProject(access, projectId, "PUT", "/base-role", { role })
  ).json<Projects.FramedAccess>();
}

/** updateProjectV2Collaborators (PUT /collaborators): every collaborator after it. */
async function updateCollaborators(
  access: Projects.ProjectAccess,
  projectId: number,
  sets: readonly Projects.CollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  return (
    await callProject(access, projectId, "PUT", "/collaborators", {
      collaborators: sets.map((s) => ({ ...s.person, role: s.role })),
    })
  ).json<Projects.FramedCollaborators>();
}

/** A view page (GET /views/:n/page): the roadmap or the grid, by the applied layout. */
async function pageOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.RoadmapQuery,
): Promise<Projects.ViewPage> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/page?" + roadmapParams(q).toString(),
    )
  ).json<Projects.ViewPage>();
}

/** A view's roadmap (GET /views/:n/roadmap), its query as parseRoadmapQuery reads it. */
async function roadmapOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.RoadmapQuery,
): Promise<Projects.Roadmap> {
  const p = roadmapParams(q);
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/roadmap?" + p.toString(),
    )
  ).json<Projects.Roadmap>();
}

/** GitHub's view items (GET /views/:n/items): a page. */
async function viewItems(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.ViewItemsQuery,
): Promise<Projects.FramedViewItems> {
  const p = new URLSearchParams({ first: String(q.first) });
  if (q.after !== null) p.set("after", q.after);
  if (q.texts) p.set("texts", "1");
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/items?" + p.toString(),
    )
  ).json<Projects.FramedViewItems>();
}

export type { ItemWrite };
export {
  gridOf as grid,
  pageOf as page,
  accessOf as access,
  setBaseRole,
  updateCollaborators,
  roadmapOf as roadmap,
  viewItems,
  createView,
  deleteView,
  getView as view,
  listViews as views,
  patchView,
  patchColumn,
  addDraft,
  convertDraft,
  copyProject as copy,
  listWorkflows as workflows,
  patchWorkflow,
  setAutoArchive,
  createAutoAdd,
  patchAutoAdd,
  deleteAutoAdd,
  insights,
  burnup,
  createChart,
  patchChart,
  deleteChart,
  addItem,
  addItems,
  changed,
  createField,
  createProject as create,
  deleteField,
  deleteItem,
  deleteProject as remove,
  getField as field,
  getItem as item,
  getProject as get,
  linkRepo,
  listFields as fields,
  listArchive as archive,
  listItems as items,
  itemTexts as texts,
  contains,
  moveItem,
  patchField,
  fieldUse,
  patchOption,
  patchItem,
  patchProject as patch,
  setArchived,
  setFolder,
};
