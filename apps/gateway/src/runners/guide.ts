// A session's guide (V11's roles, program projects/runner/notebooks/server.md "Roles"): what an
// agent is told it is, read at start from its program's repository and pinned to that commit.
// The guide is the role's file (`.githost/config` `roles:`, `roles` without one, then
// `<role>.md`), then githost's own section (platform-guide.ts), then the program's CLAUDE.md with its `@path` imports read one level deep (at most
// MAX_IMPORTS). Claude Code loads CLAUDE.md from the session's folder and its parents, and a
// runner starts a session in the agent's folder, so the program's never loads on its own: the
// guide carries it, and survives compaction the same way. At most GUIDE_MAX bytes; a longer one
// is cut on a line, saying so at the cut.
//
// Calls: the caller's read of the program repository (authorize: verify, the Repo DO, + 1 when
// its cached view refused), its tip (the Repo DO), and two engine reads (the role and CLAUDE.md,
// then the imports): ≤ 6, whatever the files.
import { authorize } from "../auth/authorize";
import { codeEngine } from "../code/engine";
import { parseRepo } from "../accounts/names";
import { type Env, repoStub } from "../env";
import { PLATFORM_GUIDE } from "./platform-guide";

/** A guide's most bytes (UTF-8): today's is about 20 KB, with room. */
export const GUIDE_MAX = 64 * 1024;
/** Most CLAUDE.md imports read. */
export const MAX_IMPORTS = 4;

/** A role's name: a file name in the roles folder, without `.md`. */
export const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface Guide {
  readonly role: string;
  /** The program's repository, `owner/name`. */
  readonly program: string;
  /** The commit it was read at (the default branch's tip then). */
  readonly commit: string;
  readonly text: string;
  /** It was longer than GUIDE_MAX, and cut. */
  readonly cut: boolean;
  /** The files it was assembled from, in order. */
  readonly files: readonly string[];
}

export type GuideRefusal =
  | "bad-role"
  | "bad-program"
  | "no-program"
  | "no-role"
  | "unreadable";

type File = { path: string; text: string | null };

async function blobs(
  env: Env,
  key: string,
  packs: string[],
  commit: string,
  paths: string[],
): Promise<File[]> {
  if (paths.length === 0) return [];
  const res = await codeEngine(env, key, "blobs", packs, { commit, paths });
  if (!res.ok) throw new Error(`engine: ${res.status}`);
  const v: unknown = await res.json();
  const files: unknown[] =
    typeof v === "object" &&
    v !== null &&
    "files" in v &&
    Array.isArray(v.files)
      ? (v.files as unknown[])
      : [];
  return paths.map((path, i) => {
    const f: unknown = files[i];
    const text =
      typeof f === "object" &&
      f !== null &&
      "text" in f &&
      typeof f.text === "string"
        ? f.text
        : null;
    return { path, text };
  });
}

/** CLAUDE.md's `@path` imports, as Claude Code reads them: a line's `@` word, relative to the root. */
export function importsOf(md: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const m = /^\s*@([^\s`]+)\s*$/.exec(line);
    if (m === null) continue;
    const p = m[1]!.replace(/^\.\//, "");
    if (p.startsWith("/") || p.startsWith("~") || p.split("/").includes(".."))
      continue;
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, MAX_IMPORTS);
}

/** The text cut to `max` UTF-8 bytes on a line, and whether it was. */
export function capped(
  text: string,
  max: number,
  note: string,
): { text: string; cut: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return { text, cut: false };
  const room = max - new TextEncoder().encode(note).length - 2;
  let head = new TextDecoder().decode(bytes.slice(0, Math.max(0, room)));
  // A partial character decodes as U+FFFD at the end: drop it, then back to the last line.
  head = head.replace(/�+$/, "");
  const nl = head.lastIndexOf("\n");
  if (nl > room / 2) head = head.slice(0, nl);
  return { text: `${head}\n\n${note}`, cut: true };
}

/**
 * The guide for `role` from `program` (`owner/name`) as the caller of `req` may read it: the role
 * file, then CLAUDE.md with its imports in place. A refusal says which part was missing.
 */
export async function readGuide(
  env: Env,
  req: Request,
  program: string,
  role: string,
): Promise<Guide | { refused: GuideRefusal; detail?: string }> {
  if (!ROLE.test(role)) return { refused: "bad-role" };
  const repo = parseRepo(program);
  if (repo === undefined) return { refused: "bad-program" };
  const auth = await authorize(env, req, repo);
  if (auth.policy === null) return { refused: "no-program" };
  if (!auth.can("contents:read").ok) return { refused: "unreadable" };
  const at = await repoStub(env, repo.full).guideAt();
  if (at === null || at.key === null) return { refused: "no-program" };
  const rolePath = `${at.roles}/${role}.md`;
  const [roleFile, claude] = await blobs(env, at.key, at.packs, at.commit, [
    rolePath,
    "CLAUDE.md",
  ]);
  if (roleFile?.text == null) return { refused: "no-role", detail: rolePath };
  const files = [rolePath];
  let claudeText = claude?.text ?? null;
  if (claudeText !== null) {
    files.push("CLAUDE.md");
    const wanted = importsOf(claudeText);
    const read = await blobs(env, at.key, at.packs, at.commit, wanted);
    const byPath = new Map(read.map((f) => [f.path, f.text]));
    claudeText = claudeText
      .split("\n")
      .map((line) => {
        const m = /^\s*@([^\s`]+)\s*$/.exec(line);
        const p = m?.[1]?.replace(/^\.\//, "");
        const t = p !== undefined ? byPath.get(p) : undefined;
        if (t === undefined || t === null) return line;
        files.push(p!);
        return t.trimEnd();
      })
      .join("\n");
  }
  // The role, then githost's own section (what it gives an agent here), then the program's.
  const whole = [roleFile.text, PLATFORM_GUIDE, claudeText]
    .filter((t): t is string => t !== null)
    .map((t) => t.trimEnd())
    .join("\n\n");
  const short = at.commit.slice(0, 12);
  const { text, cut } = capped(
    `${whole}\n`,
    GUIDE_MAX,
    `[githost: this guide was cut at ${GUIDE_MAX / 1024} KB. The rest is in ${repo.full} at ${short}: ${files.join(", ")}.]`,
  );
  return {
    role,
    program: repo.full,
    commit: at.commit,
    text,
    cut,
    files,
  };
}
