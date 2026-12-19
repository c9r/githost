// Rows read and written in Durable Object storage, per use, on a counting serve
// (`GITHOST_COUNT_SUBREQUESTS=1 pnpm serve:system`): each invocation's `rows` span
// (packages/lib/src/row-meter.ts), matched to its class's route table, and summed by route, by
// alarm and by queued message kind. Rows are what Durable Objects bill, and nothing else bounds
// them: the charter bounds subrequests by construction, and this is where a use whose rows grow,
// with history or with a change, shows before production (tests/system/rows.test.ts holds them).
import { COUNT_QUERY } from "../../scripts/workers.ts";
import * as Auth from "../../apps/auth/src/routes.ts";
import * as Engine from "../../apps/engine/src/routes.ts";
import * as Mcp from "../../apps/mcp/src/routes.ts";
import * as Repo from "../../apps/repo/src/routes.ts";
import type {
  ObjectRows,
  RowCeiling,
} from "../../packages/lib/src/route-table.ts";
import { literals, pathPattern } from "./subrequests.ts";

/** What matching and holding need of a route. */
interface Route {
  readonly method: string;
  readonly path: string;
  readonly rows?: RowCeiling | undefined;
}

/** Each metered class's routes, from its Worker's own table. */
const CLASS_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  ...Repo.OBJECT_ROUTES,
  AccountDomain: Auth.ACCOUNT_ROUTES,
  SessionDomain: Mcp.SESSION_ROUTES,
  EngineDomain: Engine.DOMAIN_ROUTES,
  JobDomain: Engine.JOB_ROUTES,
};

/** Each metered class's own rows (route-table's ObjectRows), from its Worker's own table. */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  ...Repo.OBJECT_ROWS,
  ...Auth.OBJECT_ROWS,
  ...Engine.OBJECT_ROWS,
};

/** Rows and statements. */
export interface Rows {
  readonly read: number;
  /** Rows written, FTS5's shadow-table rows among them (lib row-meter.ts). */
  readonly written: number;
  readonly statements: number;
  /** How many of `written` FTS5 wrote to its own tables, which no cursor reports; 0 where none. */
  readonly fts?: number;
}

/** One invocation's rows, as its span reports them. */
export interface Use extends Rows {
  readonly class: string;
  /** `fetch`, `alarm`, `webSocketMessage`, `rpc <method>`, or `outside` (no entry point metered). */
  readonly kind: string;
  /** The object's name (or the start of its id). */
  readonly object: string;
  readonly method: string | undefined;
  readonly path: string | undefined;
  /** Subtotals by label within it: `message <type>` for each kind of queued message an alarm ran. */
  readonly parts: Readonly<Record<string, Part>>;
  /** Its costliest statements (text cut short), with their rows: where to look when a use grows. */
  readonly top: readonly (Rows & { readonly sql: string })[];
  /** Its statements whose plans sort, group or scan a table without an index (lib query-plan.ts). */
  readonly plans: readonly Plan[];
  /** The trace's start, ms. */
  readonly start: number;
}

/** A statement a plan flags: its text (one line, cut short) and what it does without an index. */
export interface Plan {
  readonly sql: string;
  /** `sort` (an ORDER BY no index gives), `group` (GROUP BY or DISTINCT), `scan` (a table read whole). */
  readonly kinds: readonly string[];
}

/**
 * Each statement the round ran whose plan sorts, groups or scans without an index, one key per class,
 * kind and statement: `<class> <kind>: <sql>`, sorted.
 */
export function planKeys(uses: readonly Use[]): string[] {
  const keys = new Set<string>();
  for (const u of uses)
    for (const p of u.plans)
      for (const k of p.kinds) keys.add(`${u.class} ${k}: ${p.sql}`);
  return [...keys].sort();
}

/**
 * The round's flagged statements against the list (rows-plans.json), which only shrinks: `fresh`
 * ones aren't on it and fail; `unseen` ones are on it and the round didn't run them, which is a
 * line to delete once the statement is gone or indexed (the round may just not have reached it).
 */
