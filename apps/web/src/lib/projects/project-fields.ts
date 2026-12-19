// A Project's custom fields (GitHub's "New field" and "Field settings"), read and written for
// /orgs|/users/:x/projects/:n/settings/fields/new and …/settings/fields/:id. The Project decides who
// may change them (projects-ops.ts: a writer's).
//
// A form changes one thing: the name, one option, one iteration. Each write reads the field, changes
// that one, and saves it only if nobody changed the field in between (FieldPatch.expectUpdatedAt), so
// an old tab or a colleague at the same moment can't drop an option, and with it the items' values.
// A refused form comes back with what was typed (FieldRefused).
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), the field and how many
// items use it, or the Project for a new one (1). A write: the number (1), the field (1), one PATCH
// or DELETE (1), then a redirect; a new field the number (1), one POST (1), and refused the Project (1).

import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  COLORS,
  CUSTOM_TYPES,
  FIELD_USE_COUNTED,
  MAX_OPTIONS,
  type CustomFieldType,
  type FieldIteration,
  type FieldOption,
  type FieldPatch,
  type FieldUse,
  type FieldVal,
  type FramedFieldUse,
  type OptionColor,
  type ProjectView,
} from "@githost/repo/projects";
import { formText } from "../form";
import type { Services } from "../services/request";
import { outcomeParam, OUTCOME_KEY } from "./moves";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";

/** GitHub's names for the kinds, and what each is for. */
export const KINDS: readonly {
  readonly type: CustomFieldType;
  readonly name: string;
  readonly hint: string;
}[] = [
  { type: "TEXT", name: "Text", hint: "A few words." },
  {
    type: "NUMBER",
    name: "Number",
    hint: "Points, hours, a cost. Views and charts can sum it.",
  },
  {
    type: "DATE",
    name: "Date",
    hint: "A day. A roadmap can place items by it.",
  },
  {
    type: "SINGLE_SELECT",
    name: "Single select",
    hint: "One of a list you write, such as a priority or a size.",
  },
  {
    type: "ITERATION",
    name: "Iteration",
    hint: "Sprints or cycles, one after another.",
  },
];

export const kindName = (type: string): string =>
  KINDS.find((k) => k.type === type)?.name ?? type;

export const isCustom = (f: FieldVal): boolean =>
  KINDS.some((k) => k.type === f.dataType);

export const COLOR_NAMES = COLORS.map((c) => ({
  color: c,
  name: c.slice(0, 1) + c.slice(1).toLowerCase(),
}));

export const fieldPath = (base: string, id: number): string =>
  `${base}/settings/fields/${String(id)}`;

/** `n` of something, in words. */
export const many = (n: number, one: string, more = one + "s"): string =>
  n === 1 ? `1 ${one}` : `${String(n)} ${more}`;

/** How many items have a value, as GET /fields/:id/use counts them: up to FIELD_USE_COUNTED, then "or more". */
export const used = (n: number, one: string, more = one + "s"): string =>
  n >= FIELD_USE_COUNTED
    ? `${FIELD_USE_COUNTED.toLocaleString("en-US")} or more ${more}`
    : many(n, one, more);

const DAY = 86_400_000;
const at = (day: string): number => Date.parse(day + "T00:00:00Z");
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** The day after an iteration's last. */
export const endOf = (i: { startDate: string; duration: number }): string =>
  dayOf(at(i.startDate) + i.duration * DAY);
const days = (from: string, to: string): number =>
  Math.round((at(to) - at(from)) / DAY);
const later = <T extends { readonly startDate: string }>(
  i: T,
  n: number,
): T => ({
  ...i,
  startDate: dayOf(at(i.startDate) + n * DAY),
});

/** A field's iterations by date, and the days between one's end and the next's start: GitHub's breaks. */
export function scheduled(iterations: readonly FieldIteration[]): {
  readonly iteration: FieldIteration;
  /** Days free before it; 0 for the first. */
  readonly breakBefore: number;
}[] {
  const sorted = [...iterations].sort((a, b) =>
    a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0,
  );
  return sorted.map((iteration, i) => {
    const before = sorted[i - 1];
    return {
      iteration,
      breakBefore:
        before === undefined
          ? 0
          : Math.max(0, days(endOf(before), iteration.startDate)),
    };
  });
}

export interface FieldPage {
  /** Null for a viewer who can't change the Project. */
  readonly read: FramedFieldUse | null;
  readonly base: string;
  readonly here: string;
}

