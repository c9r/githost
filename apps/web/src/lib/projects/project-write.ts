// A Project view's writes (program projects/design/projects-ux/VIEWS.md, "Writes"): forms posting
// to the view's own route, one op each, then a redirect (303) back to the view with the outcome in
// its address (lib/projects/moves.ts), so a reload never posts again and the view is drawn from a
// fresh read.
//
// - `op=move`: the item's place (after an item, or the top) and, across columns or lanes, their
//   values, in one PATCH with `expect`. Its answer's `before` is Undo, carried in the address and
//   then in Undo's form: nothing is kept on the server.
// - `op=set`: N field values in one PATCH with one `expect`, each read by its field's kind, so the
//   Project's fields are read first.
// - `op=add`: an issue or pull request it names (`owner/repo#12`, or its address; the directory finds
//   the repository first), else a draft by its title; then its column's and lane's values (a second PATCH, without
//   `expect`: nobody else has seen it yet).
// - `op=field`: a date field by its name, as a roadmap with none offers it.
// - `op=add-batch`: GitHub's "Add item from repository", several of one repository's at once: the
//   repository from the directory (1), then the Project's batch (1), whatever the count.
// - `op=archive` and `op=restore`: the items it names, in one write; Undo of an archive is a restore.
// - `op=view-*`: the view's own writes (viewWrite), through the Project's views (GitHub's
//   createProjectV2View and updateProjectV2View): New view, Save, Save as a new view and Duplicate,
//   Rename, Delete. Each lands on the view it made or kept, as saved, so a reload shows it.
//
// A 409 (someone changed the item since the page was drawn) changes nothing, and says what the item
// is now; the redirect's page draws it as it is.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then one write (1); for
// `op=set` the fields and the write (2); for `op=add` the draft and its values (2), or the repository, the item and its values (3); for `op=field`
// the field (1); for `op=archive` and `op=restore` the write (1), whatever the count; for a view's write at most 3 (the view, then a create and its settings, or a delete
// and the views left). The page the redirect lands on is a request of its own.

import { HttpError } from "@githost/lib/http-error";
import { repoByName } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import type {
  ChangedItem,
  FieldVal,
  FramedItem,
  ItemPatch,
  ItemVal,
  ValueSet,
} from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { viewHref } from "./view-href";
import {
  itemTitle,
  keyName,
  keyOfValue,
  keyOn,
  OUTCOME_KEY,
  outcomeParam,
  isViewForm,
  valueOfKey,
  writeFormOf,
  type AddBatchForm,
  type AddForm,
  type ArchiveForm,
  type ColumnForm,
  type FieldForm,
  type KeySet,
  type MoveForm,
  type Outcome,
  type SetForm,
  type ViewForm,
} from "./moves";
import type {
  ViewCreate,
  ViewLayout,
  ViewPatch,
  ViewVal,
} from "@githost/repo/projects";
import type { ViewHref } from "./view-href";

/** A form's values as the PATCH sets them; a reason for one no Project write sets. */
function valueSets(
  values: readonly KeySet[],
): { readonly sets: ValueSet[] } | { readonly bad: string } {
  const sets: ValueSet[] = [];
  for (const k of values) {
    const value = valueOfKey(k.key);
    if (value === undefined)
      return { bad: "that value comes from the issue itself: change it there" };
    sets.push({ fieldId: k.fieldId, value });
  }
  return { sets };
}

const patchOf = (
  sets: readonly ValueSet[],
  position: ItemPatch["position"],
  expect: number | undefined,
): ItemPatch => ({
  values: sets,
  named: [],
  archived: null,
  draft: null,
  position,
  expect: expect ?? null,
});

const fieldsOf = (fields: readonly FieldVal[]): ReadonlyMap<number, FieldVal> =>
  new Map(fields.map((f) => [f.fieldId, f]));

/** "Status to Done, Priority to High" (`to`), or "Status is Done, Priority is High" (`is`): the values an item holds now. */
function holds(
  item: ItemVal,
  fields: ReadonlyMap<number, FieldVal>,
  ids: readonly number[],
  verb: "to" | "is",
): string {
  return ids
    .map((fieldId) => {
      const f = fields.get(fieldId);
      return `${f?.name ?? "a field"} ${verb} ${keyName(f, keyOn(item, fieldId))}`;
    })
    .join(", ");
}

