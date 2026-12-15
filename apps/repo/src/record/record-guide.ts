// A session's guide: what an agent is told it is, read at its start from its program's repository and
// pinned to that commit (docs/api/runners.md "Roles"; adapted from the gateway's runners/guide.ts).
// The role's file (`roles:` in .githost/config, `roles` without one, then `<role>.md`), then
// githost's own section (record-guide-platform.ts), then the program's CLAUDE.md with its `@path`
// imports read in place, one level deep. Claude Code loads CLAUDE.md from the session's folder and
// its parents, and a runner starts a session in the agent's folder, so the program's never loads on
// its own: the guide carries it, and survives compaction the same way.
//
// auth asks as it starts a session or recasts one, on the starter's own seal: can() says whether
// they read the repository, so a role names no more than its starter could read themselves.
//
// Subrequests: can() 1, the engine's blobs 2 (the role and CLAUDE.md, then the imports). 3.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { PLATFORM_GUIDE } from "./record-guide-platform.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** A guide's most bytes (UTF-8). */
const GUIDE_MAX = 64 * 1024;
/** Most CLAUDE.md imports read. */
const MAX_IMPORTS = 4;
/** The roles folder without `roles:` in the config. */
const ROLES = "roles";

/** A role's name: a file name in the roles folder, without `.md`. */
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A line that's one `@path` import, as Claude Code reads it. */
const IMPORT = /^\s*@([^\s`]+)\s*$/;

const fail = (status: number, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });

/** The path a line imports, relative to the root; undefined for any other line, or a path outside it. */
function importOf(line: string): string | undefined {
  const path = IMPORT.exec(line)?.[1]?.replace(/^\.\//, "");
  return path === undefined ||
    path.startsWith("/") ||
    path.startsWith("~") ||
    path.split("/").includes("..")
    ? undefined
    : path;
}

/**
 * `md`'s lines, each with the path it imports: none inside a fence, only the first MAX_IMPORTS, and
 * each once, where it's first named. A repeat stays the line it is: read in place every time, one
 * large file named on thousands of lines would outgrow the object's memory before the cut.
 */
function importLines(
  md: string,
): readonly { readonly line: string; readonly path: string | undefined }[] {
  const taken = new Set<string>();
  let fenced = false;
  return md.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const path = fenced ? undefined : importOf(line);
    if (path === undefined) return { line, path };
    if (taken.has(path) || taken.size >= MAX_IMPORTS)
      return { line, path: undefined };
    taken.add(path);
    return { line, path };
  });
}

/** `text` cut to `max` UTF-8 bytes on a line, `note` saying so at the cut; and whether it was. */
function capped(
  text: string,
  max: number,
  note: string,
): { readonly text: string; readonly cut: boolean } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return { text, cut: false };
  let room = max - encoder.encode(note).length - 2;
  // Back over a character's continuation bytes, so none is cut in two.
  while (room > 0 && ((bytes[room] ?? 0) & 0xc0) === 0x80) room--;
  let head = new TextDecoder().decode(bytes.subarray(0, Math.max(0, room)));
  const line = head.lastIndexOf("\n");
  if (line > head.length / 2) head = head.slice(0, line);
  return { text: head + "\n\n" + note, cut: true };
}

/** The files at `commit`, each text or null (none there, not text, or too large to read). */
async function textsAt(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  commit: string,
  paths: readonly string[],
): Promise<readonly (string | null)[]> {
  if (paths.length === 0) return [];
  const { context } = access;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, answer.subject.accountId),
    "blobs",
    { commit, paths: [...paths] },
  );
  if (!r.ok) throw fail(503, "unavailable", "engine: " + r.message);
  return paths.map((_, i) => r.value.files[i]?.text ?? null);
}

/**
 * Where the config keeps its roles, as the last pass read it. A config that doesn't parse may name
 * another folder, so it's refused with its line rather than read as the convention's.
 */
function rolesFolder(sql: SqlStorage): string {
  const row = RecordSql.selectSummary(sql);
  const stored =
    row === undefined ? null : (JSON.parse(row.body) as Record_.Stored | null);
  const error = stored?.configError ?? null;
  if (error !== null)
    throw fail(422, "no-role", ".githost/config doesn't parse: " + error);
  return stored?.roles ?? ROLES;
}

/** GET /record/guide?role=: the guide for `role`, at the default branch's tip. */
async function guide(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  role: string,
): Promise<Record_.Guide> {
  const { context } = access;
  if (!ROLE.test(role))
    throw fail(422, "no-role", "role: a file's name in the roles folder");
  const commit = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (commit === undefined)
    throw fail(422, "no-role", "its repository has no commits yet");
  const path = rolesFolder(context.sql) + "/" + role + ".md";
  const [own, claude] = await textsAt(access, answer, commit, [
    path,
    "CLAUDE.md",
  ]);
  if (own === null || own === undefined)
    throw fail(
      422,
      "no-role",
      "there's no " + path + " on " + context.entity.defaultBranch,
    );
  const files = [path];
  let program = claude ?? null;
  if (program !== null) {
    files.push("CLAUDE.md");
    const lines = importLines(program);
    const wanted = lines.flatMap((l) => (l.path === undefined ? [] : [l.path]));
    const texts = await textsAt(access, answer, commit, wanted);
    const read = new Map(wanted.map((p, i) => [p, texts[i] ?? null]));
    files.push(...wanted.filter((p) => read.get(p) !== null));
    program = lines
      .map(({ line, path: p }) =>
        p === undefined ? line : (read.get(p)?.trimEnd() ?? line),
      )
      .join("\n");
  }
  const whole = [own, PLATFORM_GUIDE, ...(program === null ? [] : [program])]
    .map((t) => t.trimEnd())
    .join("\n\n");
  const { text, cut } = capped(
    whole + "\n",
    GUIDE_MAX,
    "[githost: this guide was cut at " +
      String(GUIDE_MAX / 1024) +
      " KB. The rest is in its repository at " +
      commit.slice(0, 12) +
      ": " +
      files.join(", ") +
      ".]",
  );
  return { role, commit, files, cut, text };
}

export { capped, guide, importLines, GUIDE_MAX, MAX_IMPORTS };