export function planProblems(
  found: readonly string[],
  listed: readonly string[],
): { fresh: string[]; unseen: string[] } {
  const now = new Set(found);
  const was = new Set(listed);
  return {
    fresh: found.filter((k) => !was.has(k)),
    unseen: listed.filter((k) => !now.has(k)),
  };
}

/** A part of a use: its rows over `runs` runs (messages of one type), and what each run is held to. */
export interface Part extends Rows {
  readonly runs: number;
  readonly ceiling: RowCeiling | undefined;
}

/** What a use is counted under: its class and route, or its class and kind. */
export function useKey(u: Use): string {
  if (u.kind !== "fetch") return `${u.class} ${u.kind}`;
  const route = routeOf(u.class, u.method ?? "", u.path ?? "");
  return `${u.class} ${u.method ?? ""} ${route ?? (u.path ?? "") + " (no route)"}`;
}

/** The route of `cls` a request matches: the one with the most literal segments, as the Domains choose. */
export function routeOf(
  cls: string,
  method: string,
  path: string,
): string | undefined {
  return routeFor(cls, method, path)?.path;
}

/** The route itself, as routeOf finds it. */
function routeFor(
  cls: string,
  method: string,
  path: string,
): Route | undefined {
  const routes = CLASS_ROUTES[cls];
  if (routes === undefined) return undefined;
  const taken = routes.filter(
    (r) => r.method === method && pathPattern(r.path).test(path),
  );
  if (taken.length === 0) return undefined;
  const best = taken.reduce((a, b) =>
    literals(b.path) > literals(a.path) ? b : a,
  );
  return best;
}

/** Ceiling plus floor: what a use with both is held to. */
const plus = (a: RowCeiling, b: RowCeiling): RowCeiling => ({
  read: a.read + b.read,
  written: a.written + b.written,
});

const over = (r: Rows, c: RowCeiling, times = 1): boolean =>
  r.read > c.read * times || r.written > c.written * times;

const said = (r: RowCeiling, c: RowCeiling): string =>
  `read ${String(r.read)} of ${String(c.read)}, written ${String(r.written)} of ${String(c.written)}`;

/** A statement with its rows: in a finding, where the rows went. */
export type Statement = Rows & { readonly sql: string };

/**
 * One use the gate fails on, as data: what tests/system/rows.test.ts prints and the pull request's
 * rows check lays out, one line per use (key, measured, ceiling).
 *
 * - `over`: past its declared ceiling (`ceiling`; for a queued message, per message times `runs`).
 * - `undeclared`: reached with no ceiling to hold it to: its class declares no ObjectRows, or its
 *   route or message policy declares no `rows`.
 * - `unrouted`: a request in no route of its class's table.
 * - `grows`: its rows per use on the grown repository past its rows on the fresh one (`was`) by more
 *   than GROWTH; `top` then holds each statement's growth per use, not its whole rows.
 */
export interface Finding {
  readonly key: string;
  readonly kind: "over" | "undeclared" | "unrouted" | "grows";
  readonly read: number;
  readonly written: number;
  readonly ceiling?: RowCeiling;
  readonly runs?: number;
  readonly was?: RowCeiling;
  readonly top: readonly Statement[];
}

/** Costliest first: writes, then reads. */
const costliestFirst = (a: RowCeiling, b: RowCeiling): number =>
  b.written !== a.written ? b.written - a.written : b.read - a.read;

/**
 * Each use held to its declared rows (MECHANISMS.md rule 1): one finding per key, its costliest
 * use, for each use over its ceiling or reached with none. A request: its class's `request` rows
 * plus its route's own. An alarm, outside its messages: its class's `alarm` rows. Each queued
 * message: its type's `rows`, per message. Any other entry point (WebSocket handlers, RPC, rows
 * outside any): its class's `other` rows.
 */