export interface NewFieldPage {
  readonly view: ProjectView;
  readonly base: string;
  readonly here: string;
  /** The view it was asked from, where a new field goes back to with its column shown. */
  readonly back: string | undefined;
}

/** A form that was refused: why, and everything typed, for the page to give back. */
export interface FieldRefused {
  readonly status: 409 | 422;
  readonly text: string;
  readonly typed: FormData;
}

const FIELD = /^[1-9]\d{0,9}$/;

const failedWith = (e: unknown): HttpError => {
  if (!(e instanceof HttpError) || e.status >= 500) throw e;
  return e;
};

async function readUse(
  s: Services,
  projectId: number,
  fieldId: number,
): Promise<FramedFieldUse> {
  return onProject(s, "project field", (a) =>
    ProjectsClient.fieldUse(a, projectId, fieldId),
  );
}

/** A field's page; undefined when the route names no Project the viewer sees, or no field of its own. */
export async function fieldPage(
  s: Services,
  route: ProjectRoute,
  field: string,
): Promise<FieldPage | undefined> {
  if (!FIELD.test(field)) return undefined;
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const here = fieldPath(base, Number(field));
  try {
    const read = await readUse(s, found.id, Number(field));
    return isCustom(read.field) ? { read, base, here } : undefined;
  } catch (e) {
    const { status } = failedWith(e);
    if (status === 404) return undefined;
    if (status === 403) return { read: null, base, here };
    throw e;
  }
}

/** A view of this Project to go back to; anything else is no address to send someone to. */
const backOf = (base: string, v: string | null): string | undefined =>
  v !== null &&
  /^\/views\/[1-9]\d*(\?|$)/.test(v.slice(base.length)) &&
  v.startsWith(base)
    ? v
    : undefined;

export async function newFieldPage(
  s: Services,
  route: ProjectRoute,
  back: string | null,
): Promise<NewFieldPage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  try {
    const view = await onProject(s, "project", (a) =>
      ProjectsClient.get(a, found.id),
    );
    return {
      view,
      base,
      here: `${base}/settings/fields/new`,
      back: backOf(base, back),
    };
  } catch (e) {
    if (failedWith(e).status === 404) return undefined;
    throw e;
  }
}

/** A form's text, its ends trimmed and its line endings made `\n`. */
const text = (form: FormData, key: string): string =>
  formText(form, key).replace(/\r\n?/g, "\n").trim();

const colorOf = (v: string): OptionColor | undefined =>
  COLORS.find((c) => c === v);

const DAYS = /^[1-9]\d?$/;
const DATE = /^\d{4}-\d\d-\d\d$/;

/** Why a form can't be saved, for the person who typed it. */
class Refusal extends Error {}
const refuse = (why: string): never => {
  throw new Refusal(why);
};

const lengthOf = (form: FormData): number => {
  const n = text(form, "days");
  return DAYS.test(n) && Number(n) <= 98
    ? Number(n)
    : refuse("An iteration lasts from 1 to 98 days. Nothing was saved.");
};

const startOf = (form: FormData): string => {
  const d = text(form, "start");
  return DATE.test(d) && !Number.isNaN(at(d))
    ? d
    : refuse("Give the day it starts. Nothing was saved.");
};

/** The name typed, or a refusal. */
const named = (form: FormData, why: string): string => {
  const n = text(form, "name");
  return n === "" ? refuse(why) : n;
};

/** The options a new single select starts with, one a line, each with the next color. */
function optionLines(form: FormData): {
  id: null;
  name: string;
  color: OptionColor;
  description: string;
}[] {
  const names = text(form, "options")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (names.length === 0)
    refuse(
      "A single select needs at least one option. Write one on each line.",
    );
  if (names.length > MAX_OPTIONS)
    refuse(`A single select has ${String(MAX_OPTIONS)} options at most.`);
  return names.map((name, i) => ({
    id: null,
    name,
    color: COLORS[i % COLORS.length] ?? "GRAY",
    description: "",
  }));
}

