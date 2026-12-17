// Commit search's query, as GitHub's search syntax for commits: words in the message, and the
// qualifiers author-name:, author-email:, committer-name:, committer-email:, author: and committer:
// (a name or an email), author-date: and committer-date: (YYYY-MM-DD, with >, >=, <, <= or a..b),
// merge:true|false, hash:, parent: and tree: (id prefixes). A malformed qualifier is the caller's to
// fix (a 422 naming it); a word with a colon that isn't one of these is a word.
import type { CommitQuery, Range } from "./commits-sql.ts";

/** Words one query matches at most (more would only slow FTS5 down). */
const MAX_WORDS = 16;
const DAY_MS = 86_400_000;

type Parsed =
  | { readonly ok: true; readonly query: CommitQuery }
  | { readonly ok: false; readonly message: string };

/** A day as its first ms (UTC), or null when it isn't YYYY-MM-DD. */
function dayOf(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) || new Date(t).getUTCDate() !== Number(m[3])
    ? null
    : t;
}

/** A date qualifier's range, or null when it can't be read. */
function rangeOf(v: string): Range | null {
  const between = /^(.+)\.\.(.+)$/.exec(v);
  if (between !== null) {
    const a = dayOf(between[1] ?? "");
    const b = dayOf(between[2] ?? "");
    return a === null || b === null ? null : { from: a, to: b + DAY_MS };
  }
  const m = /^(>=|<=|>|<)?(.+)$/.exec(v);
  const d = dayOf(m?.[2] ?? "");
  if (m === null || d === null) return null;
  switch (m[1]) {
    case ">=":
      return { from: d, to: null };
    case ">":
      return { from: d + DAY_MS, to: null };
    case "<=":
      return { from: null, to: d + DAY_MS };
    case "<":
      return { from: null, to: d };
    default:
      return { from: d, to: d + DAY_MS };
  }
}

/** A word, quoted, so FTS5's syntax in it is only text. */
const quoted = (w: string): string => '"' + w.replace(/"/g, '""') + '"';

/** `q` read as a commit query, or why it can't be. */
function parseCommitQuery(q: string): Parsed {
  const words: string[] = [];
  const people: CommitQuery["people"][number][] = [];
  const dates: CommitQuery["dates"][number][] = [];
  let merge: boolean | null = null;
  let hash: string | null = null;
  let parent: string | null = null;
  let tree: string | null = null;
  const bad = (t: string): Parsed => ({
    ok: false,
    message: "can't read " + t + " as a commit search qualifier",
  });
  for (const t of q.trim().split(/\s+/)) {
    if (t === "") continue;
    const m = /^([a-z-]+):(.*)$/i.exec(t);
    const key = m?.[1]?.toLowerCase() ?? "";
    const raw = (m?.[2] ?? "").replaceAll('"', "");
    const v = raw.toLowerCase();
    switch (key) {
      case "author-name":
      case "committer-name":
      case "author-email":
      case "committer-email":
      case "author":
      case "committer": {
        if (v === "") return bad(t);
        const [role = "", field = "either"] = key.split("-");
        people.push({
          role: role === "author" ? "author" : "committer",
          field:
            field === "name" ? "name" : field === "email" ? "email" : "either",
          value: v,
        });
        continue;
      }
      case "author-date":
      case "committer-date": {
        const range = rangeOf(v);
        if (range === null) return bad(t);
        dates.push({
          role: key === "author-date" ? "author" : "committer",
          range,
        });
        continue;
      }
      case "merge":
        if (v !== "true" && v !== "false") return bad(t);
        merge = v === "true";
        continue;
      case "hash":
      case "parent":
      case "tree":
        if (!/^[0-9a-f]{4,40}$/.test(v)) return bad(t);
        if (key === "hash") hash = v;
        else if (key === "parent") parent = v;
        else tree = v;
        continue;
      default:
        words.push(t);
    }
  }
  return {
    ok: true,
    query: {
      match: words.slice(0, MAX_WORDS).map(quoted).join(" "),
      people,
      dates,
      merge,
      hash,
      parent,
      tree,
    },
  };
}

export { parseCommitQuery };