export function findCeilings(uses: readonly Use[]): Finding[] {
  const found = new Map<string, Finding>();
  const add = (f: Finding): void => {
    const id = `${f.kind} ${f.key}`;
    const had = found.get(id);
    if (had === undefined || costliestFirst(had, f) > 0) found.set(id, f);
  };
  const top = (u: Use): Statement[] =>
    [...u.top].sort(costliestFirst).slice(0, 3);
  for (const u of uses) {
    const key = useKey(u);
    const own = OBJECT_ROWS[u.class];
    const measured = { key, read: u.read, written: u.written, top: top(u) };
    if (own === undefined) add({ ...measured, kind: "undeclared" });
    else if (u.kind === "fetch") {
      const route = routeFor(u.class, u.method ?? "", u.path ?? "");
      if (route === undefined) add({ ...measured, kind: "unrouted" });
      else if (route.rows === undefined)
        add({ ...measured, kind: "undeclared" });
      else {
        const ceiling = plus(own.request, route.rows);
        if (over(u, ceiling)) add({ ...measured, kind: "over", ceiling });
      }
    } else if (u.kind === "alarm") {
      const outside = alarmOwn(u);
      if (over(outside, own.alarm))
        add({
          ...measured,
          key: `${key}, outside its messages`,
          read: outside.read,
          written: outside.written,
          kind: "over",
          ceiling: own.alarm,
        });
    } else if (own.other === undefined)
      add({ ...measured, kind: "undeclared" });
    else if (over(u, own.other))
      add({ ...measured, kind: "over", ceiling: own.other });
    for (const [label, p] of Object.entries(u.parts)) {
      const part = {
        key: `${u.class} ${label}`,
        read: p.read,
        written: p.written,
        runs: p.runs,
        top: [],
      };
      if (p.ceiling === undefined) add({ ...part, kind: "undeclared" });
      else if (over(p, p.ceiling, p.runs))
        add({ ...part, kind: "over", ceiling: p.ceiling });
    }
  }
  return [...found.values()];
}

/**
 * How much more a use may read or write on the grown repository: a fraction, and rows besides. A
 * statement that scans what history adds, at even two rows an item, passes it.
 */
export const GROWTH = { fraction: 0.05, rows: 30 };

/**
 * Pack upkeep's uses: its jobs run when the repository's packs call for one (pushes since the last,
 * their sizes), not when the round says, so a round sees none, one or two, over however many packs
 * have gathered. Held to their ceilings when they run, and not compared fresh against grown: that
 * comparison would be red or green by chance.
 */
export const upkeep = (key: string): boolean =>
  /^RepoDomain message packs\//.test(key) ||
  key.startsWith("RepoDomain POST /packs/jobs") ||
  key === "EngineDomain alarm" ||
  key === "EngineDomain POST /jobs";

/** An alarm as its fixed cost alone (its messages are counted under their own keys). */
export const ownCost = (uses: readonly Use[]): Use[] =>
  uses.map((u) => (u.kind === "alarm" ? { ...u, ...alarmOwn(u) } : u));

/** Per key: its mean rows per use. */
function means(uses: readonly Use[]): Map<string, RowCeiling> {
  return new Map(
    summarize(ownCost(uses)).map((x) => [
      x.key,
      {
        read: Math.round(x.read.total / x.uses),
        written: Math.round(x.written.total / x.uses),
      },
    ]),
  );
}

const past = (now: number, was: number): boolean =>
  now > was * (1 + GROWTH.fraction) + GROWTH.rows;

/**
 * Growth the gate doesn't fail on, listed every time it runs (MECHANISMS.md rule 1), so the list
 * shrinks where people can see it as fixes land, and an entry added to rows.json shows in the diff.
 * `why` is rows.json's reason, or pack upkeep's. `was` and `now` are its mean rows per use on the
 * fresh and grown repositories, where both rounds reached it. `grows` says whether it still grows
 * past GROWTH: false is a rows.json entry ready to delete, and undefined means it wasn't measured.
 */
export interface Skipped {
  readonly key: string;
  readonly why: string;
  readonly was?: RowCeiling;
  readonly now?: RowCeiling;
  readonly grows?: boolean;
}

/** What findGrowth fails on, and the known growth it skipped. */
export interface Growth {
  readonly grows: Finding[];
  readonly skipped: Skipped[];
}