/** Where a move left the item, as the outcome says it. */
function movedSaid(form: MoveForm, now: FramedItem): string {
  const fields = fieldsOf(now.fields);
  const title = `“${itemTitle(now.item)}”`;
  const field = form.field === undefined ? undefined : fields.get(form.field);
  const column =
    field === undefined
      ? undefined
      : keyName(field, keyOn(now.item, field.fieldId));
  if (form.undo)
    return `Put ${title} back${column === undefined ? "" : ` in ${column}`}.`;
  const crossed = form.values.some((v) => v.fieldId === form.field);
  const others = form.values
    .filter((v) => v.fieldId !== form.field)
    .map((v) => v.fieldId);
  const of = column === undefined ? "" : ` of ${column}`;
  const where =
    crossed && column !== undefined
      ? form.place?.at === "top"
        ? `to the top of ${column}`
        : `to ${column}`
      : form.place?.at === "top"
        ? `to the top${of}`
        : form.place?.at === "bottom"
          ? `to the bottom${of}`
          : column === undefined
            ? ""
            : `within ${column}`;
  const set =
    others.length === 0
      ? ""
      : ` and set ${holds(now.item, fields, others, "to")}`;
  return `Moved ${title}${where === "" ? "" : " " + where}${set}.`;
}

/**
 * The item changed since the page was drawn (the flash's title says so): this write changed nothing,
 * and how the item is now. Sent again after a lost answer, the first try may be what changed it, so
 * it doesn't say it was someone else, or that nothing happened.
 */
function conflictOf(
  now: FramedItem,
  form: MoveForm | SetForm,
  verb: "moved" | "changed",
  ids: readonly number[],
): Outcome {
  const fields = fieldsOf(now.fields);
  const shown = ids.filter((id) => fields.has(id));
  const is =
    shown.length === 0
      ? "The view shows it as it is now."
      : `Its ${holds(now.item, fields, shown, "is")} now.`;
  const title = `“${itemTitle(now.item)}”`;
  return {
    kind: form.again ? "stood" : "conflict",
    item: form.item,
    said: form.again
      ? `${title} was changed by your first try, or by someone else. ${is}`
      : `${title} wasn't ${verb}. ${is}`,
    undo: undefined,
  };
}

async function move(
  s: Services,
  projectId: number,
  form: MoveForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`The item wasn't moved: ${v.bad}.`);
  const position =
    form.place === undefined
      ? null
      : { after: form.place.at === "top" ? null : form.place.after };
  const w = await onProject(s, "project item move", (a) =>
    ProjectsClient.patchItem(
      a,
      projectId,
      form.item,
      patchOf(v.sets, position, form.expect),
    ),
  );
  const ids = [
    ...new Set([
      ...(form.field === undefined ? [] : [form.field]),
      ...form.values.map((x) => x.fieldId),
    ]),
  ];
  if ("conflict" in w) return conflictOf(w.conflict, form, "moved", ids);
  return {
    kind: "moved",
    item: form.item,
    said: movedSaid(form, w.changed),
    undo: form.undo ? undefined : undoOf(w.changed),
  };
}

/** What Undo posts: the place and values the item had, and its time now as Undo's `expect`. */
const undoOf = (c: ChangedItem): Outcome["undo"] => ({
  after: c.before.after,
  expect: c.item.updatedAt,
  values: c.before.values.map((b) => ({
    fieldId: b.fieldId,
    key: keyOfValue(b.value),
  })),
});

/**
 * An `op=set` value as the PATCH sets it, read by its field's kind; a reason for one no Project
 * write sets, or that isn't its kind.
 */
