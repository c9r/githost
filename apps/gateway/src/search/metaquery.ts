// Parsing repository, commit and issue search queries (`q`) into what the Repo DO (src/search/repo.ts) and DB_ACCOUNTS (src/search/repos.ts) run: free text
// (FTS5, each term quoted so user input can't inject FTS syntax) and typed filters.
import { qualifierHandle } from "./names";
import { terms } from "./query";

/** A time range in ms since the epoch: lo inclusive, hi exclusive; null for open ends. */
export interface Range {
  lo: number | null;
  hi: number | null;
}

export interface MetaQuery {
  /** FTS5 MATCH expression, or null when the query is qualifiers only. */
  match: string | null;
  /** The free-text words, unquoted, and the columns `in:` picked (null: all). */
  words: string[];
  cols: string[] | null;
  /** From repo:, or null. Names without owner; an impossible name for another owner. */
  repos: string[] | null;
  /** From org:/user:, lowercased, or null. */
  owners: string[] | null;
  /** Equality/prefix filters on columns, and date ranges, by column name. */
  eq: Record<string, string[]>;
  ranges: Record<string, Range>;
  /** merge:true|false (commits). */
  merge: boolean | null;
  /** Issues: author:/assignee:/mentions:/commenter: (one role) and involves: (roles null). */
  people: { roles: string[] | null; login: string }[];
  /** Issues: label: (each must be present), is:/state:/type: values, no: values. */
  labels: string[];
  is: string[];
  no: string[];
  /** draft:true|false (pull requests), or null. */
  draft: boolean | null;
  /** Number ranges (comments:), by column. */
  nums: Record<string, Range>;
  /** Qualifiers or values we couldn't read, for a 422. */
  invalid: string[];
}

const DAY = 86_400_000;

/** `2024-01-01`, `2024-01-01T10:00:00Z` → [lo, hi) covering it (a whole day for a bare date). */
function instant(s: string, end: boolean): number | null {
  if (s === "*") return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return end ? t + DAY : t;
  return end ? t + 1 : t;
}

/** GitHub's date syntax: `>d`, `>=d`, `<d`, `<=d`, `a..b`, `d`. */
export function dateRange(v: string): Range {
  let m: RegExpExecArray | null;
  if ((m = /^(>=|<=|>|<)(.+)$/.exec(v))) {
    const [, op, d] = m;
    if (d === undefined) throw new Error(v);
    if (op === ">") return { lo: instant(d, true), hi: null };
    if (op === ">=") return { lo: instant(d, false), hi: null };
    if (op === "<") return { lo: null, hi: instant(d, false) };
    return { lo: null, hi: instant(d, true) };
  }
  if ((m = /^(.+)\.\.(.+)$/.exec(v))) {
    const [, a, b] = m;
    if (a === undefined || b === undefined) throw new Error(v);
    return { lo: instant(a, false), hi: instant(b, true) };
  }
  return { lo: instant(v, false), hi: instant(v, true) };
}

/** `>n`, `>=n`, `<n`, `<=n`, `a..b`, `n` → [lo, hi), or null if unreadable. */
export function numRange(v: string): Range | null {
  const n = (s: string) =>
    s === "*" ? null : /^\d+$/.test(s) ? Number(s) : NaN;
  let m: RegExpExecArray | null;
  let r: Range;
  if ((m = /^(>=|<=|>|<)(\d+)$/.exec(v))) {
    const [, op, digits] = m;
    if (digits === undefined) return null;
    const x = Number(digits);
    r =
      op === ">"
        ? { lo: x + 1, hi: null }
        : op === ">="
          ? { lo: x, hi: null }
          : op === "<"
            ? { lo: null, hi: x }
            : { lo: null, hi: x + 1 };
  } else if ((m = /^(.+)\.\.(.+)$/.exec(v))) {
    const [, a, b] = m;
    if (a === undefined || b === undefined) return null;
    const hi = n(b);
    r = { lo: n(a), hi: hi === null ? null : hi + 1 };
  } else {
    const x = n(v);
    r = { lo: x, hi: x === null ? null : x + 1 };
  }
  return Number.isNaN(r.lo) || Number.isNaN(r.hi) ? null : r;
}

const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;

/**
 * Parse `q`. `fields` maps qualifier names to columns: "eq:<column>" for equality,
 * "range:<column>" for dates. `textColumns` are the FTS columns free text searches, and
 * `inColumns` the ones `in:` may pick.
 */