const UPKEEP_WHY =
  "pack upkeep: its jobs run when the packs call for one, not when the round says";

/**
 * Each use whose mean rows on the grown repository (`grown`) pass its mean on the fresh one
 * (`fresh`) by more than GROWTH: the storage form of the charter's "no request may make a number
 * of subrequests that grows". Pack upkeep's uses and the growth main already has (`known`,
 * rows.json's `grows`) are skipped, and listed in `skipped` with their numbers.
 */
export function findGrowth(
  fresh: readonly Use[],
  grown: readonly Use[],
  known: Readonly<Record<string, string>> = {},
): Growth {
  const before = means(fresh);
  const after = means(grown);
  const grows: Finding[] = [];
  const skipped = new Map<string, Skipped>();
  for (const [key, now] of after) {
    const was = before.get(key);
    if (was === undefined) continue;
    const growing = past(now.read, was.read) || past(now.written, was.written);
    const why = Object.hasOwn(known, key)
      ? (known[key] ?? "")
      : upkeep(key)
        ? UPKEEP_WHY
        : undefined;
    if (why !== undefined)
      skipped.set(key, { key, why, was, now, grows: growing });
    else if (growing)
      grows.push({
        key,
        kind: "grows",
        read: now.read,
        written: now.written,
        was,
        top: topGrowth(fresh, grown, key),
      });
  }
  for (const [key, why] of Object.entries(known))
    if (!skipped.has(key)) skipped.set(key, { key, why });
  return {
    grows,
    skipped: [...skipped.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

/** A skipped growth as a line of the gate's output. */
export function formatSkipped(s: Skipped): string {
  const numbers =
    s.was === undefined || s.now === undefined
      ? "not measured this run"
      : `read ${String(s.was.read)} → ${String(s.now.read)}, written ${String(s.was.written)} → ${String(s.now.written)}${s.grows === false && s.why !== UPKEEP_WHY ? ", no longer grows: delete its rows.json entry" : ""}`;
  return `${s.key}: ${numbers} (${s.why})`;
}

/** A finding as a line of the gate's output, its statements beneath it. */
export function formatFinding(f: Finding): string {
  const runs = f.runs === undefined ? "" : `, ${String(f.runs)} run(s)`;
  const head =
    f.kind === "grows" && f.was !== undefined
      ? `${f.key}: read ${String(f.was.read)} → ${String(f.read)}, written ${String(f.was.written)} → ${String(f.written)}`
      : f.kind === "over" && f.ceiling !== undefined
        ? `${f.key}${runs}: ${said(f, { read: f.ceiling.read * (f.runs ?? 1), written: f.ceiling.written * (f.runs ?? 1) })}`
        : f.kind === "unrouted"
          ? `${f.key}: in no route table (read ${String(f.read)}, written ${String(f.written)})`
          : `${f.key}${runs}: no rows ceiling (read ${String(f.read)}, written ${String(f.written)})`;
  const sign = f.kind === "grows" ? "+" : "";
  return [
    head,
    ...f.top.map(
      (t) =>
        `    ${sign}${String(t.read)} R ${sign}${String(t.written)} W${(t.fts ?? 0) > 0 ? ` (${sign}${String(t.fts)} FTS5)` : ""} ${t.sql}`,
    ),
  ].join("\n");
}

/**
 * How many of each metered class's routes declare their rows, as a line each. A route with none
 * fails only once a round reaches it, so the rest are held to nothing: this says how many.
 */
export function declaredRoutes(): string[] {
  const line = (name: string, routes: readonly Route[]): string =>
    `${name}: ${String(routes.filter((r) => r.rows !== undefined).length)} of ${String(routes.length)}`;
  return [
    line("every class", Object.values(CLASS_ROUTES).flat()),
    ...Object.entries(CLASS_ROUTES).map(([cls, routes]) => line(cls, routes)),
  ];
}

/** findCeilings, as the gate's lines. */
export function holdCeilings(uses: readonly Use[]): string[] {
  return findCeilings(uses).map(formatFinding);
}

/**
 * One action of the round, whole: every request it made, on every object, and every alarm that ran
 * before the serve went quiet after it (MECHANISMS.md rule 1, "a use that reaches several objects
 * is also held as a whole"). Each object's ceiling allows for all its callers, so their sum is
 * looser than the action; this holds the action itself.
 */
export interface ActionCost {
  readonly name: string;
  readonly read: number;
  readonly written: number;
  /** What the action may cost (rows-world.ts Action's `rows`). */
  readonly rows: RowCeiling;
  /** The design's figure, where the action costs more today (Action's `design`). */
  readonly design?: RowCeiling | undefined;
}

/** Everything `uses` read and wrote, together: an action's whole cost. */
export function wholeRows(uses: readonly Use[]): {
  read: number;
  written: number;
} {
  return {
    read: sum(uses.map((u) => u.read)),
    written: sum(uses.map((u) => u.written)),
  };
}

/** Each action over its own ceiling, as a line. */
export function actionsOver(costs: readonly ActionCost[]): string[] {
  return costs
    .filter((c) => c.read > c.rows.read || c.written > c.rows.written)
    .map(
      (c) =>
        `${c.name}: read ${String(c.read)} of ${String(c.rows.read)}, written ${String(c.written)} of ${String(c.rows.written)}`,
    );
}

/**
 * Each action whose ceiling is above the design's figure, with what it cost: the gap still to
 * close, listed every run so it shrinks visibly. Not a failure: its own ceiling is what holds it.
 */
export function actionsAboveDesign(costs: readonly ActionCost[]): string[] {
  return costs.flatMap(({ name, read, written, design }) =>
    design === undefined
      ? []
      : [
          `${name}: ${String(read)} R ${String(written)} W, where the design says ${String(design.read)} R ${String(design.written)} W`,
        ],
  );
}

/** An alarm's rows outside the messages it ran: its fixed cost. */
export function alarmOwn(u: Use): Rows {
  const parts = Object.values(u.parts);
  return {
    read: u.read - sum(parts.map((p) => p.read)),
    written: u.written - sum(parts.map((p) => p.written)),
    statements: u.statements - sum(parts.map((p) => p.statements)),
  };
}

/**
 * Ceilings to declare for what `uses` reached, from the most each did: the measured most past its
 * floor, and a quarter again with a few rows (reads ten, writes two) for what varies; a use that
 * wrote nothing gets 0 written. What
 * ROWS_CEILINGS=1 prints; whoever declares one decides it, this only measures.
 */
export function suggestCeilings(uses: readonly Use[]): string[] {
  const most = new Map<string, Rows>();
  const take = (key: string, r: Rows): void => {
    const m = most.get(key);
    most.set(key, {
      read: Math.max(m?.read ?? 0, r.read),
      written: Math.max(m?.written ?? 0, r.written),
      statements: 0,
    });
  };
  for (const u of uses) {
    const own = OBJECT_ROWS[u.class];
    const floor = u.kind === "fetch" ? own?.request : undefined;
    const r = u.kind === "alarm" ? alarmOwn(u) : u;
    take(useKey(u), {
      read: Math.max(0, r.read - (floor?.read ?? 0)),
      written: Math.max(0, r.written - (floor?.written ?? 0)),
      statements: 0,
    });
    for (const [label, p] of Object.entries(u.parts))
      take(`${u.class} ${label}`, {
        read: Math.ceil(p.read / p.runs),
        written: Math.ceil(p.written / p.runs),
        statements: 0,
      });
  }
  // What writes nothing today declares none (rule 3: nothing writes when nothing changed).
  const up = (n: number, slack: number, to: number): number =>
    n === 0 && slack < 10 ? 0 : Math.ceil((n * 1.25 + slack) / to) * to;
  return [...most]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, r]) =>
        `${k}: rows: { read: ${String(up(r.read, 10, 10))}, written: ${String(up(r.written, 2, 1))} } (most ${String(r.read)} R, ${String(r.written)} W past its floor)`,
    );
}

