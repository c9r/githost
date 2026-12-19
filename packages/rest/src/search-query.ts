// An issue search's query as repo's reviews read takes it, and a repository search's as its merged
// search takes it (lib/search/read.ts searchIssues and searchRepos): no imports, so their unit test
// runs without the Workers runtime.

/** An inclusive range; null leaves a side open (repo's Reviews.Range). */
export interface Range {
  readonly min: number | null;
  readonly max: number | null;
}

/** An issue search as repo answers it: words in titles, bodies and comments, and the qualifiers it maps onto filters. */
export interface IssueQuery {
  /** The words, without qualifiers; null for none. */
  readonly words: string | null;
  readonly state: "open" | "closed" | "all";
  readonly kind: "issue" | "pull" | null;
  readonly filter: "involved" | "authored" | "all";
  /** author: someone's login (author:@me is `filter`); null for none. */
  readonly author: string | null;
  /** assignee: a login, or "@me"; null for none. */
  readonly assignee: string | null;
  /** no:assignee: none assigned. */
  readonly noAssignee: boolean;
  /** review-requested:, mentions:, commenter: and involves: a login, or "@me"; null for none. */
  readonly requested: string | null;
  readonly mentions: string | null;
  readonly commenter: string | null;
  readonly involves: string | null;
  /**
   * label: each qualifier's names (label:a,b is either), of which an entry carries one; it
   * carries one of every qualifier's. At most MAX_LABELS qualifiers of as many names.
   */
  readonly labels: readonly (readonly string[])[];
  /** no:label: none carried. */
  readonly noLabel: boolean;
  /**
   * parent-issue: `owner/name#n`, a sub-issue of that issue: its repository (a sub-issue is in its
   * parent's, so the search reads that one alone) and its number; null for none.
   */
  readonly parent: { readonly repo: string; readonly number: number } | null;
  /** type: an issue type's name (type:issue and type:pr are `kind`); null for none. */
  readonly issueType: string | null;
  /** has:parent-issue (true) or no:parent-issue (false); undefined for either. */
  readonly hasParent: boolean | undefined;
  /** has:type (true) or no:type (false); undefined for either. */
  readonly typed: boolean | undefined;
  /** has:sub-issues (true) or no:sub-issues (false); undefined for either. */
  readonly subIssues: boolean | undefined;
  /** repo: `owner/name`; null for none. */
  readonly repo: string | null;
  /** user: or org: the login of the account owning its repository; null for any. */
  readonly owner: string | null;
  /** is:merged (true) or is:unmerged (false); undefined for either. */
  readonly merged: boolean | undefined;
  /** is:draft or draft:true (true), draft:false (false); undefined for either. */
  readonly draft: boolean | undefined;
  /** archived:true or archived:false; undefined for either, as GitHub's search has it. */
  readonly archived: boolean | undefined;
  readonly comments: Range | undefined;
  /** updated:, created:, closed: and merged: in ms since the epoch. */
  readonly updated: Range | undefined;
  readonly created: Range | undefined;
  readonly closed: Range | undefined;
  readonly mergedAt: Range | undefined;
  /** Qualifiers repo doesn't answer yet, or whose value didn't read, as typed: searched without them. */
  readonly ignored: readonly string[];
}

const DAY = 86_400_000;

/** The most label: qualifiers a search narrows by, and names in one (repo's MAX_NARROW_LABELS). */
export const MAX_LABELS = 10;

/**
 * A quoted phrase (a colon in it is the phrase's), a qualifier whose value has quoted pieces
 * (label:"good first issue",docs), spaces and all, or a word.
 */
const TOKEN = /"[^"]*"(?=\s|$)|[^\s:"]+:(?:"[^"]*"|[^\s"])+|\S+/g;

/**
 * A query's tokens, without a parenthesis standing alone: gh sends `( what was typed ) repo:…`, and
 * every token has to match anyway, so the group adds nothing. As a word it would match nothing.
 */
const tokensOf = (q: string): string[] =>
  (q.match(TOKEN) ?? []).filter((t) => t !== "(" && t !== ")");

