// Saving a file board's views: the Project's own view ops (lib/projects/moves.ts ViewForm), each one
// change to the project's views.yaml, a commit by its author. The file names fields as a person
// writes them (`group: assignee`, `sort: -due, title`), so a save writes names, never ids; and it
// changes only the keys the address changes, so whatever else the entry holds stays as it was.

import type { SavedView, ViewOp } from "@githost/repo/record-views-file";
import { FILE_FIELD } from "@githost/repo/record";
import type { FieldVal, RoadmapMarker, ViewTab } from "@githost/repo/projects";
import type { ViewForm } from "./moves";
import type { ViewOverrides } from "./view-href";

type Settings = Omit<SavedView, "slug" | "name">;

/** The fixed fields as views.yaml names them; a number field goes by its own key. */
const NAMES: ReadonlyMap<number, string> = new Map([
  [FILE_FIELD.title, "title"],
  [FILE_FIELD.status, "state"],
  [FILE_FIELD.assignees, "assignee"],
  [FILE_FIELD.labels, "label"],
  [FILE_FIELD.project, "project"],
  [FILE_FIELD.parent, "parent"],
  [FILE_FIELD.subIssues, "progress"],
  [FILE_FIELD.start, "start"],
  [FILE_FIELD.due, "due"],
]);

/** A view's settings with the address's changes in them, as views.yaml writes them. */
export function settingsWith(
  saved: SavedView,
  o: ViewOverrides,
  fields: readonly FieldVal[],
): Settings {
  const nameOf = (id: number): string[] => {
    const name = NAMES.get(id) ?? fields.find((f) => f.fieldId === id)?.name;
    return name === undefined ? [] : [name];
  };
  const markerOf = (m: RoadmapMarker): string[] =>
    m.kind === "milestone" ? ["milestone"] : nameOf(m.fieldId);
  const out: Settings = settingsOf(saved);
  /** Sets a key, or takes it out where the view goes back to the default. */
  const put = <K extends keyof Settings>(
    key: K,
    value: Settings[K] | undefined,
  ): void => {
    if (value === undefined) delete out[key];
    else out[key] = value;
  };
  if (o.layout !== undefined) out.layout = o.layout;
  if (o.filter !== undefined) out.query = o.filter;
  if (o.visibleFields !== undefined) {
    const shown = o.visibleFields
      .filter((id) => id !== FILE_FIELD.title)
      .flatMap(nameOf);
    put("fields", shown.length === 0 ? undefined : shown);
    // The fields shown say what's hidden too: an old `hide` would take one back out.
    put("hide", undefined);
  }
  if (o.sortBy !== undefined)
    put(
      "sort",
      o.sortBy
        .flatMap((s) =>
          nameOf(s.fieldId).map((n) => (s.direction === "desc" ? "-" : "") + n),
        )
        .join(", ") || undefined,
    );
  if (o.groupBy !== undefined) put("group", o.groupBy.flatMap(nameOf)[0]);
  if (o.verticalGroupBy !== undefined)
    put(
      "columns",
      o.verticalGroupBy
        .filter((id) => id !== FILE_FIELD.status)
        .flatMap(nameOf)[0],
    );
  if (o.sliceBy !== undefined)
    put("slice", o.sliceBy === null ? undefined : nameOf(o.sliceBy)[0]);
  if (o.fieldSums !== undefined)
    out.sums = [
      ...(o.fieldSums.count ? ["count"] : []),
      ...o.fieldSums.fields.flatMap(nameOf),
    ];
  if (o.zoom !== undefined) out.zoom = o.zoom;
  if (o.startField !== undefined) put("start", nameOf(o.startField)[0]);
  if (o.targetField !== undefined) put("target", nameOf(o.targetField)[0]);
  if (o.markers !== undefined) put("markers", o.markers.flatMap(markerOf));
  return out;
}

function settingsOf(v: SavedView): Settings {
  const { name: _name, slug: _slug, ...settings } = v;
  return settings;
}

/** A change to views.yaml and what to say once it's made; a string where the file can't hold it. */
export type ViewChange =
  | { readonly op: ViewOp; readonly said: string }
  | string;

/** The view op as a change to views.yaml. */
export function viewChange(
  form: ViewForm,
  saved: SavedView,
  tabs: readonly ViewTab[],
  overrides: ViewOverrides,
  fields: readonly FieldVal[],
): ViewChange {
  const { name } = saved;
  switch (form.op) {
    case "view-save":
      return {
        op: {
          op: "save",
          name,
          was: settingsOf(saved),
          view: settingsWith(saved, overrides, fields),
        },
        said: `Saved your changes to “${name}”`,
      };
    case "view-copy":
      return {
        op: {
          op: "add",
          view: {
            ...(form.changes
              ? settingsWith(saved, overrides, fields)
              : settingsOf(saved)),
            name: form.name,
          },
          after: name,
        },
        said: `Made “${form.name}”${form.changes ? ", with your changes" : `, a copy of “${name}”`}`,
      };
    case "view-new": {
      // GitHub's name for a new view, "View <n>", n past any already taken.
      const taken = new Set(tabs.map((t) => t.name.toLowerCase()));
      let n = tabs.length + 1;
      while (taken.has(`view ${String(n)}`)) n++;
      const made = `View ${String(n)}`;
      return {
        op: {
          op: "add",
          view: { name: made, layout: form.layout, query: "" },
          after: null,
        },
        said: `Made “${made}”. Rename it from its tab’s menu`,
      };
    }
    case "view-rename":
      return {
        op: { op: "rename", name, to: form.name },
        said: `Renamed the view “${form.name}”`,
      };
    case "view-delete":
      return {
        op: { op: "delete", name },
        said: `Deleted the view “${name}”. Its issues are as they were`,
      };
    case "view-move": {
      const of = (n: number | null): string | undefined =>
        tabs.find((t) => t.number === n)?.name;
      const moved = of(form.view);
      const after = form.after === null ? null : of(form.after);
      if (moved === undefined || after === undefined)
        return "That view isn't here now: someone changed the views since this page was drawn.";
      return {
        op: { op: "place", name: moved, after },
        said: `Moved the view “${moved}”`,
      };
    }
    case "view-column": {
      if (!("hidden" in form.set))
        return "A column's limit is in schema.yaml, not in a view.";
      const { hidden } = form.set;
      const was = settingsOf(saved);
      const others = (saved.colhide ?? []).filter((k) => k !== form.key);
      return {
        op: {
          op: "save",
          name,
          was,
          view: { ...was, colhide: hidden ? [...others, form.key] : others },
        },
        said: hidden
          ? `Hid the column “${form.name}”, and Show brings it back`
          : `“${form.name}” shows again`,
      };
    }
    case "view-option":
      return "A column's details are in schema.yaml, not in a view.";
  }
}