export function parseMeta(
  q: string,
  fields: Record<string, string>,
  inColumns: string[],
): MetaQuery {
  const out: MetaQuery = {
    match: null,
    words: [],
    cols: null,
    repos: null,
    owners: null,
    eq: {},
    ranges: {},
    merge: null,
    people: [],
    labels: [],
    is: [],
    no: [],
    draft: null,
    nums: {},
    invalid: [],
  };
  const words: string[] = [];
  let cols: string[] | null = null;
  for (const raw of terms(q)) {
    const m = /^([a-z-]+):(.+)$/i.exec(raw);
    const key = m?.[1]?.toLowerCase();
    const val = m?.[2]?.replace(/^"(.*)"$/, "$1") ?? "";
    const spec = key === undefined ? undefined : fields[key];
    if (
      key === undefined ||
      (!spec && !["repo", "org", "user", "in", "merge"].includes(key))
    ) {
      const w = raw.replace(/^"(.*)"$/, "$1");
      if (w && w !== "AND") words.push(w);
      continue;
    }
    if (key === "repo") {
      (out.repos ??= []).push(qualifierHandle(val) ?? `\0${val}`);
    } else if (key === "org" || key === "user")
      (out.owners ??= []).push(val.toLowerCase());
    else if (key === "in") {
      const pick = val
        .toLowerCase()
        .split(",")
        .filter((c) => inColumns.includes(c));
      if (!pick.length) out.invalid.push(raw);
      else cols = [...(cols ?? []), ...pick];
    } else if (key === "merge" || (key === "draft" && fields.draft)) {
      if (val !== "true" && val !== "false") out.invalid.push(raw);
      else out[key] = val === "true";
    } else {
      if (spec === undefined) {
        out.invalid.push(raw);
        continue;
      }
      const [kind, col] = spec.split(":");
      if (col === undefined)
        throw new Error(`search field ${key} has no column: ${spec}`);
      if (kind === "people")
        out.people.push({
          roles: col === "*" ? null : [col],
          login: val.toLowerCase(),
        });
      else if (kind === "label") out.labels.push(val.toLowerCase());
      else if (kind === "is") {
        const v = val.toLowerCase();
        if (!IS_VALUES[col]?.includes(v)) out.invalid.push(raw);
        else out[col === "no" ? "no" : "is"].push(v);
      } else if (kind === "num") {
        const r = numRange(val);
        if (r) out.nums[col] = r;
        else out.invalid.push(raw);
      } else if (kind === "range") {
        try {
          out.ranges[col] = dateRange(val);
        } catch {
          out.invalid.push(raw);
        }
      } else (out.eq[col] ??= []).push(val.toLowerCase());
    }
  }
  out.words = words;
  out.cols = cols ? [...new Set(cols as string[])] : null;
  if (words.length) {
    const scope = cols ? `{${[...new Set(cols)].join(" ")}} : ` : "";
    out.match = words.map((w) => `${scope}${quote(w)}*`).join(" AND ");
  }
  return out;
}

export const REPO_FIELDS: Record<string, string> = {
  pushed: "range:pushed_at",
  created: "range:created_at",
};
export const COMMIT_FIELDS: Record<string, string> = {
  author: "eq:author",
  committer: "eq:committer",
  "author-name": "eq:author_name",
  "author-email": "eq:author_email",
  "committer-name": "eq:committer_name",
  "committer-email": "eq:committer_email",
  "author-date": "range:author_date",
  "committer-date": "range:committer_date",
  hash: "eq:sha",
};

/** Values `is:` (also `state:`, `type:`) and `no:` accept. */
const IS_VALUES: Record<string, string[]> = {
  is: ["issue", "pr", "open", "closed", "merged", "unmerged", "draft"],
  state: ["open", "closed"],
  type: ["issue", "pr"],
  no: ["label", "assignee"],
};
export const ISSUE_FIELDS: Record<string, string> = {
  author: "people:author",
  assignee: "people:assignee",
  mentions: "people:mention",
  commenter: "people:commenter",
  involves: "people:*",
  "review-requested": "people:review_requested",
  draft: "draft:",
  label: "label:",
  is: "is:is",
  state: "is:state",
  type: "is:type",
  no: "is:no",
  comments: "num:comments",
  created: "range:created_at",
  updated: "range:updated_at",
  closed: "range:closed_at",
  merged: "range:merged_at",
};