/**
 * `q` as repo's reviews read takes it: is:open, is:closed, is:merged, is:unmerged, is:issue,
 * is:pr and is:draft, state:open and state:closed, type:issue and type:pr (gh's spellings), type:
 * with any other name (an issue type's), parent-issue:owner/name#n (its repository is repo:'s), has: and no: parent-issue, type and sub-issues, author:, assignee:, review-requested:, mentions:, commenter: and involves:
 * (a login or @me; author:@me is `filter`), no:assignee, label: (a name, quoted when it has
 * spaces, or names joined by commas for any of them) and no:label, repo:, user: and org: (an
 * owner's login), draft:, archived:,
 * comments:, and updated:, created:, closed: and merged: (GitHub's ranges: >n, >=n, <n, <=n,
 * a..b with * for open, or n; a bare
 * date is its whole day, in UTC) narrow the read; any other qualifier, one whose value doesn't
 * read, or a second value for one that takes one, is ignored (and said so). `base` is the page's own narrowing: Involving you starts from
 * involves:@me.
 */
export function issueQuery(
  q: string,
  base: Pick<IssueQuery, "filter" | "kind" | "state">,
): IssueQuery {
  let { state, kind, filter } = base;
  let author: string | null = null;
  let assignee: string | null = null;
  let noAssignee = false;
  let requested: string | null = null;
  let mentions: string | null = null;
  let commenter: string | null = null;
  let involves: string | null = null;
  const labels: string[][] = [];
  let noLabel = false;
  let parent: IssueQuery["parent"] = null;
  let issueType: string | null = null;
  let hasParent: boolean | undefined;
  let typed: boolean | undefined;
  let subIssues: boolean | undefined;
  let repo: string | null = null;
  let owner: string | null = null;
  let merged: boolean | undefined;
  let draft: boolean | undefined;
  let archived: boolean | undefined;
  let comments: Range | undefined;
  let updated: Range | undefined;
  let created: Range | undefined;
  let closed: Range | undefined;
  let mergedAt: Range | undefined;
  const words: string[] = [];
  const ignored: string[] = [];
  const once = onceEach();
  for (const t of tokensOf(q)) {
    const m = /^(-?[a-z-]+):(.+)$/i.exec(t);
    if (m === null) {
      words.push(t);
      continue;
    }
    const k = (m[1] ?? "").toLowerCase();
    const quoted = m[2] ?? "";
    const raw = quoted.replaceAll('"', "");
    const v = raw.toLowerCase();
    if (!once(narrows(k, v))) ignored.push(t);
    else if ((k === "is" || k === "state") && (v === "open" || v === "closed"))
      state = v;
    else if (k === "is" && (v === "merged" || v === "unmerged")) {
      state = "closed";
      kind = "pull";
      merged = v === "merged";
    } else if ((k === "is" || k === "type") && v === "issue") kind = "issue";
    else if ((k === "is" || k === "type") && (v === "pr" || v === "pull"))
      kind = "pull";
    else if (k === "is" && v === "draft") draft = true;
    else if (k === "draft" && (v === "true" || v === "false"))
      draft = v === "true";
    else if (k === "archived" && (v === "true" || v === "false"))
      archived = v === "true";
    else if (k === "author" && v === "@me") filter = "authored";
    else if (k === "author" && LOGIN.test(raw)) author = raw;
    else if (k === "assignee" && (v === "@me" || LOGIN.test(raw)))
      assignee = raw;
    else if (k === "no" && v === "assignee") noAssignee = true;
    else if (k === "review-requested" && (v === "@me" || LOGIN.test(raw)))
      requested = raw;
    else if (k === "mentions" && (v === "@me" || LOGIN.test(raw)))
      mentions = raw;
    else if (k === "commenter" && (v === "@me" || LOGIN.test(raw)))
      commenter = raw;
    else if (k === "involves" && (v === "@me" || LOGIN.test(raw)))
      involves = raw;
    else if (k === "no" && v === "label") noLabel = true;
    // Only an issue has a parent, a type or sub-issues.
    else if ((k === "has" || k === "no") && v === "parent-issue") {
      hasParent = k === "has";
      kind = "issue";
    } else if ((k === "has" || k === "no") && v === "type") {
      typed = k === "has";
      kind = "issue";
    } else if ((k === "has" || k === "no") && v === "sub-issues") {
      subIssues = k === "has";
      kind = "issue";
    } else if (
      k === "label" &&
      labelsOf(quoted) !== undefined &&
      labels.length < MAX_LABELS
    )
      labels.push(labelsOf(quoted) ?? []);
    else if (k === "repo" && /^[\w.-]+\/[\w.-]+$/.test(raw)) repo = raw;
    else if ((k === "user" || k === "org") && (v === "@me" || OWNER.test(raw)))
      owner = raw;
    else if (k === "parent-issue" && PARENT.test(raw)) {
      const [, of = "", n = ""] = PARENT.exec(raw) ?? [];
      parent = { repo: of, number: Number(n) };
    } else if (k === "type" && raw.trim() !== "" && raw.length <= 64) {
      // An issue type is an issue's.
      issueType = raw.trim();
      kind = "issue";
    } else if (k === "comments" && rangeOf(raw, countOf) !== undefined)
      comments = rangeOf(raw, countOf);
    else if (k === "updated" && rangeOf(raw, dayOf) !== undefined)
      updated = rangeOf(raw, dayOf);
    else if (k === "created" && rangeOf(raw, dayOf) !== undefined)
      created = rangeOf(raw, dayOf);
    else if (k === "closed" && rangeOf(raw, dayOf) !== undefined)
      closed = rangeOf(raw, dayOf);
    else if (k === "merged" && rangeOf(raw, dayOf) !== undefined)
      mergedAt = rangeOf(raw, dayOf);
    else ignored.push(t);
  }
  // A sub-issue is in its parent's repository: parent-issue: names the one repo: reads.
  if (parent !== null && repo === null) repo = parent.repo;
  return {
    words: words.length > 0 ? words.join(" ") : null,
    state,
    kind,
    filter,
    author,
    assignee,
    noAssignee,
    requested,
    mentions,
    commenter,
    involves,
    labels,
    noLabel,
    parent,
    issueType,
    hasParent,
    typed,
    subIssues,
    repo,
    owner,
    merged,
    draft,
    archived,
    comments,
    updated,
    created,
    closed,
    mergedAt,
    ignored,
  };
}

