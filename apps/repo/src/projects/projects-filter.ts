// A view's filter (GitHub's Projects filter syntax, docs.github.com "Filtering projects"), parsed and
// matched against a Project's items in its own object: no call, whatever the number of items. What
// doesn't parse is reported (FilterError) and left out; the rest still applies, as GitHub marks a bad
// part and still shows results.
//
// Served: free text (each word in the title), `-` to negate, `a,b` for either, quoted values;
// `is:open|closed|merged|draft|issue|pr`; `assignee:` and `author:` (`@me` the caller); `label:`,
// `repo:`, `milestone:`, `type:`, `parent-issue:`; `updated:` and `created:` with `>`, `<`, `>=`, `<=`,
// `a..b` and `@today` (`@today-7d`); `has:` and `no:` on any field; and a field by its name: a single
// select's option, an iteration's title or `@current|@next|@previous`, a text's value, a number or a
// date with the comparisons above.
import * as Projects from "./projects.ts";

/** One part of a filter: free words, or a qualifier and its values. */
type Term =
  | { readonly kind: "word"; readonly word: string; readonly negate: boolean }
  | {
      readonly kind: "qualifier";
      readonly name: string;
      readonly raw: string;
      readonly values: readonly string[];
      readonly negate: boolean;
    };

/** A filter's words, split on spaces outside quotes; quotes dropped. */
function tokens(filter: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let started = false;
  for (const ch of filter) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

function parse(filter: string): Term[] {
  return tokens(filter).map((t): Term => {
    const negate = t.startsWith("-") && t.length > 1;
    const body = negate ? t.slice(1) : t;
    const colon = body.indexOf(":");
    if (colon <= 0) return { kind: "word", word: body.toLowerCase(), negate };
    const value = body.slice(colon + 1);
    return {
      kind: "qualifier",
      name: body.slice(0, colon).toLowerCase(),
      raw: t,
      values: value.split(",").filter((v) => v !== ""),
      negate,
    };
  });
}

/** What a filter needs of its surroundings: the caller (`@me`) and today (`@today`, `@current`). */
interface FilterScope {
  readonly fields: readonly Projects.FieldVal[];
  readonly callerLogin: string | undefined;
  readonly now: number;
}

type Match = (item: Projects.ItemVal) => boolean;

const DAY = 86_400_000;

const lc = (s: string): string => s.toLowerCase();

/** A field by the name a qualifier gives it: case aside, a hyphen for a space. */
function fieldNamed(
  fields: readonly Projects.FieldVal[],
  name: string,
): Projects.FieldVal | undefined {
  const want = name.replace(/-/g, " ");
  return fields.find(
    (f) => lc(f.name) === name || lc(f.name).replace(/-/g, " ") === want,
  );
}

const factsOf = (i: Projects.ItemVal): Projects.ContentFacts | undefined =>
  Projects.contentFacts(i.content);

function titleOf(i: Projects.ItemVal): string {
  return i.content.type === "DraftIssue"
    ? i.content.draft.title
    : (factsOf(i)?.title ?? "");
}

function assigneesOf(i: Projects.ItemVal): readonly Projects.ProjectPerson[] {
  return i.content.type === "DraftIssue"
    ? i.content.draft.assignees
    : (factsOf(i)?.assignees ?? []);
}

/** When its content last changed: an issue's, or a draft item's own. */
function updatedOf(i: Projects.ItemVal): number {
  return factsOf(i)?.updatedAt ?? i.updatedAt;
}

function createdOf(i: Projects.ItemVal): number {
  return factsOf(i)?.createdAt ?? i.createdAt;
}

/** A day (`YYYY-MM-DD`, `@today`, `@today-7d`, `@today+1w`) as ms at its start, UTC; undefined if none. */
function dayOf(v: string, now: number): number | undefined {
  const today = Math.floor(now / DAY) * DAY;
  const rel = /^@today(?:([+-])(\d{1,4})([dw]))?$/.exec(v);
  if (rel !== null) {
    if (rel[1] === undefined) return today;
    const n = Number(rel[2]) * (rel[3] === "w" ? 7 : 1) * DAY;
    return rel[1] === "+" ? today + n : today - n;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const t = Date.parse(v + "T00:00:00Z");
  return Number.isNaN(t) ? undefined : t;
}

/**
 * A comparison over an ordered value: `>x`, `<x`, `>=x`, `<=x`, `a..b` (either side `*`), or `x`.
 * Undefined when `read` can't read it. `day` compares whole days: `x` is the day x.
 */
function compare(
  v: string,
  read: (s: string) => number | undefined,
  day: boolean,
): ((x: number) => boolean) | undefined {
  const span = day ? DAY : 0;
  const range = /^(.+)\.\.(.+)$/.exec(v);
  if (range !== null) {
    const a = range[1] === "*" ? -Infinity : read(range[1] ?? "");
    const b = range[2] === "*" ? Infinity : read(range[2] ?? "");
    if (a === undefined || b === undefined) return undefined;
    return (x) => x >= a && (day ? x < b + span : x <= b);
  }
  const op = /^(>=|<=|>|<)?(.+)$/.exec(v);
  const at = op?.[2] === undefined ? undefined : read(op[2]);
  if (at === undefined) return undefined;
  // A day's end is the next day's start; a number's is itself.
  const end = at + span;
  switch (op?.[1]) {
    case ">":
      return day ? (x) => x >= end : (x) => x > at;
    case ">=":
      return (x) => x >= at;
    case "<":
      return (x) => x < at;
    case "<=":
      return day ? (x) => x < end : (x) => x <= at;
    default:
      return day ? (x) => x >= at && x < end : (x) => x === at;
  }
}

/** The iteration `@current`, `@next` or `@previous` names today, or one by title. */
function iterationIds(
  f: Projects.FieldVal,
  v: string,
  now: number,
): string[] | undefined {
  const its = [...(f.iteration?.iterations ?? [])].sort((a, b) =>
    a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0,
  );
  const start = (it: Projects.FieldIteration) =>
    Date.parse(it.startDate + "T00:00:00Z");
  const current = its.findIndex(
    (it) => start(it) <= now && now < start(it) + it.duration * DAY,
  );
  const at = (i: number): string[] => {
    const it = its[i];
    return it === undefined ? [] : [it.id];
  };
  if (v === "@current") return at(current);
  if (v === "@next")
    return current >= 0
      ? at(current + 1)
      : at(its.findIndex((it) => start(it) > now));
  if (v === "@previous") {
    if (current >= 0) return at(current - 1);
    const past = its.filter((it) => start(it) + it.duration * DAY <= now);
    return past.length === 0 ? [] : [past[past.length - 1]?.id ?? ""];
  }
  if (v.startsWith("@")) return undefined;
  return its.filter((it) => lc(it.title) === lc(v)).map((it) => it.id);
}

const valueOf = (i: Projects.ItemVal, fieldId: number) =>
  i.values.find((v) => v.fieldId === fieldId);

/** Whether an item has anything in field `f` (`has:` and `no:`). */
function hasValue(i: Projects.ItemVal, f: Projects.FieldVal): boolean {
  const facts = factsOf(i);
  switch (f.dataType) {
    case "TITLE":
      return titleOf(i) !== "";
    case "ASSIGNEES":
      return assigneesOf(i).length > 0;
    case "LABELS":
      return (facts?.labels.length ?? 0) > 0;
    case "MILESTONE":
      return facts?.milestone !== null && facts?.milestone !== undefined;
    case "REPOSITORY":
      return facts !== undefined;
    case "ISSUE_TYPE":
      return facts?.type !== null && facts?.type !== undefined;
    case "PARENT_ISSUE":
      return facts?.parent !== null && facts?.parent !== undefined;
    case "SUB_ISSUES_PROGRESS":
      return (facts?.subIssues.total ?? 0) > 0;
    case "LINKED_PULL_REQUESTS":
      return (facts?.linkedPulls?.length ?? 0) > 0;
    case "REVIEWERS":
      return (facts?.reviewers?.length ?? 0) > 0;
    default:
      return valueOf(i, f.fieldId) !== undefined;
  }
}

/** Aliases a qualifier names a built-in field by (`no:assignee`, `has:label`). */
const BUILT_IN_ALIAS: Readonly<Record<string, Projects.FieldType>> = {
  assignee: "ASSIGNEES",
  assignees: "ASSIGNEES",
  label: "LABELS",
  labels: "LABELS",
  milestone: "MILESTONE",
  repo: "REPOSITORY",
  repository: "REPOSITORY",
  type: "ISSUE_TYPE",
  "parent-issue": "PARENT_ISSUE",
  "sub-issues-progress": "SUB_ISSUES_PROGRESS",
  reviewers: "REVIEWERS",
  "linked-pull-requests": "LINKED_PULL_REQUESTS",
  title: "TITLE",
};

function fieldOfName(
  fields: readonly Projects.FieldVal[],
  name: string,
): Projects.FieldVal | undefined {
  const alias = BUILT_IN_ALIAS[name];
  return alias !== undefined
    ? fields.find((f) => f.dataType === alias)
    : fieldNamed(fields, name);
}

/** One value of a qualifier as a match, or a message why it can't be one. */
function valueMatch(
  name: string,
  v: string,
  scope: FilterScope,
): Match | string {
  const me = (login: string): string =>
    login === "@me" ? (scope.callerLogin ?? "") : login;
  switch (name) {
    case "is":
      switch (lc(v)) {
        case "open":
          return (i) => (factsOf(i)?.state ?? "open") === "open";
        case "closed":
          return (i) => factsOf(i)?.state === "closed";
        case "merged":
          return (i) => factsOf(i)?.merged === true;
        case "draft":
          return (i) =>
            i.content.type === "DraftIssue" || factsOf(i)?.draft === true;
        case "issue":
          return (i) => i.content.type === "Issue";
        case "pr":
          return (i) => i.content.type === "PullRequest";
        default:
          return "is: takes open, closed, merged, draft, issue or pr";
      }
    case "assignee": {
      const want = lc(me(v));
      return (i) => assigneesOf(i).some((p) => lc(p.login) === want);
    }
    case "reviewers": {
      const want = lc(me(v));
      return (i) =>
        factsOf(i)?.reviewers?.some((r) => lc(r.person.login) === want) ===
        true;
    }
    case "author": {
      const want = lc(me(v));
      return (i) =>
        lc(
          i.content.type === "DraftIssue"
            ? i.creator.login
            : (factsOf(i)?.author?.login ?? ""),
        ) === want;
    }
    case "label":
      return (i) =>
        factsOf(i)?.labels.some((l) => lc(l.name) === lc(v)) === true;
    case "repo":
      return (i) => {
        const f = factsOf(i);
        return (
          f !== undefined &&
          (lc(f.owner + "/" + f.repo) === lc(v) || lc(f.repo) === lc(v))
        );
      };
    case "milestone":
      return (i) => lc(factsOf(i)?.milestone?.title ?? "\u0000") === lc(v);
    case "type":
      return (i) => lc(factsOf(i)?.type ?? "\u0000") === lc(v);
    case "parent-issue": {
      const m = /^(?:([^/\s#]+)\/([^/\s#]+))?#?(\d+)$/.exec(v);
      if (m === null)
        return "parent-issue: takes owner/repo#n, or #n in the item's repository";
      const n = Number(m[3]);
      return (i) => {
        const f = factsOf(i);
        return (
          f !== undefined &&
          f.parent === n &&
          (m[1] === undefined ||
            lc(f.owner + "/" + f.repo) === lc(m[1] + "/" + (m[2] ?? "")))
        );
      };
    }
    case "updated":
    case "created": {
      const test = compare(v, (s) => dayOf(s, scope.now), true);
      if (test === undefined)
        return (
          name +
          ": takes a date (YYYY-MM-DD or @today), with >, <, >=, <= or a..b"
        );
      return name === "updated"
        ? (i) => test(updatedOf(i))
        : (i) => test(createdOf(i));
    }
    default:
      return fieldMatch(name, v, scope);
  }
}

/** A field by its name: its option, iteration, text, number or date. */
function fieldMatch(
  name: string,
  v: string,
  scope: FilterScope,
): Match | string {
  const f = fieldNamed(scope.fields, name);
  if (f === undefined) return `there's no field or qualifier named ${name}`;
  switch (f.dataType) {
    case "SINGLE_SELECT": {
      const ids = f.options
        .filter((o) => lc(o.name) === lc(v))
        .map((o) => o.id);
      if (ids.length === 0) return `${f.name} has no option ${v}`;
      return (i) => {
        const val = valueOf(i, f.fieldId);
        return val?.kind === "option" && ids.includes(val.optionId);
      };
    }
    case "ITERATION": {
      const ids = iterationIds(f, v, scope.now);
      if (ids === undefined)
        return `${f.name} takes an iteration's title, @current, @next or @previous`;
      return (i) => {
        const val = valueOf(i, f.fieldId);
        return val?.kind === "iteration" && ids.includes(val.iterationId);
      };
    }
    case "TEXT":
      return (i) => {
        const val = valueOf(i, f.fieldId);
        return val?.kind === "text" && lc(val.text) === lc(v);
      };
    case "NUMBER": {
      const test = compare(
        v,
        (s) =>
          s.trim() === "" || Number.isNaN(Number(s)) ? undefined : Number(s),
        false,
      );
      if (test === undefined)
        return `${f.name} takes a number, with >, <, >=, <= or a..b`;
      return (i) => {
        const val = valueOf(i, f.fieldId);
        return val?.kind === "number" && test(val.number);
      };
    }
    case "DATE": {
      const test = compare(v, (s) => dayOf(s, scope.now), true);
      if (test === undefined)
        return `${f.name} takes a date (YYYY-MM-DD or @today), with >, <, >=, <= or a..b`;
      return (i) => {
        const val = valueOf(i, f.fieldId);
        return (
          val?.kind === "date" && test(Date.parse(val.date + "T00:00:00Z"))
        );
      };
    }
    case "TITLE":
      return (i) => lc(titleOf(i)).includes(lc(v));
    default:
      return `filtering by ${f.name} isn't served yet; use has:/no:`;
  }
}

/** One term as a match, or an error naming its qualifier. */
function termMatch(
  t: Term,
  scope: FilterScope,
): { readonly match: Match } | { readonly error: Projects.FilterError } {
  const neg = (m: Match): { readonly match: Match } => ({
    match: t.negate ? (i) => !m(i) : m,
  });
  if (t.kind === "word") {
    const w = t.word;
    return neg((i) => lc(titleOf(i)).includes(w));
  }
  if (t.name === "has" || t.name === "no") {
    const fs: Projects.FieldVal[] = [];
    for (const v of t.values) {
      const f = fieldOfName(scope.fields, lc(v));
      if (f === undefined)
        return {
          error: { qualifier: t.raw, message: `there's no field named ${v}` },
        };
      fs.push(f);
    }
    if (fs.length === 0)
      return {
        error: { qualifier: t.raw, message: `${t.name}: names a field` },
      };
    const has = t.name === "has";
    return neg((i) => fs.some((f) => hasValue(i, f) === has));
  }
  if (t.values.length === 0)
    return { error: { qualifier: t.raw, message: `${t.name}: needs a value` } };
  const ms: Match[] = [];
  for (const v of t.values) {
    const m = valueMatch(t.name, v, scope);
    if (typeof m === "string")
      return { error: { qualifier: t.raw, message: m } };
    ms.push(m);
  }
  return neg((i) => ms.some((m) => m(i)));
}

/** A filter as one match (every part must hold) and the parts that didn't apply. */
function compile(
  filter: string | null,
  scope: FilterScope,
): { readonly match: Match; readonly errors: readonly Projects.FilterError[] } {
  if (filter === null || filter.trim() === "")
    return { match: () => true, errors: [] };
  const matches: Match[] = [];
  const errors: Projects.FilterError[] = [];
  for (const t of parse(filter)) {
    const got = termMatch(t, scope);
    if ("error" in got) errors.push(got.error);
    else matches.push(got.match);
  }
  return { match: (i) => matches.every((m) => m(i)), errors };
}

export type { FilterScope, Match };
export { compile, fieldNamed, iterationIds, parse, tokens };
