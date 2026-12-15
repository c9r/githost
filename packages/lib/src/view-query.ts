/**
 * A project view's query: the filter box's text (`is:open assignee:@me label:bug,ui -label:wontfix
 * has:due due:<@today+7d "rate limit"`), parsed, matched against issues, and edited one qualifier
 * at a time by the page's shortcuts (Mine, Assignee, Label, Project).
 *
 * The grammar is design's (program repository, projects/design/views-ux/DIRECTION.md §4), agreed
 * with collab-lead. Search's issue qualifiers keep their names here. It's pure and has no imports,
 * so the web page and the Repo Domain's board read share one parser. `@me` and `@today` stay tokens
 * until a match resolves them against a `Context`.
 *
 * - Words match the title, case aside; `"a phrase"` matches as one.
 * - `key:value` matches a front-matter key, any key, as front matter is loose; a comma is OR
 *   within one key, `-` negates, and space is AND.
 * - `is:open|closed|past-due`, `has:key`, `no:key`; `assignee:`, `label:`, `state:`, `project:`,
 *   `parent:`; dates (`due:`, `start:`, `updated:`) and numbers take `> >= < <= a..b`, and
 *   `during:a..b` matches a span that overlaps the range.
 * - `sort:` isn't a filter: it's lifted out for Display to set.
 * - A malformed token is an error the page shows beside the field. The rest of the query still
 *   applies, so a typo never blanks the page.
 */

/** A date range in days, `lo` inclusive and `hi` exclusive, both `YYYY-MM-DD`; undefined is open. */
export interface DayRange {
  lo: string | undefined;
  hi: string | undefined;
}

export type Cmp =
  | { op: "eq"; values: string[] }
  | { op: "range"; days: DayRange }
  | {
      op: "num";
      lo: number | undefined;
      hi: number | undefined;
      loIncl: boolean;
      hiIncl: boolean;
    };

export type Term =
  | { kind: "text"; text: string; phrase: boolean; neg: boolean }
  | { kind: "is"; value: "open" | "closed" | "past-due"; neg: boolean }
  | { kind: "has"; key: string; neg: boolean } // no:key is has with neg
  | { kind: "field"; key: string; cmp: Cmp; neg: boolean }
  | { kind: "during"; days: DayRange; neg: boolean };

/** One piece of the written query, where it sits in the text. */
export interface Token {
  start: number;
  end: number;
  raw: string;
  neg: boolean;
  /** Lowercased, canonical (`assignees` → `assignee`); undefined for a word or phrase. */
  key: string | undefined;
  value: string;
}

export interface QueryError {
  start: number;
  end: number;
  token: string;
  message: string;
}

export interface Query {
  text: string;
  tokens: Token[];
  terms: Term[];
  errors: QueryError[];
  /** `sort:` typed in the box, for Display; never a filter. */
  sort: string | undefined;
}

/** What a match resolves tokens against. */
export interface Context {
  /** The viewer's login; undefined for nobody signed in, when `@me` matches no one. */
  me: string | undefined;
  /** Today, `YYYY-MM-DD`. */
  today: string;
}

/** An issue as a query sees it. */
export interface Item {
  title: string;
  path: string;
  project: string;
  state: string | null;
  closed: boolean;
  assignees: string[];
  labels: string[];
  parent: { path: string; title: string | null } | null;
  due: string | null;
  start: string | null;
  updated: string | null;
  /** Every other front-matter key, as read; lists as arrays. */
  fields: Record<string, string | string[]>;
}

const ALIASES: Record<string, string> = {
  assignees: "assignee",
  labels: "label",
  status: "state",
};
/** Keys with meaning of their own. Any other key is a front-matter key. */
export const KNOWN_KEYS = [
  "is",
  "has",
  "no",
  "assignee",
  "label",
  "state",
  "project",
  "parent",
  "due",
  "start",
  "updated",
  "during",
  "sort",
] as const;
const DATE_KEYS = new Set(["due", "start", "updated"]);
const IS_VALUES = ["open", "closed", "past-due"] as const;

export const canonicalKey = (key: string): string => {
  const k = key.toLowerCase();
  return ALIASES[k] ?? k;
};

// ---- Tokens -------------------------------------------------------------------------------------

const KEY_RE = /^[A-Za-z_][\w.-]*$/;