/** A field made, then where to go: the view it was asked from with its column shown, or its own page. */
export async function newFieldWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | FieldRefused | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const form = await request.formData();
  const no = (why: string): FieldRefused => ({
    status: 422,
    text: why,
    typed: form,
  });
  const name = text(form, "name");
  const type = CUSTOM_TYPES.find((t) => t === text(form, "type"));
  if (name === "") return no("A field needs a name.");
  if (type === undefined) return no("Choose what kind of field it is.");
  try {
    const options = type === "SINGLE_SELECT" ? optionLines(form) : [];
    const iteration =
      type === "ITERATION"
        ? { startDate: startOf(form), duration: lengthOf(form), iterations: [] }
        : null;
    const { field } = await onProject(s, "project field create", (a) =>
      ProjectsClient.createField(a, found.id, {
        name,
        dataType: type,
        options,
        iteration,
      }),
    );
    const back = backOf(base, text(form, "back"));
    if (back === undefined)
      return `${fieldPath(base, field.fieldId)}?${new URLSearchParams({ done: `Added ${field.name}.` }).toString()}`;
    const to = new URL(back, "https://view.invalid");
    const shown = to.searchParams.get("fields");
    if (shown !== null && shown !== "none")
      to.searchParams.set("fields", `${shown},${String(field.fieldId)}`);
    to.searchParams.set(
      OUTCOME_KEY,
      outcomeParam({
        kind: "view",
        item: undefined,
        said:
          shown === null
            ? `Added ${field.name}.`
            : `Added ${field.name}, and its column is shown. Save the view to keep it there.`,
        undo: undefined,
      }),
    );
    return to.pathname + to.search;
  } catch (e) {
    if (e instanceof Refusal) return no(e.message);
    const { status, message } = failedWith(e);
    if (status === 404) return undefined;
    return no(
      status === 403
        ? "Only those who can change this Project can add a field."
        : `Nothing was added: ${message}.`,
    );
  }
}

interface Change {
  readonly patch: Partial<FieldPatch>;
  readonly said: string;
  /** What to show next: an element's id. */
  readonly at: string;
}

const NO_CHANGE: FieldPatch = {
  name: null,
  options: null,
  iteration: null,
  expectUpdatedAt: null,
};

/** One option added, changed, moved or deleted; the others as they are. */
function optionChange(op: string, field: FieldVal, form: FormData): Change {
  const had = field.options;
  const typed = (): Omit<FieldOption, "id"> => ({
    name: named(form, "An option needs a name. Nothing was saved."),
    color: colorOf(text(form, "color")) ?? "GRAY",
    description: text(form, "description"),
  });
  if (op === "option-add") {
    const o = typed();
    return {
      patch: { options: [...had, { id: null, ...o }] },
      said: `Added ${o.name}.`,
      at: "options",
    };
  }
  const id = text(form, "option");
  const i = had.findIndex((o) => o.id === id);
  const option =
    had[i] ?? refuse("That option isn't here now. Nothing was changed.");
  if (op === "option-save") {
    const o = typed();
    return {
      patch: { options: had.map((h) => (h.id === id ? { id, ...o } : h)) },
      said: `Saved ${o.name}.`,
      at: `option-${id}`,
    };
  }
  if (op === "option-delete")
    return {
      patch: { options: had.filter((h) => h.id !== id) },
      said: `Deleted ${option.name}.`,
      at: "options",
    };
  const j = op === "option-up" ? i - 1 : i + 1;
  const other = had[j];
  if (other === undefined) return refuse("It's at the end already.");
  return {
    patch: {
      options: had.map((h, k) => (k === i ? other : k === j ? option : h)),
    },
    said: `Moved ${option.name} ${op === "option-up" ? "up" : "down"}.`,
    at: `option-${id}`,
  };
}

