// A goal as the pages show it and a form takes it: an issue, an issue file, or words, an issue's or
// file's with words too (product-head, 2026-12-16: goals can be plain text). Pure, with no imports, so
// a test reads it as it is; sessions.ts re-exports it with goalHref, which needs the pages' paths.

/** A goal: an issue (a number in a repository), an issue file (a path in one), or words; an issue's or file's may carry words too. */
export type Goal =
  | { repo: string; number: number; text?: string | undefined }
  | { repo: string; path: string; text?: string | undefined }
  | { text: string };

/**
 * The goal in words: `atlas#12`, the issue file's name (`atlas: duplicates.md`; goalInput has the whole
 * path), or a goal said in words, cut to a line.
 */
export function goalWords(g: Goal): string {
  if (!("repo" in g)) {
    const line = g.text.replace(/\s+/g, " ").trim();
    return line.length > 80 ? line.slice(0, 79) + "…" : line;
  }
  const repo = g.repo.startsWith("acceptance/")
    ? g.repo.slice("acceptance/".length)
    : g.repo;
  return "number" in g
    ? `${repo}#${g.number}`
    : `${repo}: ${g.path.split("/").at(-1) ?? g.path}`;
}

/**
 * A goal as auth keys its spend (goalKey): `owner/repo#12`, `owner/repo:path`, or its words in double
 * quotes; undefined if none of these.
 */
export function goalOfKey(key: string): Goal | undefined {
  const w = /^"(.+)"$/s.exec(key);
  if (w !== null) return { text: w[1]! };
  const n = /^([^/\s#:]+\/[^/\s#:]+)#(\d+)$/.exec(key);
  if (n !== null) return { repo: n[1]!, number: Number(n[2]) };
  const p = /^([^/\s#:]+\/[^/\s#:]+):(.+)$/.exec(key);
  return p === null ? undefined : { repo: p[1]!, path: p[2]! };
}

/**
 * The goal as typed in a form: an issue, `owner/repo#12`, or an issue file, `owner/repo/path/to/issue.md`,
 * either with words after it (`owner/repo#12: only the mobile half`), or words alone. Empty: no goal.
 * undefined: something that reads as an issue but isn't one (`owner/repo#x`), or words past the most.
 */
export function parseGoal(v: string): Goal | null | undefined {
  const t = v.trim();
  if (t === "") return null;
  const said = (rest: string | undefined) => {
    const w = (rest ?? "").replace(/^\s*[:—–-]?\s*/, "").trim();
    return w === "" ? {} : { text: w };
  };
  const n = /^([^/\s#]+\/[^/\s#]+)#(\d+)(?:(?=[\s:])([\s\S]*))?$/.exec(t);
  if (n !== null) return { repo: n[1]!, number: Number(n[2]), ...said(n[3]) };
  const p = /^([^/\s#]+\/[^/\s#]+)\/(\S+\.md)(?:(?=[\s:])([\s\S]*))?$/.exec(t);
  if (p !== null) return { repo: p[1]!, path: p[2]!, ...said(p[3]) };
  // One word with a slash or a # is an issue mistyped, not a goal in words.
  if (/^\S*[/#]\S*$/.test(t)) return undefined;
  return t.length > GOAL_TEXT_MAX ? undefined : { text: t };
}

/** Most a goal's words may be, as auth takes them (Session.MAX_GOAL_TEXT). */
export const GOAL_TEXT_MAX = 2_000;

/** A goal as a form shows it again: parseGoal reads it back the same. */
export const goalInput = (g: Goal | null) => {
  if (g === null) return "";
  if (!("repo" in g)) return g.text;
  const ref = "number" in g ? `${g.repo}#${g.number}` : `${g.repo}/${g.path}`;
  return g.text === undefined ? ref : `${ref}: ${g.text}`;
};