/** Split the text into tokens: whitespace outside quotes separates them. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    const start = i;
    let quoted = false;
    while (i < text.length && (quoted || !/\s/.test(text[i]!))) {
      if (text[i] === '"') quoted = !quoted;
      i++;
    }
    const raw = text.slice(start, i);
    let body = raw;
    let neg = false;
    if (body.startsWith("-") && body.length > 1) {
      neg = true;
      body = body.slice(1);
    }
    const colon = body.indexOf(":");
    const key =
      colon > 0 && !body.slice(0, colon).includes('"')
        ? body.slice(0, colon)
        : undefined;
    if (key !== undefined && KEY_RE.test(key))
      out.push({
        start,
        end: i,
        raw,
        neg,
        key: canonicalKey(key),
        value: body.slice(colon + 1),
      });
    else out.push({ start, end: i, raw, neg, key: undefined, value: body });
  }
  return out;
}

/** A value's comma-separated parts, quotes removed; a comma inside quotes stays. */
export function splitValues(value: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim()).filter((v) => v !== "");
}

const unquote = (s: string) =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"')
    ? s.slice(1, -1)
    : s.replace(/"/g, "");

// ---- Dates --------------------------------------------------------------------------------------

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const utc = (s: string) => new Date(`${s}T00:00:00Z`);
const addDays = (s: string, n: number) => {
  const d = utc(s);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};
const addMonths = (s: string, n: number) => {
  const d = utc(s);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  return ymd(d);
};
const validDay = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(utc(s).getTime()) &&
  ymd(utc(s)) === s;

/**
 * A date as the days it covers: a day, a month (`2026-12`), a quarter (`2027-q1`), `@today` with
 * an offset (`@today-7d`, `@today+2w`, `@today+1m`), `@this-month` or `@this-quarter`. Undefined:
 * not a date.
 */
export function dayRange(s: string, today: string): DayRange | undefined {
  const v = s.toLowerCase();
  if (validDay(v)) return { lo: v, hi: addDays(v, 1) };
  let m = /^(\d{4})-(\d{2})$/.exec(v);
  if (m !== null && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    const lo = `${m[1]}-${m[2]}-01`;
    return { lo, hi: addMonths(lo, 1) };
  }
  m = /^(\d{4})-q([1-4])$/.exec(v);
  if (m !== null) {
    const lo = `${m[1]}-${String((Number(m[2]) - 1) * 3 + 1).padStart(2, "0")}-01`;
    return { lo, hi: addMonths(lo, 3) };
  }
  m = /^@today(?:([+-])(\d{1,4})([dwm]))?$/.exec(v);
  if (m !== null) {
    let day = today;
    if (m[1] !== undefined) {
      const n = Number(m[2]) * (m[1] === "-" ? -1 : 1);
      day =
        m[3] === "m"
          ? (() => {
              const d = utc(today);
              const want = d.getUTCDate();
              d.setUTCDate(1);
              d.setUTCMonth(d.getUTCMonth() + n);
              const last = new Date(
                Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
              ).getUTCDate();
              d.setUTCDate(Math.min(want, last));
              return ymd(d);
            })()
          : addDays(today, m[3] === "w" ? n * 7 : n);
    }
    return { lo: day, hi: addDays(day, 1) };
  }
  if (v === "@this-month") {
    const lo = `${today.slice(0, 7)}-01`;
    return { lo, hi: addMonths(lo, 1) };
  }
  if (v === "@this-quarter") {
    const mo = Number(today.slice(5, 7));
    const lo = `${today.slice(0, 4)}-${String(Math.floor((mo - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
    return { lo, hi: addMonths(lo, 3) };
  }
  return undefined;
}

/** A date comparison as days: `>X`, `>=X`, `<X`, `<=X`, `X`, `a..b`, `*..b`, `a..*`. */
function dateCmp(value: string, today: string): DayRange | undefined {
  const dots = value.indexOf("..");
  if (dots >= 0) {
    const a = value.slice(0, dots);
    const b = value.slice(dots + 2);
    const lo =
      a === "*" || a === ""
        ? { lo: undefined, hi: undefined }
        : dayRange(a, today);
    const hi =
      b === "*" || b === ""
        ? { lo: undefined, hi: undefined }
        : dayRange(b, today);
    if (lo === undefined || hi === undefined || (a === "*" && b === "*"))
      return undefined;
    return { lo: lo.lo, hi: hi.hi };
  }
  const m = /^(>=|<=|>|<)?(.+)$/.exec(value);
  if (m === null) return undefined;
  const r = dayRange(m[2]!, today);
  if (r === undefined) return undefined;
  switch (m[1]) {
    case ">":
      return { lo: r.hi, hi: undefined };
    case ">=":
      return { lo: r.lo, hi: undefined };
    case "<":
      return { lo: undefined, hi: r.lo };
    case "<=":
      return { lo: undefined, hi: r.hi };
    default:
      return r;
  }
}

const NUM = /^-?\d+(?:\.\d+)?$/;
function numCmp(value: string): Cmp | undefined {
  const dots = value.indexOf("..");
  if (dots >= 0) {
    const a = value.slice(0, dots);
    const b = value.slice(dots + 2);
    if (
      (a !== "*" && !NUM.test(a)) ||
      (b !== "*" && !NUM.test(b)) ||
      (a === "*" && b === "*")
    )
      return undefined;
    return {
      op: "num",
      lo: a === "*" ? undefined : Number(a),
      hi: b === "*" ? undefined : Number(b),
      loIncl: true,
      hiIncl: true,
    };
  }
  const m = /^(>=|<=|>|<)(.+)$/.exec(value);
  if (m === null || !NUM.test(m[2]!)) return undefined;
  const n = Number(m[2]);
  switch (m[1]) {
    case ">":
      return { op: "num", lo: n, hi: undefined, loIncl: false, hiIncl: true };
    case ">=":
      return { op: "num", lo: n, hi: undefined, loIncl: true, hiIncl: true };
    case "<":
      return { op: "num", lo: undefined, hi: n, loIncl: true, hiIncl: false };
    default:
      return { op: "num", lo: undefined, hi: n, loIncl: true, hiIncl: true };
  }
}

// ---- Parse --------------------------------------------------------------------------------------

/** The most tokens a query applies, and values one token does: the work per item stays bounded. */
export const TERMS_MAX = 32;
export const VALUES_MAX = 20;

/**
 * Parse the filter box's text. Dates are checked for shape against `today` (any day works: only
 * the shape is judged), and resolved again at match time so a saved `@today` moves.
 */
export function parseQuery(text: string, today = "2026-01-01"): Query {
  const all = tokenize(text);
  // Bounded work per item: at most TERMS_MAX tokens and VALUES_MAX values each apply.
  const tokens = all.slice(0, TERMS_MAX);
  const terms: Term[] = [];
  const errors: QueryError[] = [];
  let sort: string | undefined;
  const err = (t: Token, message: string) =>
    errors.push({ start: t.start, end: t.end, token: t.raw, message });
  if ((text.match(/"/g)?.length ?? 0) % 2 === 1) {
    const at = text.lastIndexOf('"');
    errors.push({
      start: at,
      end: text.length,
      token: text.slice(at),
      message: "A quote isn't closed.",
    });
  }
  const over = all[TERMS_MAX];
  if (over !== undefined)
    errors.push({
      start: over.start,
      end: text.length,
      token: text.slice(over.start),
      message: `Only the first ${String(TERMS_MAX)} terms apply.`,
    });
  for (const t of tokens) {
    if (t.key === undefined) {
      const words = unquote(t.value).trim();
      if (words !== "")
        terms.push({
          kind: "text",
          text: words.toLowerCase(),
          phrase: t.value.startsWith('"'),
          neg: t.neg,
        });
      continue;
    }
    const split = splitValues(t.value);
    if (split.length > VALUES_MAX)
      err(t, `Only the first ${String(VALUES_MAX)} values apply.`);
    const values = split.slice(0, VALUES_MAX);
    if (values.length === 0) {
      err(t, `\`${t.key}:\` needs a value.`);
      continue;
    }
    switch (t.key) {
      case "sort":
        sort = values[0]!.toLowerCase();
        break;
      case "is":
        for (const v of values) {
          const lv = v.toLowerCase();
          if ((IS_VALUES as readonly string[]).includes(lv))
            terms.push({
              kind: "is",
              value: lv as (typeof IS_VALUES)[number],
              neg: t.neg,
            });
          else err(t, "`is:` takes open, closed or past-due.");
        }
        break;
      case "has":
      case "no":
        for (const v of values) {
          if (!KEY_RE.test(v))
            err(
              t,
              `\`${t.key}:\` takes a field's name, like \`${t.key}:assignee\`.`,
            );
          else
            terms.push({
              kind: "has",
              key: canonicalKey(v),
              neg: t.key === "no" ? !t.neg : t.neg,
            });
        }
        break;
      case "during": {
        const days =
          values.length === 1 ? dateCmp(values[0]!, today) : undefined;
        if (days === undefined)
          err(
            t,
            "`during:` takes dates, like `during:2026-12..2027-03` or `during:@this-quarter`.",
          );
        else terms.push({ kind: "during", days, neg: t.neg });
        break;
      }
      default: {
        if (DATE_KEYS.has(t.key)) {
          const days =
            values.length === 1 ? dateCmp(values[0]!, today) : undefined;
          if (days === undefined)
            err(
              t,
              `\`${t.key}:\` takes a date, like \`${t.key}:<@today+7d\` or \`${t.key}:2026-12-20\`.`,
            );
          else
            terms.push({
              kind: "field",
              key: t.key,
              cmp: { op: "range", days },
              neg: t.neg,
            });
          break;
        }
        const first = values[0]!;
        if (values.length === 1 && /^(>=|<=|>|<)|\.\./.test(first)) {
          const days = dateCmp(first, today);
          const cmp: Cmp | undefined =
            numCmp(first) ??
            (days !== undefined ? { op: "range", days } : undefined);
          if (cmp === undefined)
            err(t, `\`${first}\` isn't a number or a date to compare with.`);
          else terms.push({ kind: "field", key: t.key, cmp, neg: t.neg });
          break;
        }
        terms.push({
          kind: "field",
          key: t.key,
          cmp: { op: "eq", values },
          neg: t.neg,
        });
      }
    }
  }
  return { text, tokens, terms, errors, sort };
}