function setOf(
  f: FieldVal | undefined,
  raw: string | null,
): ValueSet["value"] | { readonly bad: string } {
  if (f === undefined) return { bad: "that field isn't in this Project" };
  if (raw === null)
    return CUSTOM.has(f.dataType)
      ? null
      : { bad: `${f.name} comes from the issue itself` };
  switch (f.dataType) {
    case "TEXT":
      return { text: raw };
    case "NUMBER": {
      const n = Number(raw);
      return Number.isFinite(n)
        ? { number: n }
        : { bad: `${f.name} takes a number` };
    }
    case "DATE":
      return /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? { date: raw }
        : { bad: `${f.name} takes a date, YYYY-MM-DD` };
    case "SINGLE_SELECT":
      return { optionId: raw };
    case "ITERATION":
      return { iterationId: raw };
    default:
      return { bad: `${f.name} comes from the issue itself` };
  }
}

const CUSTOM: ReadonlySet<FieldVal["dataType"]> = new Set([
  "TEXT",
  "NUMBER",
  "DATE",
  "SINGLE_SELECT",
  "ITERATION",
]);

async function set(
  s: Services,
  projectId: number,
  form: SetForm,
): Promise<Outcome> {
  // A value's kind is its field's: the fields first (a number and text look alike in a form).
  const { fields: all } = await onProject(s, "project fields", (a) =>
    ProjectsClient.fields(a, projectId),
  );
  const byId = fieldsOf(all);
  const sets: ValueSet[] = [];
  for (const x of form.values) {
    const value = setOf(byId.get(x.fieldId), x.raw);
    if (value !== null && "bad" in value)
      return refused(`The item wasn't changed: ${value.bad}.`);
    sets.push({ fieldId: x.fieldId, value });
  }
  const w = await onProject(s, "project item set", (a) =>
    ProjectsClient.patchItem(
      a,
      projectId,
      form.item,
      patchOf(sets, null, form.expect),
    ),
  );
  const ids = form.values.map((x) => x.fieldId);
  if ("conflict" in w) return conflictOf(w.conflict, form, "changed", ids);
  const now = w.changed;
  const cleared = form.values.every((x) => x.raw === null);
  const names = ids.map((id) => byId.get(id)?.name ?? "a field").join(" and ");
  return {
    kind: "set",
    item: form.item,
    said: cleared
      ? `Cleared ${names} on “${itemTitle(now.item)}”.`
      : `Set ${holds(now.item, fieldsOf(now.fields), ids, "to")} on “${itemTitle(now.item)}”.`,
    undo: undefined,
  };
}