/** One iteration added, changed or deleted, a break put in or taken out, or new ones' length. */
function iterationChange(op: string, field: FieldVal, form: FormData): Change {
  const now = field.iteration ?? refuse("This field has no iterations.");
  const list = scheduled(now.iterations).map((s) => s.iteration);
  const save = (
    iterations: readonly (Omit<FieldIteration, "id"> & { id: string | null })[],
    said: string,
    at = "iterations",
    duration = now.duration,
  ): Change => ({
    patch: {
      iteration: {
        startDate: iterations[0]?.startDate ?? dayOf(Date.now()),
        duration,
        iterations,
      },
    },
    said,
    at,
  });
  if (op === "length") {
    const n = lengthOf(form);
    return save(
      list,
      `New iterations last ${many(n, "day")}.`,
      "iterations",
      n,
    );
  }
  if (op === "iteration-add") {
    const last = list.at(-1);
    // The number after the highest an iteration has, so two never share a name.
    const n =
      Math.max(
        list.length,
        ...list.map((i) => Number(/(\d{1,6})$/.exec(i.title)?.[1] ?? 0)),
      ) + 1;
    const title = `Iteration ${String(n)}`;
    return save(
      [
        ...list,
        {
          id: null,
          title,
          startDate: last === undefined ? dayOf(Date.now()) : endOf(last),
          duration: now.duration,
        },
      ],
      `Added ${title}.`,
    );
  }
  const id = text(form, "iteration");
  const i = list.findIndex((x) => x.id === id);
  const it =
    list[i] ?? refuse("That iteration isn't here now. Nothing was changed.");
  if (op === "iteration-delete" && list.length === 1)
    return refuse(
      "A field keeps one iteration at least. Delete the field instead.",
    );
  if (op === "iteration-delete")
    return save(
      list.filter((x) => x.id !== id),
      `Deleted ${it.title}.`,
    );
  if (op === "break-add") {
    const n = lengthOf(form);
    return save(
      list.map((x, k) => (k < i ? x : later(x, n))),
      `${it.title} and what follows start ${many(n, "day")} later.`,
      `iteration-${id}`,
    );
  }
  if (op === "break-delete") {
    const n = scheduled(list)[i]?.breakBefore ?? 0;
    return save(
      list.map((x, k) => (k < i ? x : later(x, -n))),
      `The break is gone: ${it.title} and what follows start ${many(n, "day")} earlier.`,
      `iteration-${id}`,
    );
  }
  const changed: FieldIteration = {
    id,
    title: named(form, "An iteration needs a name. Nothing was saved."),
    startDate: startOf(form),
    duration: lengthOf(form),
  };
  const all = scheduled(list.map((x) => (x.id === id ? changed : x))).map(
    (x) => x.iteration,
  );
  all.forEach((x, k) => {
    const next = all[k + 1];
    if (
      next !== undefined &&
      (x.id === id || next.id === id) &&
      endOf(x) > next.startDate
    )
      refuse(
        `${x.title} would run into ${next.title}, which starts ${next.startDate}. Nothing was saved.`,
      );
  });
  return save(all, `Saved ${changed.title}.`, `iteration-${id}`);
}

const OPTION_OPS = new Set([
  "option-add",
  "option-save",
  "option-delete",
  "option-up",
  "option-down",
]);
const ITERATION_OPS = new Set([
  "length",
  "iteration-add",
  "iteration-save",
  "iteration-delete",
  "break-add",
  "break-delete",
]);

/** One of a field's forms done, then where to go; refused, with what was typed. */
export async function fieldWrite(
  s: Services,
  route: ProjectRoute,
  fieldId: string,
  request: Request,
): Promise<string | (FieldRefused & { readonly page: FieldPage }) | undefined> {
  if (!FIELD.test(fieldId)) return undefined;
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const id = Number(fieldId);
  const base = projectBase(route, found.number);
  const here = fieldPath(base, id);
  const form = await request.formData();
  const op = text(form, "op");
  let read: FramedFieldUse | undefined;
  try {
    const now = (read = await readUse(s, found.id, id));
    if (!isCustom(now.field)) return undefined;
    if (op === "delete") {
      await onProject(s, "project field delete", (a) =>
        ProjectsClient.deleteField(a, found.id, id),
      );
      return `${base}/settings?${new URLSearchParams({ done: `Deleted the field ${now.field.name}.` }).toString()}#fields`;
    }
    const name = text(form, "name");
    const change: Change = OPTION_OPS.has(op)
      ? optionChange(op, now.field, form)
      : ITERATION_OPS.has(op)
        ? iterationChange(op, now.field, form)
        : op === "rename"
          ? {
              patch: {
                name: named(form, "A field needs a name. Nothing was saved."),
              },
              said: `It's called ${name} now.`,
              at: "",
            }
          : refuse("Nothing was changed.");
    await onProject(s, "project field patch", (a) =>
      ProjectsClient.patchField(a, found.id, id, {
        ...NO_CHANGE,
        ...change.patch,
        expectUpdatedAt: now.field.updatedAt,
      }),
    );
    return `${here}?${new URLSearchParams({ done: change.said }).toString()}${change.at === "" ? "" : "#" + change.at}`;
  } catch (e) {
    const page: FieldPage = { read: read ?? null, base, here };
    if (e instanceof Refusal)
      return { status: 422, text: e.message, typed: form, page };
    const { status, message } = failedWith(e);
    if (status === 404) return undefined;
    return {
      status: status === 409 ? 409 : 422,
      text:
        status === 409
          ? "Someone else changed this field at the same moment. Nothing of yours was saved: send it again."
          : status === 403
            ? "Only those who can change this Project can change its fields."
            : `Nothing was changed: ${message}.`,
      typed: form,
      page,
    };
  }
}

export type { FieldUse };
