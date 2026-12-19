// The file board's writes (program projects/design/views-work/notebooks/file-board.md, "The source"): the
// Project page posts its own ops (lib/projects/moves.ts writeFormOf), and each becomes the record's own
// write, a commit by its author to the issue's file. An item is named by its number, which PATCH
// /record/cards finds the file of (or, for a numbered issue, places it where it's kept). What a file board
// can't hold yet is refused in words, never dropped.

import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as RecordClient from "@githost/repo/record-client";
import { FILE_FIELD } from "@githost/repo/record";
import type * as Record_ from "@githost/repo/record";
import { onRepo } from "../repo/collab";
import { repoPage } from "../repo/page";
import { plural } from "../format";
import { fileBoardPage, fileViewPath } from "./file-board-page";
import { viewChange } from "./file-board-views";
import { viewHref, type ViewHref } from "./view-href";
import {
  outcomeParam,
  OUTCOME_KEY,
  isViewForm,
  writeFormOf,
  type Outcome,
  type RawSet,
  type ViewForm,
} from "./moves";

const refused = (said: string): Outcome => ({
  kind: "refused",
  item: undefined,
  said,
  undo: undefined,
});

/** A Status key or option id as a column: "none" (No Status) clears it. */
const columnOf = (key: string | null): string | null =>
  key === null || key === "none" ? null : key;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One item's change, as PATCH /record/cards takes it, and what to say of it; a string when it's refused. */
type Change =
  | { readonly card: Record_.CardMove; readonly said: string }
  | string;

/** `op=set`'s values: Status, Start and Due, which a file holds; any other field is refused. */
function setChange(item: number, values: readonly RawSet[]): Change {
  let card: Record_.CardMove = { path: `#${String(item)}` };
  const told: string[] = [];
  for (const v of values) {
    if (v.fieldId === FILE_FIELD.status) {
      card = { ...card, column: columnOf(v.raw) };
      told.push(v.raw === null ? "No Status" : v.raw);
    } else if (v.fieldId === FILE_FIELD.start || v.fieldId === FILE_FIELD.due) {
      if (v.raw !== null && !DAY.test(v.raw))
        return "Dates are written YYYY-MM-DD.";
      card =
        v.fieldId === FILE_FIELD.start
          ? { ...card, start: v.raw }
          : { ...card, due: v.raw };
      told.push(
        `${v.fieldId === FILE_FIELD.start ? "Start" : "Due"} ${v.raw ?? "cleared"}`,
      );
    } else
      return "Only Status, Start and Due can be changed on a file board yet.";
  }
  if (told.length === 0) return "Nothing changed: the form names no value.";
  return { card, said: told.join(", ") };
}

/** Back to the board at `to`, with what happened. */
const landed = (Astro: AstroGlobal, to: string, outcome: Outcome): Response =>
  Astro.redirect(
    `${to}${to.includes("?") ? "&" : "?"}${new URLSearchParams({ [OUTCOME_KEY]: outcomeParam(outcome) }).toString()}`,
    303,
  );