async function add(
  s: Services,
  projectId: number,
  form: AddForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`Nothing was added: ${v.bad}.`);
  const what = form.what;
  let made: Awaited<ReturnType<typeof ProjectsClient.addDraft>>;
  if ("ref" in what) {
    // An issue or pull request it names: its repository from the directory, then the Project adds it
    // (and answers 404 for one the viewer can't read).
    const { owner, repo, number } = what.ref;
    s.budget.spend("directory repo by name");
    const found = await repoByName(await s.directory(), owner, repo);
    if (found === undefined)
      return refused(
        `Nothing was added: there's no repository ${owner}/${repo} you can see.`,
      );
    try {
      made = await onProject(s, "project item add", (a) =>
        ProjectsClient.addItem(a, projectId, {
          repoId: found.id,
          owner: found.owner,
          repo: found.name,
          number,
        }),
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
      return refused(
        `Nothing was added: there's no issue or pull request ${owner}/${repo}#${String(number)} you can see.`,
      );
    }
  } else {
    made = await onProject(s, "project draft add", (a) =>
      ProjectsClient.addDraft(a, projectId, { title: what.draft, body: "" }),
    );
  }
  const title = `“${itemTitle(made.item)}”`;
  const itemId = made.item.itemId;
  if (v.sets.length === 0)
    return {
      kind: "added",
      item: itemId,
      said: `Added ${title}.`,
      undo: undefined,
    };
  try {
    const w = await onProject(s, "project draft values", (a) =>
      ProjectsClient.patchItem(
        a,
        projectId,
        itemId,
        patchOf(v.sets, null, undefined),
      ),
    );
    const now = ProjectsClient.changed(w);
    const fields = fieldsOf(now.fields);
    const field = form.field === undefined ? undefined : fields.get(form.field);
    const to =
      field === undefined
        ? ""
        : ` to ${keyName(field, keyOn(now.item, field.fieldId))}`;
    return {
      kind: "added",
      item: itemId,
      said: `Added ${title}${to}.`,
      undo: undefined,
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return {
      kind: "refused",
      item: itemId,
      said: `Added ${title}, but its values weren't set: ${e.message}.`,
      undo: undefined,
    };
  }
}

/** A roadmap's date fields, made: it uses them from the next read, so it says what to do next. */
async function newFields(
  s: Services,
  projectId: number,
  form: FieldForm,
): Promise<Outcome> {
  const made: string[] = [];
  // One after the other (two at most), so they're in the order the form names them.
  for (const name of form.names) {
    try {
      await onProject(s, "project field create", (a) =>
        ProjectsClient.createField(a, projectId, {
          name,
          dataType: "DATE",
          options: [],
          iteration: null,
        }),
      );
    } catch (e) {
      const first = made[0];
      if (first === undefined || !(e instanceof HttpError) || e.status >= 500)
        throw e;
      return refused(
        `Added the date field “${first}”, but not “${name}”: ${e.message.replace(/\.$/, "")}.`,
      );
    }
    made.push(name);
  }
  const names = made.map((n) => `“${n}”`).join(" and ");
  return {
    kind: "added",
    item: undefined,
    said:
      made.length === 1
        ? `Added the date field ${names}. Give an item a date on its row.`
        : `Added the date fields ${names}. Give an item its dates on its row.`,
    undo: undefined,
  };
}

/** What an archive or a restore did, by the items it changed: the one by its title, several by count. */
export function archivedSaid(
  op: ArchiveForm["op"],
  items: readonly ItemVal[],
): string {
  const [one] = items;
  const what =
    items.length === 1 && one !== undefined
      ? `“${itemTitle(one)}”`
      : `${items.length} items`;
  return `${op === "archive" ? "Archived" : "Restored"} ${what}.`;
}

/** Said when an archive or a restore changed nothing: each item was so already, or is gone. */
export const archivedNone = (form: ArchiveForm): string => {
  const one = form.items.length === 1;
  const it = one ? "that item is" : "those items are";
  return `Nothing changed: ${it} ${form.op === "archive" ? "archived" : "restored"} already, or gone.`;
};

async function archive(
  s: Services,
  projectId: number,
  form: ArchiveForm,
): Promise<Outcome> {
  const { items } = await onProject(s, "project archive", (a) =>
    ProjectsClient.setArchived(a, projectId, {
      items: form.items,
      archived: form.op === "archive",
    }),
  );
  if (items.length === 0) return refused(archivedNone(form));
  const said = archivedSaid(form.op, items);
  return form.op === "archive"
    ? {
        kind: "archived",
        item: undefined,
        said,
        undo: undefined,
        archived: items.map((i) => i.itemId),
      }
    : {
        kind: "restored",
        item: items.length === 1 ? items[0]?.itemId : undefined,
        said,
        undo: undefined,
      };
}

/** "3 items", "1 item". */
const items = (n: number): string =>
  `${String(n)} ${n === 1 ? "item" : "items"}`;

/**
 * GitHub's "Add selected items": the repository from the directory, then the Project adds them all
 * in one write (POST /items/batch), each with the column's or group's values it was opened from.
 */
async function addBatch(
  s: Services,
  projectId: number,
  form: AddBatchForm,
): Promise<Outcome> {
  const v = valueSets(form.values);
  if ("bad" in v) return refused(`Nothing was added: ${v.bad}.`);
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), form.owner, form.repo);
  if (found === undefined)
    // Said as projects-api says an item it can't read, so a private repository's name tells
    // nobody it exists.
    return refused(
      `Nothing was added: ${items(form.numbers.length)} couldn't be found, or you can't read ${form.numbers.length === 1 ? "it" : "them"}.`,
    );
  const done = await onProject(s, "project items add", (a) =>
    ProjectsClient.addItems(a, projectId, {
      repoId: found.id,
      owner: found.owner,
      repo: found.name,
      numbers: form.numbers,
      values: v.sets,
    }),
  );
  const parts = [
    done.added.length > 0 ? `Added ${items(done.added.length)}.` : "",
    done.already.length > 0
      ? `${items(done.already.length)} ${done.already.length === 1 ? "was" : "were"} here already.`
      : "",
    done.unreadable.length > 0
      ? `${items(done.unreadable.length)} couldn't be found, or you can't read ${done.unreadable.length === 1 ? "it" : "them"}.`
      : "",
  ].filter((x) => x !== "");
  return {
    kind: done.added.length > 0 ? "added" : "refused",
    // The first one added is marked, and the view brings it into sight: on a long board the
    // column it went to may be far from where the page opens.
    item: done.added[0]?.itemId,
    said:
      done.added.length > 0
        ? parts.join(" ")
        : `Nothing was added: ${parts.join(" ")}`,
    undo: undefined,
  };
}