// ---- Match --------------------------------------------------------------------------------------

const norm = (s: string) => s.replace(/^@/, "").toLowerCase();
const inDays = (day: string | null, r: DayRange) =>
  day !== null &&
  (r.lo === undefined || day >= r.lo) &&
  (r.hi === undefined || day < r.hi);

/** A key's values on an item, as strings; empty when it has none. */
export function valuesOf(item: Item, key: string): string[] {
  switch (key) {
    case "assignee":
      return item.assignees;
    case "label":
      return item.labels;
    case "state":
      return item.state !== null ? [item.state] : [];
    case "project":
      return [item.project];
    case "parent":
      return item.parent !== null
        ? [
            item.parent.path,
            ...(item.parent.title !== null ? [item.parent.title] : []),
          ]
        : [];
    case "due":
      return item.due !== null ? [item.due] : [];
    case "start":
      return item.start !== null ? [item.start] : [];
    case "updated":
      return item.updated !== null ? [item.updated.slice(0, 10)] : [];
    case "title":
      return [item.title];
    default: {
      const v = item.fields[key];
      return v === undefined
        ? []
        : (Array.isArray(v) ? v : [v]).filter((x) => x !== "");
    }
  }
}

/** One item's values, lowercased once per key, and its searchable text, for one match. */
interface Lowered {
  readonly item: Item;
  readonly keys: Map<string, string[]>;
  hay: string | undefined;
}

