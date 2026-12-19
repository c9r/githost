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
import { literals, pathPattern } from "./subrequests.ts";

/** What matching needs of a route. */
interface Route {
  readonly method: string;
  readonly path: string;
}

/** Each metered class's routes, from its Worker's own table. */
const CLASS_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  ...Repo.OBJECT_ROUTES,
  AccountDomain: Auth.ACCOUNT_ROUTES,
  SessionDomain: Mcp.SESSION_ROUTES,
  EngineDomain: Engine.DOMAIN_ROUTES,
  JobDomain: Engine.JOB_ROUTES,
};

/** Rows and statements. */
export interface Rows {
  readonly read: number;
  readonly written: number;
  readonly statements: number;
}

/** A part's rows, summed over the `runs` of its label in one invocation. */
export interface Part extends Rows {
  readonly runs: number;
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
  /** The trace's start, ms. */
  readonly start: number;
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
  const routes = CLASS_ROUTES[cls];
  if (routes === undefined) return undefined;
  const taken = routes.filter(
    (r) => r.method === method && pathPattern(r.path).test(path),
  );
  if (taken.length === 0) return undefined;
  const best = taken.reduce((a, b) =>
    literals(b.path) > literals(a.path) ? b : a,
  );
  return best.path;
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
  "parts",
  "top",
] as const;

const SQL = `
SELECT start_ms AS start, ${ATTRIBUTES.map((a) => `json_extract(attributes, '$."rows.${a}"') AS "${a}"`).join(", ")}
FROM spans WHERE name = 'rows' ORDER BY start_ms`;

/** Every `rows` span on the counting serve at `base`, in order; `since` (trace ms) drops earlier ones. */
export async function readRows(base: string, since = 0): Promise<Use[]> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: SQL }),
  });
  const body: unknown = await res.json();
  const result: unknown = field(body, "result");
  const columns = field(result, "columns");
  const rows = field(result, "rows");
  if (!Array.isArray(columns) || !Array.isArray(rows))
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)} (is it a counting serve, GITHOST_COUNT_SUBREQUESTS=1?)`,
    );
  const at = (name: string): number => columns.indexOf(name);
  const uses: Use[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const start = Number(row[at("start")]);
    if (start < since) continue;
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
      parts: parts === undefined ? {} : partsOf(JSON.parse(parts)),
      top: topOf(str("top")),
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
    for (const [label, r] of Object.entries(u.parts))
      put(`${u.class} ${label}`, r);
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
    out[k] = {
      read: n("read"),
      written: n("written"),
      statements: n("statements"),
      runs: n("runs"),
    };
  }
  return out;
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
    };
  });
}

/**
 * Where two runs of a use differ: each statement's rows per use in `after` less in `before`, the
 * largest first. What a growth failure names, so its cause is in the message.
 */
export function topGrowth(
  before: readonly Use[],
  after: readonly Use[],
  key: string,
): string[] {
  const per = (uses: readonly Use[]): Map<string, number> => {
    const of = uses.filter((u) => useKey(u) === key);
    const m = new Map<string, number>();
    for (const u of of)
      for (const t of u.top)
        m.set(t.sql, (m.get(t.sql) ?? 0) + (t.read + t.written) / of.length);
    return m;
  };
  const b = per(before);
  return [...per(after)]
    .map(([sql, n]): [string, number] => [sql, n - (b.get(sql) ?? 0)])
    .filter(([, d]) => d > 0)
    .sort(([, x], [, y]) => y - x)
    .slice(0, 3)
    .map(([sql, d]) => `+${String(Math.round(d))} ${sql}`);
}

function field(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;
}