/** What a delete took, and what it left: an issue is where it was, a draft is nowhere. */
export function deletedSaid(item: ItemVal): string {
  const c = item.content;
  if (c.type === "DraftIssue") return `Deleted the draft “${itemTitle(item)}”.`;
  if (c.type === "Redacted")
    return "Deleted a redacted item from this project. It’s still in its repository.";
  const what = c.type === "PullRequest" ? "pull request" : "issue";
  return `Deleted “${itemTitle(item)}” from this project. The ${what} is still in ${c.facts.owner}/${c.facts.repo}.`;
}

/** One item deleted, and what it was, from the delete's own answer (1 subrequest). */
export async function deleteFromProject(
  s: Services,
  projectId: number,
  itemId: number,
): Promise<string> {
  const { item } = await onProject(s, "project item delete", (a) =>
    ProjectsClient.deleteItem(a, projectId, itemId),
  );
  return deletedSaid(item);
}

const refused = (said: string): Outcome => ({
  kind: "refused",
  item: undefined,
  said,
  undo: undefined,
});

/** A refusal from the Project, said for the person. */
function refusedBy(e: HttpError): Outcome {
  if (e.status === 403 || e.status === 401)
    return refused("You can't change items in this Project.");
  if (e.status === 404)
    return refused(
      "That item isn't in this Project now. The board shows it as it is.",
    );
  return refused(`Nothing changed: ${e.message.replace(/\.$/, "")}.`);
}

const PATCH_NONE: ViewPatch = {
  name: null,
  layout: null,
  filter: null,
  visibleFields: null,
  sortBy: null,
  groupBy: null,
  verticalGroupBy: null,
  sliceBy: null,
  fieldSums: null,
  roadmap: null,
  columns: null,
  after: null,
};

/** The address's unsaved changes as a PATCH of the saved view `v` (Save). */
function changesOf(href: ViewHref, v: ViewVal): ViewPatch {
  const o = href.overrides;
  const layout = o.layout ?? null;
  const roadmapChanged =
    o.zoom !== undefined ||
    o.startField !== undefined ||
    o.targetField !== undefined ||
    o.markers !== undefined;
  return {
    ...PATCH_NONE,
    layout,
    // "" clears a filter; an address without one leaves it.
    filter: o.filter ?? null,
    // A roadmap shows no fields (GitHub refuses them for one).
    visibleFields:
      (layout ?? v.layout) === "roadmap" ? null : (o.visibleFields ?? null),
    sortBy: o.sortBy ?? null,
    groupBy: o.groupBy ?? null,
    verticalGroupBy:
      o.verticalGroupBy !== undefined && o.verticalGroupBy.length > 0
        ? o.verticalGroupBy
        : null,
    sliceBy: o.sliceBy === undefined ? null : { field: o.sliceBy },
    fieldSums: o.fieldSums ?? null,
    roadmap: roadmapChanged
      ? {
          zoom: o.zoom ?? v.roadmap.zoom,
          startField: o.startField ?? v.roadmap.startField,
          targetField: o.targetField ?? v.roadmap.targetField,
          markers: o.markers ?? v.roadmap.markers,
        }
      : null,
  };
}