function lowered(l: Lowered, key: string): string[] {
  let v = l.keys.get(key);
  if (v === undefined) {
    v = valuesOf(l.item, key).map((x) => x.toLowerCase());
    l.keys.set(key, v);
  }
  return v;
}

/** `want` is lowercased already. */
function eqMatch(
  l: Lowered,
  key: string,
  want: string,
  me: string | undefined,
): boolean {
  const have = lowered(l, key);
  if (key === "assignee") {
    const w = want === "@me" ? me : want;
    if (w === undefined) return false;
    const n = norm(w);
    return have.some((a) => norm(a) === n);
  }
  if (key === "project") {
    const p = want.replace(/^\/+|\/+$/g, "");
    const project = l.item.project.toLowerCase();
    return p === "" || project === p || project.startsWith(`${p}/`);
  }
  if (key === "parent") {
    const w = want.replace(/^\/+/, "");
    return have.some((h) => h.replace(/^\/+/, "") === w);
  }
  return have.some((h) => h === want);
}

function termMatch(
  l: Lowered,
  t: Term,
  wants: readonly string[],
  ctx: Context,
): boolean {
  const item = l.item;
  switch (t.kind) {
    case "text": {
      l.hay ??= `${item.title} ${item.path}`.toLowerCase();
      const hay = l.hay;
      return t.phrase
        ? hay.includes(t.text)
        : t.text.split(/\s+/).every((w) => hay.includes(w));
    }
    case "is":
      return t.value === "open"
        ? !item.closed
        : t.value === "closed"
          ? item.closed
          : !item.closed && item.due !== null && item.due < ctx.today;
    case "has":
      return valuesOf(item, t.key).length > 0;
    case "during": {
      const a = item.start ?? item.due;
      const b = item.due ?? item.start;
      if (a === null || b === null) return false;
      return (
        (t.days.hi === undefined || a < t.days.hi) &&
        (t.days.lo === undefined || b >= t.days.lo)
      );
    }
    case "field": {
      const c = t.cmp;
      if (c.op === "eq") return wants.some((v) => eqMatch(l, t.key, v, ctx.me));
      if (c.op === "range")
        return valuesOf(item, t.key).some((d) =>
          inDays(d.slice(0, 10), c.days),
        );
      return valuesOf(item, t.key).some((s) => {
        if (!NUM.test(s.trim())) return false;
        const n = Number(s);
        return (
          (c.lo === undefined || (c.loIncl ? n >= c.lo : n > c.lo)) &&
          (c.hi === undefined || (c.hiIncl ? n <= c.hi : n < c.hi))
        );
      });
    }
  }
}

