// Two people editing the same text (docs/contributing/ui.md): a form that changes something already
// there sends, beside each field, what the page showed in it (`body` and `body_was`). The write
// leaves out what its sender didn't touch, the Repo refuses (409) a text that has changed since, and
// the page answers with both versions (pages/-/edit-conflict.astro), so nobody's words
// replace another's unseen.
import { HttpError } from "@githost/lib/http-error";
import type { User } from "./collab.ts";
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
  /** Who last changed what clashed, and when, as its newest kept version says; undefined when none is kept. */
  changed?: Changed | undefined;
}

/** The last change to a text: by whom (undefined when the record doesn't say), when, and whether it was the reader's. */
export interface Changed {
  by: User | undefined;
  at: number;
  mine: boolean;
}

/** The texts as they're stored now, one call each, made only once an edit was refused. */
export interface StoredTexts {
  /** The issue's or pull request's number. */
  number: number;
  issue(): Promise<{ title: string; body: string }>;
  comment(id: string): Promise<string>;
  review(id: string): Promise<string>;
  lineComment(id: string): Promise<string>;
  /**
   * The newest kept version of `thing` (issue/12/body, comment/40, review/7, review-comment/9): who
   * replaced the text it kept, and when; undefined when none is kept. One call.
   */
  lastChange(
    thing: string,
  ): Promise<{ by: number | undefined; at: number } | undefined>;
  /** Who an account is, as pages name people. One call. */
  who(id: number): Promise<User>;
}

/**
 * Of `things`, the one changed last, with who changed it: a call for each, and one for the person.
 * Undefined when none kept a version, which a page says without a name.
 */
async function lastOf(
  stored: StoredTexts,
  things: readonly string[],
  me: string | undefined,
): Promise<Changed | undefined> {
  const seen = await Promise.all(things.map((t) => stored.lastChange(t)));
  const last = seen.reduce<{ by: number | undefined; at: number } | undefined>(
    (a, c) => (c !== undefined && (a === undefined || c.at > a.at) ? c : a),
    undefined,
  );
  if (last === undefined) return undefined;
  const by = last.by === undefined ? undefined : await stored.who(last.by);
  return {
    by,
    at: last.at,
    mine:
      by !== undefined &&
      me !== undefined &&
      by.login.toLowerCase() === me.toLowerCase(),
  };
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
  /** The reader's login: a change of theirs reads as made in another tab. */
  me: string | undefined,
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
    thing: string,
  ): Promise<EditConflict> => {
    const id = formText(form, key);
    const [now, changed] = await Promise.all([
      read(id),
      lastOf(stored, [thing + id], me),
    ]);
    return {
      noun: what,
      action,
      hidden: [[key, id]],
      fields: [fieldOf(form, field, `Your ${what}`, now)],
      anchor: `${anchor}${id}`,
      changed,
    };
  };
  switch (action) {
    case "edit": {
      const now = await stored.issue();
      const fields = [
        fieldOf(form, "title", "Title", now.title, true),
        fieldOf(form, "body", "Description", now.body),
      ];
      // Whoever changed what clashes; when nothing does, either text.
      const clashed = fields.filter((f) => f.clash);
      return {
        noun,
        action,
        hidden: [],
        fields,
        anchor: "issue-body",
        changed: await lastOf(
          stored,
          (clashed.length > 0 ? clashed : fields).map(
            (f) => `issue/${String(stored.number)}/${f.name}`,
          ),
          me,
        ),
      };
    }
    case "edit-comment":
      return one(
        "comment",
        "entry",
        "markdown",
        "issuecomment-",
        (id) => stored.comment(id),
        "comment/",
      );
    case "edit-review":
      return one(
        "review",
        "entry",
        "markdown",
        "pullrequestreview-",
        (id) => stored.review(id),
        "review/",
      );
    case "line-edit":
    case "pending-edit":
      return one(
        "comment",
        "comment",
        "body",
        "discussion_r",
        (id) => stored.lineComment(id),
        "review-comment/",
      );
    default:
      return null;
  }
}