/** A new view like `v`, with the address's changes if `changes`: what POST /views takes. */
function copyOf(
  v: ViewVal,
  name: string,
  href: ViewHref | undefined,
): ViewCreate {
  const p = href === undefined ? PATCH_NONE : changesOf(href, v);
  const layout: ViewLayout = p.layout ?? v.layout;
  const filter =
    p.filter === null ? v.filter : p.filter === "" ? null : p.filter;
  return {
    name,
    layout,
    filter,
    // A roadmap shows no fields (GitHub refuses them for one); a table or board made from a
    // roadmap gets its layout's own.
    visibleFields:
      layout === "roadmap"
        ? null
        : (p.visibleFields ??
          (v.layout === "roadmap" ? null : v.visibleFields)),
    sortBy: p.sortBy ?? v.sortBy,
    groupBy: p.groupBy ?? v.groupBy,
    verticalGroupBy: p.verticalGroupBy ?? v.verticalGroupBy,
    sliceBy: p.sliceBy === null ? v.sliceBy : p.sliceBy.field,
    fieldSums: p.fieldSums ?? v.fieldSums,
    roadmap: p.roadmap ?? v.roadmap,
    columns: v.columns,
  };
}

/** What a column's write did. */
function columnSaid(name: string, set: ColumnForm["set"]): string {
  if ("hidden" in set)
    return set.hidden
      ? `Hid the column “${name}”. Its items are as they were, and Show brings it back, after the last column.`
      : `“${name}” shows again.`;
  return set.limit === null
    ? `“${name}” has no limit now.`
    : `“${name}” has a limit of ${set.limit}.`;
}

/** A view's write, made: where it lands (a view's path), and what it says there. */
async function viewWrite(
  s: Services,
  projectId: number,
  projectPath: string,
  n: number,
  href: ViewHref,
  form: ViewForm,
): Promise<{ readonly to: string; readonly outcome: Outcome }> {
  const at = (number: number): string =>
    projectPath + "/views/" + String(number);
  const said = (to: string, words: string) => ({
    to,
    outcome: {
      kind: "view" as const,
      item: undefined,
      said: words,
      undo: undefined,
    },
  });
  if (form.op === "view-new") {
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, projectId),
    );
    // GitHub's name for a new view: "View <n>", n one past the views there are.
    const name = "View " + String(views.length + 1);
    const { view } = await onProject(s, "project view create", (a) =>
      ProjectsClient.createView(a, projectId, {
        name,
        layout: form.layout,
        filter: null,
        visibleFields: null,
        sortBy: [],
        groupBy: [],
        verticalGroupBy: [],
        sliceBy: null,
        fieldSums: null,
        roadmap: null,
        columns: null,
      }),
    );
    return said(
      at(view.number),
      `Made “${view.name}”. Rename it from its tab’s menu.`,
    );
  }
  if (form.op === "view-rename") {
    const { view } = await onProject(s, "project view rename", (a) =>
      ProjectsClient.patchView(a, projectId, n, {
        ...PATCH_NONE,
        name: form.name,
      }),
    );
    return said(href.with({}), `Renamed the view “${view.name}”.`);
  }
  if (form.op === "view-move") {
    // Saved at once, as GitHub's: the order is the Project's, not an unsaved change of this view.
    const { view } = await onProject(s, "project view move", (a) =>
      ProjectsClient.patchView(a, projectId, form.view, {
        ...PATCH_NONE,
        after: { viewNumber: form.after },
      }),
    );
    return said(href.with({}), `Moved the view “${view.name}”.`);
  }
  if (form.op === "view-delete") {
    const { view } = await onProject(s, "project view delete", (a) =>
      ProjectsClient.deleteView(a, projectId, n),
    );
    const { views } = await onProject(s, "project views", (a) =>
      ProjectsClient.views(a, projectId),
    );
    const first = [...views].sort((a, b) => a.position - b.position)[0];
    return said(
      first === undefined ? projectPath : at(first.number),
      `Deleted the view “${view.name}”. Its items are as they were.`,
    );
  }
  if (form.op === "view-column") {
    await onProject(s, "project column", (a) =>
      ProjectsClient.patchColumn(a, projectId, n, {
        key: form.key,
        limit: "limit" in form.set ? form.set.limit : undefined,
        hidden: "hidden" in form.set ? form.set.hidden : undefined,
      }),
    );
    return said(href.with({}), columnSaid(form.name, form.set));
  }
  if (form.op === "view-option") {
    await onProject(s, "project option", (a) =>
      ProjectsClient.patchOption(a, projectId, form.fieldId, {
        id: form.key,
        name: form.name,
        color: form.color,
        description: form.description,
      }),
    );
    return said(href.with({}), `Saved the column “${form.name}”.`);
  }
  const { view: v } = await onProject(s, "project view", (a) =>
    ProjectsClient.view(a, projectId, n),
  );
  if (form.op === "view-save") {
    const { view } = await onProject(s, "project view save", (a) =>
      ProjectsClient.patchView(a, projectId, n, changesOf(href, v)),
    );
    return said(href.saved(), `Saved your changes to “${view.name}”.`);
  }
  const copy = copyOf(v, form.name, form.changes ? href : undefined);
  const { view: made } = await onProject(s, "project view create", (a) =>
    ProjectsClient.createView(a, projectId, copy),
  );
  const at0 = href.overrides.at;
  const to = at(made.number) + (at0 === undefined ? "" : "?at=" + at0);
  return said(
    to,
    `Made “${made.name}”${form.changes ? ", with your changes" : `, a copy of “${v.name}”`}.`,
  );
}