/**
 * Does an item pass the query? Every term must (AND); a negated term must not. Dates resolve
 * against `ctx.today` now, so a saved `@today-7d` keeps moving.
 */
export function matches(item: Item, q: Query, ctx: Context): boolean {
  return matcher(q.text, ctx).test(item);
}

/** A compiled matcher, for filtering many items with one parse. */
export function matcher(
  text: string,
  ctx: Context,
): { query: Query; test: (item: Item) => boolean } {
  const query = parseQuery(text, ctx.today);
  // Each term's wanted values lowercased once, not per item.
  const wants = query.terms.map((t) =>
    t.kind === "field" && t.cmp.op === "eq"
      ? t.cmp.values.map((v) => v.toLowerCase())
      : [],
  );
  return {
    query,
    test: (item) => {
      const l: Lowered = { item, keys: new Map(), hay: undefined };
      return query.terms.every(
        (t, i) => termMatch(l, t, wants[i] ?? [], ctx) !== t.neg,
      );
    },
  };
}

// ---- Edit (the shortcuts) -----------------------------------------------------------------------

const quoteIfNeeded = (v: string) =>
  /[\s,"]/.test(v) ? `"${v.replace(/"/g, "")}"` : v;

/** The non-negated values the query sets for a key (`assignee:@me` → ["@me"]). */
export function valuesFor(text: string, key: string): string[] {
  const k = canonicalKey(key);
  return tokenize(text)
    .filter((t) => t.key === k && !t.neg)
    .flatMap((t) => splitValues(t.value));
}

/** Is `key:value` in the query, as a non-negated token (alone or among a comma's values)? */
export function hasQualifier(
  text: string,
  key: string,
  value: string,
): boolean {
  return valuesFor(text, key).some(
    (v) => v.toLowerCase() === value.toLowerCase(),
  );
}

/**
 * The query with every non-negated `key:` token removed and, unless `value` is null, `key:value`
 * appended. Everything else stays as written, spacing included.
 */
export function setQualifier(
  text: string,
  key: string,
  value: string | null,
): string {
  const k = canonicalKey(key);
  let out = "";
  let at = 0;
  for (const t of tokenize(text)) {
    if (t.key === k && !t.neg) {
      out += text.slice(at, t.start);
      at = t.end;
    }
  }
  out = (out + text.slice(at)).replace(/\s{2,}/g, " ").trim();
  return value === null
    ? out
    : `${out}${out !== "" ? " " : ""}${k}:${quoteIfNeeded(value)}`;
}

/** Add or remove one `key:value` (Mine: `assignee:@me`). Adding replaces the key's other values. */
export function toggleQualifier(
  text: string,
  key: string,
  value: string,
): string {
  return hasQualifier(text, key, value)
    ? setQualifier(text, key, null)
    : setQualifier(text, key, value);
}

// ---- Help ---------------------------------------------------------------------------------------

function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j]!;
      d[j] = Math.min(
        d[j]! + 1,
        d[j - 1]! + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return d[b.length]!;
}

/**
 * Keys the query names that no issue here has and that mean nothing of their own (`labl:bug`):
 * not errors, since front matter is loose, but worth a quiet "did you mean". `inUse` is every
 * front-matter key the page knows of.
 */
export function strangeKeys(
  q: Query,
  inUse: readonly string[],
): { key: string; token: Token; suggest: string | undefined }[] {
  const known = new Set<string>([
    ...KNOWN_KEYS,
    ...inUse.map(canonicalKey),
    "title",
  ]);
  const pool = [
    ...new Set([
      ...KNOWN_KEYS.filter((k) => k !== "sort"),
      ...inUse.map(canonicalKey),
    ]),
  ];
  const out: { key: string; token: Token; suggest: string | undefined }[] = [];
  for (const t of q.tokens) {
    const keys =
      t.key === "has" || t.key === "no"
        ? splitValues(t.value).map(canonicalKey)
        : t.key !== undefined
          ? [t.key]
          : [];
    for (const key of keys) {
      if (known.has(key) || out.some((o) => o.key === key)) continue;
      const best = pool
        .map((k) => [k, distance(key, k)] as const)
        .filter(([, n]) => n <= 2)
        .sort((a, b) => a[1] - b[1])[0];
      out.push({ key, token: t, suggest: best?.[0] });
    }
  }
  return out;
}
