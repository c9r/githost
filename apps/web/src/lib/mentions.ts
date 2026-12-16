// Whom the texts of one write mention together, before anyone is looked up: a review is told once for
// its summary and every line comment in it. Pure, so the tests share it.
import { candidates, leftOutNotice } from "@githost/rest/bodies";

export interface Named {
  /** People and agents, by login, to find in the directory. */
  readonly logins: readonly string[];
  /** The repository owner's teams, by slug: Repo finds their members. */
  readonly teams: readonly string[];
}

/** The logins and teams `texts` name in repository `full`, each once. */
export function namedIn(
  full: string,
  texts: readonly (string | undefined)[],
): Named {
  const found = texts.map((t) => candidates(t ?? "", full));
  return {
    logins: [...new Set(found.flatMap((c) => c.logins))],
    teams: [...new Set(found.flatMap((c) => c.teams))],
  };
}

/** The conversation forms' actions whose text tells whom it names as it's sent (collab-forms.ts). */
const TELLS: ReadonlySet<string> = new Set([
  "comment",
  "close",
  "close-not-planned",
  "reopen",
  "edit",
  "review",
  "approve",
  "reject",
  "verdict",
  "line-comment",
  "reply",
]);

/** `done`, and after it whom `text` names past what one text tells (bodies.ts leftOutNotice). */
export function withLeftOut(done: string, full: string, text: string): string {
  const said = leftOutNotice([text], full);
  return said === undefined ? done : `${done} ${said}`;
}

/**
 * withLeftOut for a conversation form: an edited comment, or one held for a review, tells no one. A
 * pending review's submit says it itself, drafts included (pull-writes.ts).
 */
export function formLeftOut(
  done: string,
  full: string,
  form: FormData,
): string {
  const action = form.get("action");
  const body = form.get("body");
  return typeof body === "string" &&
    typeof action === "string" &&
    TELLS.has(action) &&
    form.get("mode") !== "review" &&
    !(Number(form.get("pending")) > 0)
    ? withLeftOut(done, full, body)
    : done;
}
