// Parsing repository, commit and issue search queries (`q`) into what the Repo DO (src/search/repo.ts) and the accounts D1 (src/search/repos.ts) run: free text
// (FTS5, each term quoted so user input can't inject FTS syntax) and typed filters.
import { ownValue } from "../own";
import { qualifierHandle } from "./names";
import { terms } from "./query";

/** A time range in ms since the epoch: lo inclusive, hi exclusive; undefined for open ends. */
export interface Range {
  lo: number | undefined;
  hi: number | undefined;
}

export interface MetaQuery {
  /** FTS5 MATCH expression, or undefined when the query is qualifiers only. */
  match: string | undefined;
  /** The free-text words, unquoted, and the columns `in:` picked (undefined: all; never empty). */
  words: string[];
  cols: string[] | undefined;
  /** From repo:, or undefined. Names without owner; an impossible name for another owner. */
  repos: string[] | undefined;
  /** From org:/user:, lowercased, or undefined. */
  owners: string[] | undefined;
  /** Equality/prefix filters on columns, and date ranges, by column name. */
  eq: Record<string, string[]>;
  ranges: Record<string, Range>;
  /** merge:true|false (commits). */
  merge: boolean | undefined;
  /** Issues: author:/assignee:/mentions:/commenter: (one role) and involves: (roles undefined: any). */
  people: { roles: string[] | undefined; login: string }[];
  /** Issues: label: (each must be present), is:/state:/type: values, no: values. */
  labels: string[];
  is: string[];
  no: string[];
  /** draft:true|false (pull requests), or undefined. */
  draft: boolean | undefined;
  /** Number ranges (comments:), by column. */
  nums: Record<string, Range>;
  /** Qualifiers or values we couldn't read, for a 422. */
  invalid: string[];
}

const DAY = 86_400_000;

/** `2024-01-01`, `2024-01-01T10:00:00Z` → [lo, hi) covering it (a whole day for a bare date). */
function instant(s: string, end: boolean): number | undefined {
  if (s === "*") return undefined;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return end ? t + DAY : t;
  return end ? t + 1 : t;
}

/** GitHub's date syntax: `>d`, `>=d`, `<d`, `<=d`, `a..b`, `d`. */
export function dateRange(v: string): Range {
  const cmp = /^(>=|<=|>|<)(.+)$/.exec(v);
  if (cmp !== null) {
    const [, op, d] = cmp;
    if (d === undefined) throw new Error(v);
    if (op === ">") return { lo: instant(d, true), hi: undefined };
    if (op === ">=") return { lo: instant(d, false), hi: undefined };
    if (op === "<") return { lo: undefined, hi: instant(d, false) };
    return { lo: undefined, hi: instant(d, true) };
  }
  const span = /^(.+)\.\.(.+)$/.exec(v);
  if (span !== null) {
    const [, a, b] = span;
    if (a === undefined || b === undefined) throw new Error(v);
    return { lo: instant(a, false), hi: instant(b, true) };
  }
  return { lo: instant(v, false), hi: instant(v, true) };
}

/** `>n`, `>=n`, `<n`, `<=n`, `a..b`, `n` → [lo, hi), or undefined if unreadable. */
export function numRange(v: string): Range | undefined {
  const n = (s: string) =>
    s === "*" ? undefined : /^\d+$/.test(s) ? Number(s) : NaN;
  const cmp = /^(>=|<=|>|<)(\d+)$/.exec(v);
  const span = /^(.+)\.\.(.+)$/.exec(v);
  let r: Range;
  if (cmp !== null) {
    const [, op, digits] = cmp;
    if (digits === undefined) return undefined;
    const x = Number(digits);
    r =
      op === ">"
        ? { lo: x + 1, hi: undefined }
        : op === ">="
          ? { lo: x, hi: undefined }
          : op === "<"
            ? { lo: undefined, hi: x }
            : { lo: undefined, hi: x + 1 };
  } else if (span !== null) {
    const [, a, b] = span;
    if (a === undefined || b === undefined) return undefined;
    const hi = n(b);
    r = { lo: n(a), hi: hi === undefined ? undefined : hi + 1 };
  } else {
    const x = n(v);
    r = { lo: x, hi: x === undefined ? undefined : x + 1 };
  }
  return Number.isNaN(r.lo) || Number.isNaN(r.hi) ? undefined : r;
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
    match: undefined,
    words: [],
    cols: undefined,
    repos: undefined,
    owners: undefined,
    eq: {},
    ranges: {},
    merge: undefined,
    people: [],
    labels: [],
    is: [],
    no: [],
    draft: undefined,
    nums: {},
    invalid: [],
  };
  const words: string[] = [];
  let cols: string[] | undefined;
  for (const raw of terms(q)) {
    const m = /^([a-z-]+):(.+)$/i.exec(raw);
    const key = m?.[1]?.toLowerCase();
    const val = m?.[2]?.replace(/^"(.*)"$/, "$1") ?? "";
    const spec = key === undefined ? undefined : ownValue(fields, key);
    if (
      key === undefined ||
      (spec === undefined &&
        !["repo", "org", "user", "in", "merge"].includes(key))
    ) {
      const w = raw.replace(/^"(.*)"$/, "$1");
      if (w !== "" && w !== "AND") words.push(w);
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
      if (pick.length === 0) out.invalid.push(raw);
      else cols = [...(cols ?? []), ...pick];
    } else if (
      key === "merge" ||
      (key === "draft" && fields.draft !== undefined)
    ) {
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
          roles: col === "*" ? undefined : [col],
          login: val.toLowerCase(),
        });
      else if (kind === "label") out.labels.push(val.toLowerCase());
      else if (kind === "is") {
        const v = val.toLowerCase();
        if (!(ownValue(IS_VALUES, col) ?? []).includes(v))
          out.invalid.push(raw);
        else out[col === "no" ? "no" : "is"].push(v);
      } else if (kind === "num") {
        const r = numRange(val);
        if (r !== undefined) out.nums[col] = r;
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
  out.cols = cols !== undefined ? [...new Set(cols)] : undefined;
  if (words.length > 0) {
    const scope = out.cols !== undefined ? `{${out.cols.join(" ")}} : ` : "";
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