/**
 * What a qualifier narrows, each with the value it narrows it to. Two qualifiers narrowing one
 * thing to different values can't both be applied. label:, no: and repo: aren't here: labels add
 * up, and the caller reads every repo:.
 */
function narrows(k: string, v: string): readonly (readonly [string, string])[] {
  switch (k) {
    case "is":
    case "state":
    case "type":
      if (v === "open" || v === "closed") return [["state", v]];
      if (v === "issue") return [["kind", "issue"]];
      if (v === "pr" || v === "pull") return [["kind", "pull"]];
      if (v === "merged" || v === "unmerged")
        return [
          ["state", "closed"],
          ["kind", "pull"],
          ["is:merged", v],
        ];
      if (v === "draft") return [["draft", "true"]];
      // Any other type: is an issue type's name, an issue's alone.
      return k === "type"
        ? [
            ["kind", "issue"],
            ["issue-type", v],
          ]
        : [];
    case "label":
    case "no":
    case "has":
    case "repo":
      return [];
    default:
      return [[k === "org" ? "user" : k, v]];
  }
}

/** Whether a query's next qualifier agrees with those before it, which it remembers. */
function onceEach(): (of: ReturnType<typeof narrows>) => boolean {
  const seen = new Map<string, string>();
  return (of) => {
    if (of.some(([what, to]) => (seen.get(what) ?? to) !== to)) return false;
    for (const [what, to] of of) seen.set(what, to);
    return true;
  };
}

/**
 * label:'s names: one, or several joined by commas (a quoted one may hold commas and spaces);
 * undefined when one is blank or there are too many.
 */
function labelsOf(v: string): string[] | undefined {
  const names = (v.match(/(?:"[^"]*"|[^,"])+|(?<=^|,)(?=,|$)/g) ?? []).map(
    (n) => n.replaceAll('"', "").trim(),
  );
  return names.length > MAX_LABELS || names.some((n) => n === "")
    ? undefined
    : names;
}

/** parent-issue:'s value: `owner/name#n`. */
const PARENT = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,15})$/;

/** A person's login, or an agent's `owner/name`. */
const LOGIN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\/[\w.-]+)?$/i;

/** A value's bounds: the first and last of what it names (a count is one number, a day 24 hours). */
type Bounds = { readonly first: number; readonly last: number };

