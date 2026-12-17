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
// - `op=add`: a draft by its title, then its column's and lane's values (a second PATCH, without
//   `expect`: nobody else has seen it yet).
// - `op=field`: a date field by its name, as a roadmap with none offers it.
//
// A 409 (someone changed the item since the page was drawn) changes nothing, and says what the item
// is now; the redirect's page draws it as it is.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), then one write (1); for
// `op=set` the fields and the write (2); for `op=add` the draft and its values (2); for `op=field`
// the field (1). The page the redirect lands on is a request of its own.

import { HttpError } from "@githost/lib/http-error";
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
  valueOfKey,
  writeFormOf,
  type AddForm,
  type FieldForm,
  type KeySet,
  type MoveForm,
  type Outcome,
  type SetForm,
} from "./moves";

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

/** Someone changed the item since the page was drawn (the flash's title says so): nothing changed, and how it is now. */
function conflictSaid(
  now: FramedItem,
  verb: "moved" | "changed",
  ids: readonly number[],
): string {
  const fields = fieldsOf(now.fields);
  const shown = ids.filter((id) => fields.has(id));
  const is =
    shown.length === 0
      ? " The view shows it as it is now."
      : ` Its ${holds(now.item, fields, shown, "is")} now.`;
  return `“${itemTitle(now.item)}” wasn't ${verb}.${is}`;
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
  if ("conflict" in w)
    return {
      kind: "conflict",
      item: form.item,
      said: conflictSaid(w.conflict, "moved", ids),
      undo: undefined,
    };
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
  if ("conflict" in w)
    return {
      kind: "conflict",
      item: form.item,
      said: conflictSaid(w.conflict, "changed", ids),
      undo: undefined,
    };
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
  const made = await onProject(s, "project draft add", (a) =>
    ProjectsClient.addDraft(a, projectId, { title: form.what.draft, body: "" }),
  );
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

/** A date field, made: the roadmap uses it from the next read, so it says what to do next. */
async function newField(
  s: Services,
  projectId: number,
  form: FieldForm,
): Promise<Outcome> {
  await onProject(s, "project field create", (a) =>
    ProjectsClient.createField(a, projectId, {
      name: form.name,
      dataType: "DATE",
      options: [],
      iteration: null,
    }),
  );
  return {
    kind: "added",
    item: undefined,
    said: `Added the date field “${form.name}”. Give an item a date on its row.`,
    undo: undefined,
  };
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
              ? await newField(s, found.id, form)
              : await add(s, found.id, form);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    outcome = refusedBy(e);
  }
  // Back to the view as it was asked for, its overrides kept (a cell's Load more isn't: the board
  // is drawn again from its first pages).
  const back = viewHref(url).with({});
  const q = new URLSearchParams({
    [OUTCOME_KEY]: outcomeParam(outcome),
  }).toString();
  return back + (back.includes("?") ? "&" : "?") + q;
}