/** A view's write: one change to views.yaml against the view as it's read now, then the view it leaves. */
async function viewWrite(
  Astro: AstroGlobal,
  name: string,
  project: string,
  slug: string,
  href: ViewHref,
  form: ViewForm,
): Promise<Response> {
  const board = await fileBoardPage(Astro, name, project, slug);
  if (board instanceof Response) return board;
  const { views, frame } = board.page;
  const change = viewChange(
    form,
    board.saved,
    views,
    href.overrides,
    frame.fields,
  );
  if (typeof change === "string")
    return landed(Astro, href.with({}), refused(change));
  try {
    const { path, slug: next } = await onRepo(
      Astro.locals.services,
      "repo views",
      (a) => RecordClient.changeViews(a, board.repoId, project, change.op),
    );
    // A tab put elsewhere, or a column hidden, leaves the page on the view it's on, with its unsaved changes.
    const to =
      form.op === "view-move" || form.op === "view-column"
        ? href.with({})
        : fileViewPath(name, project, next) +
          (form.op === "view-rename" ? search(href.with({})) : "");
    return landed(Astro, to, {
      kind: "view",
      item: undefined,
      said: `${change.said}: a commit by you to ${path}.`,
      undo: undefined,
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return landed(
      Astro,
      href.with({}),
      refused(
        e.status === 403 || e.status === 401
          ? "You can't change this board's views."
          : `Nothing changed: ${e.message.replace(/\.$/, "")}.`,
      ),
    );
  }
}

/** A column's change, as the record's column routes take it, and what to say of it. */
interface ColumnEdit {
  readonly write: (
    a: Parameters<typeof RecordClient.editBoardColumn>[0],
    repoId: number,
    project: string,
  ) => Promise<Record_.ColumnsWritten>;
  readonly said: (done: Record_.ColumnsWritten) => string;
}

/** The form's change to a column of schema.yaml: added, deleted, limited, or its details; undefined for any other form. */
function columnEdit(
  data: FormData,
  form: ReturnType<typeof writeFormOf>,
): ColumnEdit | undefined {
  const text = (k: string): string => {
    const v = data.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const op = text("op");
  if (op === "column-add") {
    const value = text("name");
    return {
      write: (a, id, project) =>
        RecordClient.addBoardColumn(a, id, project, { value, before: null }),
      said: () => `Added the column “${value}”`,
    };
  }
  if (op === "column-delete") {
    const key = text("key");
    return {
      write: (a, id, project) =>
        RecordClient.deleteBoardColumn(a, id, project, key),
      said: () => `Deleted the column “${key}”`,
    };
  }
  if ("bad" in form) return undefined;
  if (form.op === "view-column" && "limit" in form.set) {
    const { key } = form;
    const { limit } = form.set;
    return {
      write: (a, id, project) =>
        RecordClient.editBoardColumn(a, id, project, { from: key, limit }),
      said: () =>
        limit === null
          ? `“${key}” has no limit now`
          : `“${key}” has a limit of ${String(limit)}`,
    };
  }
  if (form.op === "view-option") {
    const { key, name, color, description } = form;
    const renamed = name !== key;
    return {
      write: (a, id, project) =>
        RecordClient.editBoardColumn(a, id, project, {
          from: key,
          ...(renamed ? { to: name } : {}),
          color: color.toLowerCase(),
          description: description === "" ? null : description,
        }),
      said: (done) =>
        renamed
          ? `Renamed the column “${key}” to “${name}”${done.moved > 0 ? `, with its ${plural(done.moved, "issue")}` : ""}`
          : `Saved the column “${name}”`,
    };
  }
  return undefined;
}

/** How long a column's write waits for the record to index the latest push: a person's own write a moment ago. */
const CATCH_UP_WAITS = [250, 600, 1200] as const;

const catchingUp = (e: unknown): boolean =>
  e instanceof HttpError &&
  e.status === 409 &&
  e.message.includes("hasn't caught up");

/** A column's write: one commit to the project's schema file, with the issues a new name moves. */
async function columnWrite(
  Astro: AstroGlobal,
  name: string,
  project: string,
  href: ViewHref,
  edit: ColumnEdit,
): Promise<Response> {
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const here = href.with({});
  const write = () =>
    onRepo(Astro.locals.services, "repo column", (a) =>
      edit.write(a, found.repoId, project),
    );
  try {
    let done: Record_.ColumnsWritten | undefined;
    for (const wait of CATCH_UP_WAITS) {
      try {
        done = await write();
        break;
      } catch (e) {
        if (!catchingUp(e)) throw e;
        await new Promise((next) => setTimeout(next, wait));
      }
    }
    done ??= await write();
    return landed(Astro, here, {
      kind: "view",
      item: undefined,
      said: `${edit.said(done)}: a commit by you to ${done.schema}.`,
      undo: undefined,
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const why = e.message.replace(/^value must/, "a column's name must");
    return landed(
      Astro,
      here,
      refused(
        catchingUp(e)
          ? "Nothing changed: the board is still reading the latest push. Try again in a moment."
          : e.status === 403 || e.status === 401
            ? "You can't change this board's columns."
            : e.status === 409
              ? "Nothing changed: someone changed schema.yaml just now. Try again."
              : `Nothing changed: ${why.replace(/\.$/, "")}.`,
      ),
    );
  }
}

/** An address's query, "?" and all; "" for none. */
const search = (to: string): string =>
  to.includes("?") ? to.slice(to.indexOf("?")) : "";

/** The page's post: one write, then back to the view with what happened. */
export async function fileBoardWrite(
  Astro: AstroGlobal,
  name: string,
  project: string,
  slug: string,
): Promise<Response> {
  const href = viewHref(Astro.url);
  const data = await Astro.request.formData().catch(() => new FormData());
  const form = writeFormOf(data);
  const column = columnEdit(data, form);
  if (column !== undefined)
    return columnWrite(Astro, name, project, href, column);
  if (!("bad" in form) && isViewForm(form))
    return viewWrite(Astro, name, project, slug, href, form);
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  let change: Change;
  let item: number | undefined;
  if ("bad" in form) change = `Nothing changed: ${form.bad}.`;
  else if (form.op === "move") {
    item = form.item;
    const lane = form.values.find((v) => v.fieldId !== FILE_FIELD.status);
    const column = form.values.find((v) => v.fieldId === FILE_FIELD.status);
    change =
      lane !== undefined
        ? "Moving a card to another lane isn't on a file board yet: change its assignees on the issue."
        : column === undefined
          ? "Ordering cards in a column isn't on a file board yet."
          : {
              card: {
                path: `#${String(form.item)}`,
                column: columnOf(column.key),
              },
              said: `Moved to ${columnOf(column.key) ?? "No Status"}`,
            };
  } else if (form.op === "set") {
    item = form.item;
    change = setChange(form.item, form.values);
  } else change = "That isn't something a file board holds yet.";
  let outcome: Outcome;
  if (typeof change === "string") outcome = refused(change);
  else {
    const { card, said } = change;
    try {
      const moved = await onRepo(
        Astro.locals.services,
        "repo record move",
        (a) => RecordClient.moveCards(a, found.repoId, { said, cards: [card] }),
      );
      outcome = {
        kind: "set",
        item,
        said:
          moved.commit === null
            ? `${said}.`
            : `${said}: a commit by you to ${moved.path}.`,
        undo: undefined,
      };
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      outcome = refused(
        e.status === 403 || e.status === 401
          ? "You can't change this board's issues."
          : e.status === 409
            ? "That issue changed since this page was drawn. Here it is as it stands."
            : `Nothing changed: ${e.message.replace(/\.$/, "")}.`,
      );
    }
  }
  return landed(Astro, href.with({}), outcome);
}