const countOf = (v: string): Bounds | undefined =>
  /^\d{1,9}$/.test(v) ? { first: Number(v), last: Number(v) } : undefined;

/** A date (its whole day, UTC) or a date and time (that instant). */
function dayOf(v: string): Bounds | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const at = Date.parse(v + "T00:00:00Z");
    return Number.isNaN(at) ? undefined : { first: at, last: at + DAY - 1 };
  }
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?$/.test(v)) {
    const at = Date.parse(
      v.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(v) ? v : v + "Z",
    );
    return Number.isNaN(at) ? undefined : { first: at, last: at };
  }
  return undefined;
}

/** GitHub's range syntax over `of`'s values; undefined when it doesn't read. */
function rangeOf(
  v: string,
  of: (v: string) => Bounds | undefined,
): Range | undefined {
  const side = (s: string): Bounds | null | undefined =>
    s === "*" ? null : of(s);
  const two = /^(.+?)\.\.(.+)$/.exec(v);
  if (two !== null) {
    const a = side(two[1] ?? "");
    const b = side(two[2] ?? "");
    if (a === undefined || b === undefined || (a === null && b === null))
      return undefined;
    const r = { min: a?.first ?? null, max: b?.last ?? null };
    return r.min !== null && r.max !== null && r.min > r.max ? undefined : r;
  }
  const op = /^(>=|<=|>|<)?(.+)$/.exec(v);
  const b = of(op?.[2] ?? "");
  if (b === undefined) return undefined;
  switch (op?.[1]) {
    case ">":
      return { min: b.last + 1, max: null };
    case ">=":
      return { min: b.first, max: null };
    case "<":
      return b.first === 0 ? undefined : { min: null, max: b.first - 1 };
    case "<=":
      return { min: null, max: b.last };
    default:
      return { min: b.first, max: b.last };
  }
}

/** A repository search as repo answers it: words in names or descriptions, and the qualifiers it narrows by. */
export interface RepoQuery {
  /** The words, without qualifiers; empty for none. */
  readonly words: string;
  /** in:name or in:description; undefined for either. */
  readonly in: "name" | "description" | undefined;
  /** org: or user:, the owner's login; null for any. */
  readonly owner: string | null;
  /** pushed:, in ms since the epoch. */
  readonly pushed: Range | undefined;
  /** sort:updated, the most recently pushed first; undefined for best match. */
  readonly sort: "updated" | undefined;
  /** Qualifiers repo doesn't answer yet, or whose value didn't read, as typed: searched without them. */
  readonly ignored: readonly string[];
}

/**
 * `q` as repo's merged search takes it: in:name and in:description (in:name,description is either),
 * org: and user: (an owner's login), and pushed: (GitHub's date ranges, as updated: reads them)
 * narrow it, and sort:updated orders it by the latest push; any other qualifier, one whose value
 * doesn't read, or a second value for one, is ignored (and said so).
 */
export function repoQuery(q: string): RepoQuery {
  let where: RepoQuery["in"];
  let owner: string | null = null;
  let pushed: Range | undefined;
  let sort: RepoQuery["sort"];
  const words: string[] = [];
  const ignored: string[] = [];
  const once = onceEach();
  for (const t of tokensOf(q)) {
    const m = /^(-?[a-z-]+):(.+)$/i.exec(t);
    if (m === null) {
      words.push(t);
      continue;
    }
    const k = (m[1] ?? "").toLowerCase();
    const raw = (m[2] ?? "").replaceAll('"', "");
    const places = new Set(raw.toLowerCase().split(","));
    if (!once(narrows(k, raw.toLowerCase()))) ignored.push(t);
    else if (
      k === "in" &&
      [...places].every((p) => p === "name" || p === "description")
    )
      where =
        places.size === 2
          ? undefined
          : places.has("name")
            ? "name"
            : "description";
    else if ((k === "org" || k === "user") && OWNER.test(raw)) owner = raw;
    else if (k === "pushed" && rangeOf(raw, dayOf) !== undefined)
      pushed = rangeOf(raw, dayOf);
    else if (k === "sort" && /^updated(-desc)?$/i.test(raw)) sort = "updated";
    else ignored.push(t);
  }
  return { words: words.join(" "), in: where, owner, pushed, sort, ignored };
}

/** An owner's login: a person's or an organization's. */
const OWNER = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i;