/** Each attribute a `rows` span carries, as a column of its own (the collector keeps them as JSON). */
const ATTRIBUTES = [
  "class",
  "kind",
  "object",
  "method",
  "path",
  "read",
  "written",
  "statements",
  "fts",
  "parts",
  "top",
  "plans",
] as const;

const SQL = `
SELECT start_ms AS start, ${ATTRIBUTES.map((a) => `json_extract(attributes, '$."rows.${a}"') AS "${a}"`).join(", ")}
FROM spans WHERE name = 'rows' AND start_ms >= ? ORDER BY start_ms`;

/**
 * The most rows the serve's trace query answers (Miniflare's collector MAX_QUERY_ROWS): it stops there
 * and says nothing, so an answer that long may be cut short.
 */
const TRACE_ROWS = 10_000;

/**
 * Every `rows` span on the counting serve at `base` from `since` (trace ms) on, in order. Throws when
 * the trace answers TRACE_ROWS of them: the rest were cut off, and a use missing from a cut answer
 * would pass unmeasured.
 */
export async function readRows(base: string, since = 0): Promise<Use[]> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: SQL, params: [since] }),
  });
  const body: unknown = await res.json();
  const result: unknown = field(body, "result");
  const columns = field(result, "columns");
  const rows = field(result, "rows");
  if (!Array.isArray(columns) || !Array.isArray(rows))
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)} (is it a counting serve, GITHOST_COUNT_SUBREQUESTS=1?)`,
    );
  if (rows.length >= TRACE_ROWS)
    throw new Error(
      `the serve's trace answered ${String(rows.length)} rows spans from ${String(since)} on, as many as it gives: later ones were cut off. Read a narrower window (readRows's since).`,
    );
  const at = (name: string): number => columns.indexOf(name);
  const uses: Use[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const start = Number(row[at("start")]);
    const str = (k: string): string | undefined => {
      const v: unknown = row[at(k)];
      return typeof v === "string" ? v : undefined;
    };
    const num = (k: string): number => {
      const v: unknown = row[at(k)];
      return typeof v === "number" ? v : 0;
    };
    const parts = str("parts");
    uses.push({
      class: str("class") ?? "?",
      kind: str("kind") ?? "?",
      object: str("object") ?? "",
      method: str("method"),
      path: str("path"),
      read: num("read"),
      written: num("written"),
      statements: num("statements"),
      fts: num("fts"),
      parts: parts === undefined ? {} : partsOf(JSON.parse(parts)),
      top: topOf(str("top")),
      plans: plansOf(str("plans")),
      start,
    });
  }
  return uses;
}

/** The trace's latest time, ms: a mark to read only what follows it (readRows's `since`). */
export async function traceNow(base: string): Promise<number> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: "SELECT max(start_ms) AS t FROM spans" }),
  });
  const rows = field(field(await res.json(), "result"), "rows");
  const t: unknown =
    Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : 0;
  return typeof t === "number" ? t + 1 : 0;
}

/** Uses summed under one key. */
export interface Summary {
  readonly key: string;
  readonly uses: number;
  readonly read: { readonly total: number; readonly max: number };
  readonly written: { readonly total: number; readonly max: number };
}

/**
 * Uses summed by key (route, alarm, RPC), and each queued message kind as a key of its own
 * (`<class> message <type>`), its rows also inside its alarm's.
 */
export function summarize(uses: readonly Use[]): Summary[] {
  const by = new Map<
    string,
    { uses: number; read: number[]; written: number[] }
  >();
  const put = (key: string, r: Rows): void => {
    let s = by.get(key);
    if (s === undefined) {
      s = { uses: 0, read: [], written: [] };
      by.set(key, s);
    }
    s.uses++;
    s.read.push(r.read);
    s.written.push(r.written);
  };
  for (const u of uses) {
    put(useKey(u), u);
    for (const [label, p] of Object.entries(u.parts))
      for (let i = 0; i < p.runs; i++)
        put(`${u.class} ${label}`, {
          read: p.read / p.runs,
          written: p.written / p.runs,
          statements: p.statements / p.runs,
        });
  }
  return [...by]
    .map(([key, s]) => ({
      key,
      uses: s.uses,
      read: { total: sum(s.read), max: Math.max(...s.read) },
      written: { total: sum(s.written), max: Math.max(...s.written) },
    }))
    .sort((a, b) =>
      b.written.total !== a.written.total
        ? b.written.total - a.written.total
        : b.read.total - a.read.total,
    );
}

/** A summary as a Markdown table: per use (mean and most) and in total. */
export function table(summaries: readonly Summary[]): string {
  const mean = (t: number, n: number): string => String(Math.round(t / n));
  return [
    "| Use | Uses | Read, mean | Read, most | Written, mean | Written, most |",
    "|---|--:|--:|--:|--:|--:|",
    ...summaries.map(
      (s) =>
        `| ${s.key} | ${String(s.uses)} | ${mean(s.read.total, s.uses)} | ${String(s.read.max)} | ${mean(s.written.total, s.uses)} | ${String(s.written.max)} |`,
    ),
  ].join("\n");
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

function partsOf(v: unknown): Record<string, Part> {
  const out: Record<string, Part> = {};
  if (typeof v !== "object" || v === null) return out;
  for (const [k, r] of Object.entries(v)) {
    const n = (f: string): number => {
      const x = field(r, f);
      return typeof x === "number" ? x : 0;
    };
    const c = field(r, "ceiling");
    out[k] = {
      read: n("read"),
      written: n("written"),
      statements: n("statements"),
      runs: Math.max(1, n("runs")),
      ceiling:
        typeof c === "object" && c !== null
          ? {
              read: Number(field(c, "read")),
              written: Number(field(c, "written")),
            }
          : undefined,
    };
  }
  return out;
}

function plansOf(text: string | undefined): Plan[] {
  if (text === undefined) return [];
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) return [];
  return v.flatMap((p: unknown) => {
    const sql = field(p, "sql");
    const kinds = field(p, "kinds");
    return typeof sql === "string" && Array.isArray(kinds)
      ? [
          {
            sql,
            kinds: kinds.filter((k): k is string => typeof k === "string"),
          },
        ]
      : [];
  });
}

function topOf(text: string | undefined): (Rows & { sql: string })[] {
  if (text === undefined) return [];
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) return [];
  return v.map((t: unknown) => {
    const n = (f: string): number => {
      const x = field(t, f);
      return typeof x === "number" ? x : 0;
    };
    const sql = field(t, "sql");
    return {
      sql: typeof sql === "string" ? sql : "",
      read: n("read"),
      written: n("written"),
      statements: n("statements"),
      fts: n("fts"),
    };
  });
}

/**
 * Where two runs of a use differ: each statement's rows per use in `after` less in `before`, the
 * largest first (three at most). What a growth failure names, so its cause is in the message.
 */
export function topGrowth(
  before: readonly Use[],
  after: readonly Use[],
  key: string,
): Statement[] {
  const per = (uses: readonly Use[]): Map<string, Rows> => {
    const of = uses.filter((u) => useKey(u) === key);
    const m = new Map<string, Rows>();
    for (const u of of)
      for (const t of u.top) {
        const had = m.get(t.sql) ?? { read: 0, written: 0, statements: 0 };
        m.set(t.sql, {
          read: had.read + t.read / of.length,
          written: had.written + t.written / of.length,
          statements: had.statements + t.statements / of.length,
        });
      }
    return m;
  };
  const b = per(before);
  const none: Rows = { read: 0, written: 0, statements: 0 };
  return [...per(after)]
    .map(([sql, n]): Statement => {
      const was = b.get(sql) ?? none;
      return {
        sql,
        read: Math.round(n.read - was.read),
        written: Math.round(n.written - was.written),
        statements: Math.round(n.statements - was.statements),
      };
    })
    .filter((s) => s.read + s.written > 0)
    .sort((x, y) => y.read + y.written - (x.read + x.written))
    .slice(0, 3);
}

/** What's at `keys` within `v`, or undefined where the way there isn't objects. */
export function field(v: unknown, ...keys: readonly string[]): unknown {
  let at = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}
