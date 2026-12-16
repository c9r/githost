// Asking for a decision (POST /record/decisions): a new decision file, written whole by githost from
// the question, its options and whom it asks. So asking needs no push: someone with a role here who
// can't push the branch has githost commit it (RecordNumbers.writerOf's rule), and nothing they
// write can be read as an answer.
//
// Subrequests: can() ≤ 3, then one commit (record-writes.ts): WRITE_SUBREQUESTS.
import { yamlValue } from "@githost/lib/front-matter";
import type * as Repo from "../repo/repo.ts";
import * as RecordNumbers from "./record-numbers.ts";
import * as RecordText from "./record-text.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordWrites from "./record-writes.ts";
import type * as Record_ from "./record.ts";

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 20;
const MAX_OPTION = 200;
const MAX_ASKED = 20;
const MAX_TITLE = 256;
/** The longest file the record's writes make (record-writes.ts TEXT_MAX). */
const MAX_FILE = 64 * 1024;

/** A login: a bare one, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;

const invalid = (message: string): never =>
  RecordWrites.fail(422, "validation", message);

/** An option, as front matter keeps it: one line. */
function optionOf(v: string, what: string): string {
  const o = v.trim();
  if (o === "") return invalid(`${what} must be a non-empty string`);
  if (/[\r\n]/.test(o)) return invalid(`${what} must be one line`);
  if (o.length > MAX_OPTION)
    return invalid(`${what} must be at most ${String(MAX_OPTION)} characters`);
  return o;
}

/** Control characters and Unicode's line separators: readers disagree on which of them end a line. */
const CONTROL = /[^\P{Cc}\t\n\r]|[\u2028\u2029]/u;

/** Whether `text` has the heading the record reads a reply under (the engine's issues.rs feedback). */
const hasReply = (text: string): boolean =>
  text.split("\n").some((l) => /^##\s+feedback\s*$/i.test(l));

/** A decision file's path: a relative .md path with no hidden, `.` or `..` segment. */
function pathOf(path: string): string {
  const p = path.replace(/^\/+|\/+$/g, "");
  if (!p.endsWith(".md"))
    return invalid("path must name a .md file in a decisions folder");
  if (p.split("/").some((s) => s === "" || s.startsWith(".")))
    return invalid("path must be relative, without . or .. segments");
  return p;
}

/** The file: `options`, `recommend` and `for`, then the question, and what each option means. */
function fileOf(q: Record_.Question): {
  readonly title: string;
  readonly text: string;
} {
  const title = q.title.trim();
  if (title === "" || /[\r\n]/.test(title) || title.length > MAX_TITLE)
    return invalid(
      `title is the question on one line, at most ${String(MAX_TITLE)} characters`,
    );
  const question = q.question.trim();
  if (question === "") return invalid("question is required");
  if (q.options.length < MIN_OPTIONS || q.options.length > MAX_OPTIONS)
    return invalid(
      `options must list ${String(MIN_OPTIONS)} to ${String(MAX_OPTIONS)} answers`,
    );
  const options = q.options.map((o) => optionOf(o, "each option"));
  if (new Set(options).size !== options.length)
    return invalid("options must differ");
  const recommend =
    q.recommend === null ? null : optionOf(q.recommend, "recommend");
  if (recommend !== null && !options.includes(recommend))
    return invalid(
      "recommend must be one of the options: " + options.join(", "),
    );
  if (q.for.length > MAX_ASKED || !q.for.every((l) => LOGIN.test(l)))
    return invalid(`for must be a list of at most ${String(MAX_ASKED)} logins`);
  const unknown = [...q.means.keys()].find((k) => !options.includes(k));
  if (unknown !== undefined)
    return invalid(`means names ${unknown}, which isn't an option`);
  const body = [
    "# " + title,
    "",
    question,
    "",
    ...options.flatMap((o) => {
      const means = q.means.get(o)?.trim() ?? "";
      return means === "" ? [] : ["## " + o, "", means, ""];
    }),
  ].join("\n");
  if (hasReply(body))
    return invalid(
      'a "## Feedback" heading is where replies to the question go: name that section something else',
    );
  const front = [
    "---",
    "options:",
    ...options.map((o) => "  - " + yamlValue(o)),
    ...(recommend === null ? [] : ["recommend: " + yamlValue(recommend)]),
    ...(q.for.length === 0 ? [] : ["for:", ...q.for.map((l) => "  - " + l)]),
    "---",
  ];
  const text = front.join("\n") + "\n" + body.replace(/\n+$/, "") + "\n";
  if (CONTROL.test(text))
    return invalid(
      "a question has no control characters but tabs and newlines",
    );
  if (text.length > MAX_FILE) return invalid("the file would be over 64 KiB");
  return { title, text };
}

/**
 * The question as a new file at `q.path`: 409 where one is already there, so asking never changes a
 * question. The commit is the asker's. Its message and the file's name are theirs to choose only where
 * the push is too: for anyone else githost names both, the file in the folder `q.path` is in.
 */
async function ask(
  access: Repo.ContextAccess,
  q: Record_.Question,
  now: number,
): Promise<Record_.Asked> {
  const asked = pathOf(q.path);
  const { title, text } = fileOf(q);
  const named = `${asked.slice(0, asked.lastIndexOf("/") + 1)}${RecordText.datedStem(title, new Date(now))}.md`;
  const writer = await RecordNumbers.askerOf(access, asked, named);
  const path = writer.behalf === true ? named : asked;
  const own = writer.behalf === true ? null : q.message;
  const done = await RecordWrites.commit(
    access,
    writer,
    own ?? "Ask: " + title,
    [{ path, content: new TextEncoder().encode(text), base: null }],
  );
  // Read into the record before this answers, so the question is there for whoever looks now.
  if (writer.branch === access.context.entity.defaultBranch)
    await RecordOps.settle(access, now);
  return { path, commit: done.commit };
}

export { ask };