/**
 * A view's write, made: where to send the person next (the view, its outcome in the address);
 * undefined when the route names no Project (or one the viewer can't see).
 */
export async function projectWrite(
  s: Services,
  route: ProjectRoute,
  url: URL,
  request: Request,
): Promise<string | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const form = writeFormOf(
    await request.formData().catch(() => new FormData()),
  );
  const href = viewHref(url);
  const viewNumber = /\/views\/([1-9]\d{0,9})$/.exec(href.base)?.[1];
  if (!("bad" in form) && isViewForm(form) && viewNumber !== undefined) {
    const projectPath = href.base.replace(/\/views\/[^/]+$/, "");
    let landed: { readonly to: string; readonly outcome: Outcome };
    try {
      landed = await viewWrite(
        s,
        found.id,
        projectPath,
        Number(viewNumber),
        href,
        form,
      );
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      landed = {
        to: href.with({}),
        outcome:
          e.status === 403 || e.status === 401
            ? refused("You can't change this Project's views.")
            : refused(`Nothing changed: ${e.message.replace(/\.$/, "")}.`),
      };
    }
    return withOutcome(landed.to, landed.outcome);
  }
  let outcome: Outcome;
  try {
    outcome =
      "bad" in form
        ? refused(`Nothing changed: ${form.bad}.`)
        : form.op === "move"
          ? await move(s, found.id, form)
          : form.op === "set"
            ? await set(s, found.id, form)
            : form.op === "field"
              ? await newFields(s, found.id, form)
              : form.op === "add"
                ? await add(s, found.id, form)
                : form.op === "add-batch"
                  ? await addBatch(s, found.id, form)
                  : form.op === "archive" || form.op === "restore"
                    ? await archive(s, found.id, form)
                    : form.op === "delete"
                      ? {
                          kind: "deleted",
                          item: undefined,
                          said: await deleteFromProject(s, found.id, form.item),
                          undo: undefined,
                        }
                      : refused("Nothing changed: the form names no view.");
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    outcome = refusedBy(e);
  }
  // Back to the view as it was asked for, its overrides kept (a cell's Load more isn't: the board
  // is drawn again from its first pages).
  return withOutcome(href.with({}), outcome);
}

/** `to`, with the outcome in its address for the page to say. */
function withOutcome(to: string, outcome: Outcome): string {
  const q = new URLSearchParams({
    [OUTCOME_KEY]: outcomeParam(outcome),
  }).toString();
  return to + (to.includes("?") ? "&" : "?") + q;
}
