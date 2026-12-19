// Two people editing the same text (docs/contributing/ui.md): a form that changes something already
// there sends, beside each field, what the page showed in it (`body` and `body_was`). The write
// leaves out what its sender didn't touch, the Repo refuses (409) a text that has changed since, and
// the page answers with both versions (pages/-/edit-conflict.astro), so nobody's words
// replace another's unseen.
import { HttpError } from "@githost/lib/http-error";
import { formText } from "./form.ts";

/** Text as two readings of it compare: a form sends every line ending as CRLF. */
const evened = (text: string): string => text.replace(/\r\n?/g, "\n");

/** What the form showed in `field` before it was edited; undefined when it doesn't say. */
export const wasOf = (form: FormData, field: string): string | undefined =>
  form.has(`${field}_was`) ? formText(form, `${field}_was`) : undefined;

/** Whether `field` still says what the form showed: nothing of its sender's to write. */
export const untouched = (form: FormData, field: string): boolean => {
  const was = wasOf(form, field);
  return was !== undefined && evened(formText(form, field)) === evened(was);
};

/**
 * The title and text a form changed, each with what it was. What its sender didn't touch is left
 * out, so a form opened a while ago puts back no title someone has changed since.
 */
export function titleAndBody(form: FormData): {
  title?: string;
  title_was?: string | undefined;
  body?: string;
  body_was?: string | undefined;
} {
  return {
    ...(untouched(form, "title")
      ? {}
      : {
          title: formText(form, "title").trim(),
          title_was: wasOf(form, "title"),
        }),
    ...(untouched(form, "body")
      ? {}
      : { body: formText(form, "body"), body_was: wasOf(form, "body") }),
  };
}

/** One field of a refused edit. */
export interface ConflictField {
  name: string;
  label: string;
  /** What its box holds: what was typed, or what's stored when its sender didn't touch it. */
  value: string;
  stored: string;
  /** Both changed it: the stored text is shown beside what was typed. */
  clash: boolean;
  /** One line (a title), not a text. */
  line: boolean;
}

/** A refused edit as the page shows it again: saving once more replaces what's stored, on purpose. */
export interface EditConflict {
  /** "comment", "review", "issue", "pull request". */
  noun: string;
  action: string;
  /** What the form names besides its fields: which comment. */
  hidden: (readonly [string, string])[];
  fields: ConflictField[];
  /** The anchor on the page of what was being edited. */
  anchor: string;
}

/** The texts as they're stored now, one call each, made only once an edit was refused. */
export interface StoredTexts {
  issue(): Promise<{ title: string; body: string }>;
  comment(id: string): Promise<string>;
  review(id: string): Promise<string>;
  lineComment(id: string): Promise<string>;
}

function fieldOf(
  form: FormData,
  name: string,
  label: string,
  stored: string,
  line = false,
): ConflictField {
  const mine = formText(form, name);
  const left = untouched(form, name);
  return {
    name,
    label,
    value: left ? stored : mine,
    stored,
    clash: !left && evened(mine).trim() !== evened(stored).trim(),
    line,
  };
}

/**
 * The posted edit that `e` refused because its text changed since the form was opened, with that
 * text as it is now; null when `e` is anything else, for the page to answer as it does any refusal.
 */
export async function editConflict(
  form: FormData,
  e: unknown,
  noun: "issue" | "pull request",
  stored: StoredTexts,
): Promise<EditConflict | null> {
  if (!(e instanceof HttpError) || e.status !== 409) return null;
  if (![...form.keys()].some((k) => k.endsWith("_was"))) return null;
  const action = formText(form, "action");
  const one = async (
    what: string,
    key: string,
    field: string,
    anchor: string,
    read: (id: string) => Promise<string>,
  ): Promise<EditConflict> => {
    const id = formText(form, key);
    return {
      noun: what,
      action,
      hidden: [[key, id]],
      fields: [fieldOf(form, field, `Your ${what}`, await read(id))],
      anchor: `${anchor}${id}`,
    };
  };
  switch (action) {
    case "edit": {
      const now = await stored.issue();
      return {
        noun,
        action,
        hidden: [],
        fields: [
          fieldOf(form, "title", "Title", now.title, true),
          fieldOf(form, "body", "Description", now.body),
        ],
        anchor: "issue-body",
      };
    }
    case "edit-comment":
      return one("comment", "entry", "markdown", "issuecomment-", (id) =>
        stored.comment(id),
      );
    case "edit-review":
      return one("review", "entry", "markdown", "pullrequestreview-", (id) =>
        stored.review(id),
      );
    case "line-edit":
    case "pending-edit":
      return one("comment", "comment", "body", "discussion_r", (id) =>
        stored.lineComment(id),
      );
    default:
      return null;
  }
}
