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
import { viewHref } from "./view-href";
import {
  outcomeParam,
  OUTCOME_KEY,
  writeFormOf,
  type Outcome,
  type RawSet,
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

/** The page's post: one write, then back to the view with what happened. */
export async function fileBoardWrite(
  Astro: AstroGlobal,
  name: string,
): Promise<Response> {
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const href = viewHref(Astro.url);
  const form = writeFormOf(
    await Astro.request.formData().catch(() => new FormData()),
  );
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
  const to = href.with({});
  return Astro.redirect(
    `${to}${to.includes("?") ? "&" : "?"}${new URLSearchParams({ [OUTCOME_KEY]: outcomeParam(outcome) }).toString()}`,
    303,
  );
}
