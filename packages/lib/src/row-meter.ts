// Rows read and written in a Durable Object's storage, per invocation: what Durable Objects bill,
// counted the way the charter wants subrequests counted, so that a change that adds rows to a use
// shows before it ships (tests/system/rows.ts reads the counts and holds them).
//
// A Domain class is metered with `meterRows(Class)` after its declaration. Each of its entry points
// (fetch, alarm, the WebSocket handlers, and the RPC methods it names) then runs under a meter of its
// own, carried through its awaits by an AsyncLocalStorage, so a request and an alarm that interleave
// in one object are counted apart. While a meter runs:
// - every `sql.exec` keeps its cursor, and when the invocation ends each cursor's `rowsRead` and
//   `rowsWritten` are summed. They are the runtime's own counts, the ones Cloudflare bills, and they
//   grow as a cursor is read, so they're read at the end, not when the statement runs;
// - the key-value API counts as Cloudflare bills it, in its hidden table: a row read per key got (a
//   list, per entry it yields), a row written per key put or deleted;
// - each `setAlarm` is a row written, as Cloudflare bills it;
// - FTS5 writes its shadow tables (`<name>_data`, `_idx`, `_docsize`) through statements of its own,
//   which no cursor counts: an insert into a full-text index reports 1 row written and writes about
//   eight. So a statement that writes a table the index is fed from (the FTS5 table, or a table one of
//   whose triggers names it) is bracketed by SQLite's `total_changes()`, and what it changed beyond its
//   own `changes()` is added to the rows written, and shown apart as `rows.fts`. A trigger's own row
//   is counted twice that way (the cursor has it too), which errs high, the safe side for a ceiling.
//   Counting the shadow tables' rows before and after wouldn't do: FTS5 rewrites rows in place and
//   merges segments away, so the count can fall while hundreds are written;
// - the first time a class runs a statement, its plan is read (`EXPLAIN QUERY PLAN`, with the same
//   bindings, through the unpatched exec: it reads no rows), and one that sorts, groups or scans a
//   table without an index (query-plan.ts) is named on each invocation that runs it, `rows.plans`.
// `meterPart(label, fn)` gives a stretch of an invocation a subtotal of its own: the actor queue's
// drain labels each message by type, so an alarm's rows split by message kind.
//
// Each invocation's count leaves as one trace span, `rows`, whose attributes name everything the
// reader needs (class, kind, method, path, rows, parts, and its costliest statements, `rows.top`), so
// it doesn't depend on how the trace parents it. Locally, Miniflare's collector keeps it beside the subrequest spans.
//
// Off unless the Worker's env has GITHOST_ROW_METER=1 (a counting serve sets it): off, an entry point
// pays one property read and nothing is patched.
//
// What it can't see: statements a fetch's response body runs after the handler returns (a streamed
// body), and those a constructor runs before the isolate's first metered entry. Statements outside
// any meter on an object that has been metered are counted as that object's `outside` invocation,
// so a missing entry point shows rather than hides.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { tracing } from "cloudflare:workers";
import {
  explainable,
  type PlanKind,
  planKinds,
  singleRowTables,
} from "./query-plan.ts";
import {
  type Meter,
  type RowCounts,
  type Slot,
  type Tally,
  store,
  tally,
} from "./row-meter-part.ts";

/** The entry points the runtime calls on a Durable Object. */
const HANDLERS = [
  "fetch",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
] as const;

/**
 * Rows counted outside any meter, by the object's SqlStorage or key-value storage (whichever ran
 * them), reported as the object's next `outside` invocation.
 */
const outside = new WeakMap<object, Tally>();
/** Whether this isolate's storage prototypes are patched yet. */
let patched = false;
/** `sql.exec` as the runtime has it, for the meter's own statements, which count nowhere. */
let rawExec: ((...args: unknown[]) => unknown) | undefined;
/** What each class's statements' plans do without an index, once a statement is explained: by class and text. */
const explained = new Map<string, readonly PlanKind[]>();

/**
 * What `args`' statement does without an index, read from its plan the first time `meter`'s class
 * runs it. Never throws: a statement that can't be explained is taken to do nothing.
 */
function plan(
  exec: (...args: unknown[]) => unknown,
  sql: object,
  meter: Meter,
  args: unknown[],
): readonly PlanKind[] {
  const query = typeof args[0] === "string" ? args[0] : "";
  const key = meter.className + "\0" + query;
  const known = explained.get(key);
  if (known !== undefined) return known;
  let kinds: readonly PlanKind[] = [];
  const text = explainable(query);
  if (text !== undefined)
    try {
      const cursor: unknown = Reflect.apply(exec, sql, [
        "EXPLAIN QUERY PLAN " + text,
        ...args.slice(1),
      ]);
      const rows: unknown =
        typeof cursor === "object" && cursor !== null
          ? Reflect.apply(
              Reflect.get(cursor, "toArray") as () => unknown,
              cursor,
              [],
            )
          : [];
      kinds = planKinds(
        (Array.isArray(rows) ? rows : []).map((r: unknown) =>
          String(
            typeof r === "object" && r !== null ? Reflect.get(r, "detail") : "",
          ),
        ),
        singleRowTables(schema(sql).filter((e) => e.type === "table")),
      );
    } catch {
      kinds = [];
    }
  explained.set(key, kinds);
  return kinds;
}

/** One number from a statement run through the unpatched exec, or undefined if it fails. */
function scalar(
  sql: object,
  query: string,
): Record<string, unknown> | undefined {
  if (rawExec === undefined) return undefined;
  try {
    const cursor: unknown = Reflect.apply(rawExec, sql, [query]);
    const rows: unknown =
      typeof cursor === "object" && cursor !== null
        ? Reflect.apply(
            Reflect.get(cursor, "toArray") as () => unknown,
            cursor,
            [],
          )
        : [];
    const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
    return typeof row === "object" && row !== null
      ? (row as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The tables whose writes reach a full-text index: each FTS5 table, and each table a trigger copies into one. */
function fedTables(sql: object): ReadonlySet<string> {
  const entries = schema(sql);
  const fts = entries
    .filter((e) => e.type === "table" && /\busing\s+fts5\b/i.test(e.sql))
    .map((e) => e.name);
  const fed = new Set(fts);
  for (const e of entries)
    if (e.type === "trigger" && fts.some((f) => mentions(e.sql, f)))
      fed.add(e.table);
  return fed;
}

/** The object's tables and triggers as its schema declares them, read through the unpatched exec. */
function schema(
  sql: object,
): { type: string; name: string; table: string; sql: string }[] {
  if (rawExec === undefined) return [];
  let rows: unknown = [];
  try {
    const cursor: unknown = Reflect.apply(rawExec, sql, [
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'trigger') AND sql IS NOT NULL",
    ]);
    rows =
      typeof cursor === "object" && cursor !== null
        ? Reflect.apply(
            Reflect.get(cursor, "toArray") as () => unknown,
            cursor,
            [],
          )
        : [];
  } catch {
    return [];
  }
  return (Array.isArray(rows) ? rows : []).map((r: unknown) => {
    const get = (k: string): string =>
      typeof r === "object" && r !== null ? String(Reflect.get(r, k)) : "";
    return {
      type: get("type"),
      name: get("name"),
      table: get("tbl_name"),
      sql: get("sql"),
    };
  });
}

/** Whether `query` names `table` as a word (quoted or not). */
function mentions(query: string, table: string): boolean {
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w$])${escaped}(?:$|[^\\w$])`, "i").test(query);
}

/**
 * Settle the meter's pending full-text write, if any: what it changed past its own rows, counted as
 * written and as `fts` (its part's too). Runs before the next statement, and when the invocation ends.
 */
function settle(meter: Meter): void {
  const pending = meter.pending;
  if (pending === undefined) return;
  meter.pending = undefined;
  const row = scalar(
    pending.sql,
    "SELECT total_changes() AS total, changes() AS own",
  );
  const hidden =
    row === undefined
      ? 0
      : Math.max(0, Number(row.total) - pending.before - Number(row.own));
  if (!(hidden > 0)) return;
  for (const t of pending.part === undefined
    ? [meter.direct]
    : [meter.direct, pending.part]) {
    t.written += hidden;
    t.fts += hidden;
  }
  let q = meter.hidden.get(pending.query);
  if (q === undefined) {
    q = tally();
    meter.hidden.set(pending.query, q);
  }
  q.written += hidden;
  q.fts += hidden;
}

/** Whether `query` writes (and so may feed a full-text index). */
const WRITES = /^\s*(?:WITH\b[\s\S]*?\b)?(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

/** Count rows into the running meter (and its part), or else into `owner`'s outside tally. */
function add(
  slot: Slot | undefined,
  owner: object,
  read: number,
  written: number,
): void {
  if (slot === undefined) {
    const t = outside.get(owner);
    if (t !== undefined) {
      t.read += read;
      t.written += written;
      t.statements += 1;
    }
    return;
  }
  for (const t of slot.part === undefined
    ? [slot.meter.direct]
    : [slot.meter.direct, slot.part]) {
    t.read += read;
    t.written += written;
    t.statements += 1;
  }
}

/**
 * Patch the storage API's prototypes once per isolate: `sql.exec`, the key-value API (synchronous
 * and asynchronous) and `setAlarm`. Each patch counts into the running meter, or the object's
 * `outside` tally, and otherwise does exactly what it did.
 */
function patch(storage: DurableObjectStorage): void {
  if (patched) return;
  patched = true;
  const sqlProto: unknown = Object.getPrototypeOf(storage.sql);
  if (typeof sqlProto === "object" && sqlProto !== null) {
    const exec: unknown = Reflect.get(sqlProto, "exec");
    if (typeof exec === "function")
      rawExec = exec as (...a: unknown[]) => unknown;
    if (typeof exec === "function")
      Reflect.set(
        sqlProto,
        "exec",
        function (this: object, ...args: unknown[]): unknown {
          const slot = store.getStore();
          // Its plan before it runs, so no cursor of its own is open while SQLite explains it.
          if (slot !== undefined) {
            const kinds = plan(
              exec as (...a: unknown[]) => unknown,
              this,
              slot.meter,
              args,
            );
            if (kinds.length > 0 && typeof args[0] === "string")
              slot.meter.plans.set(args[0], kinds);
          }
          if (slot !== undefined) {
            settle(slot.meter);
            const query = typeof args[0] === "string" ? args[0] : "";
            if (WRITES.test(query)) {
              slot.meter.fed ??= fedTables(this);
              if ([...slot.meter.fed].some((t) => mentions(query, t))) {
                const row = scalar(this, "SELECT total_changes() AS total");
                if (row !== undefined)
                  slot.meter.pending = {
                    before: Number(row.total),
                    part: slot.part,
                    query,
                    sql: this,
                  };
              }
            }
          }
          let cursor: unknown;
          try {
            cursor = Reflect.apply(exec, this, args);
          } catch (error) {
            // A statement that failed changed nothing that stays.
            if (slot !== undefined) slot.meter.pending = undefined;
            throw error;
          }
          if (!isRowCounts(cursor)) return cursor;
          // In a meter, its count is read when the invocation ends; outside one, as it stands now.
          if (slot !== undefined)
            slot.meter.cursors.push({
              cursor,
              part: slot.part,
              query: typeof args[0] === "string" ? args[0] : "",
            });
          else add(undefined, this, cursor.rowsRead, cursor.rowsWritten);
          return cursor;
        },
      );
  }
  const one = (): [number, number] => [1, 0];
  const keys = (args: unknown[]): number =>
    Array.isArray(args[0]) ? args[0].length : 1;
  countCalls(Object.getPrototypeOf(storage.kv), "kv", {
    get: one,
    put: () => [0, 1],
    delete: () => [0, 1],
    list: one,
  });
  countCalls(Object.getPrototypeOf(storage), "storage", {
    get: (args) => [keys(args), 0],
    put: (args) => [
      0,
      typeof args[0] === "object" && args[0] !== null
        ? Object.keys(args[0]).length
        : 1,
    ],
    delete: (args) => [0, keys(args)],
    list: one,
    setAlarm: () => [0, 1],
  });
}

/**
 * Wrap `proto`'s methods named in `costs`, each counting [read, written] by its arguments. A list
 * counts one row, not one per entry it yields: none of githost's Domains lists keys today.
 */
function countCalls(
  proto: unknown,
  api: string,
  costs: Readonly<Record<string, (args: unknown[]) => [number, number]>>,
): void {
  if (typeof proto !== "object" || proto === null) return;
  for (const [name, cost] of Object.entries(costs)) {
    const original: unknown = Reflect.get(proto, name);
    if (typeof original !== "function") continue;
    Reflect.set(
      proto,
      name,
      function (this: object, ...args: unknown[]): unknown {
        const [read, written] = cost(args);
        const slot = store.getStore();
        add(slot, this, read, written);
        if (slot !== undefined) {
          const key = `${api}.${name}`;
          let t = slot.meter.calls.get(key);
          if (t === undefined) {
            t = tally();
            slot.meter.calls.set(key, t);
          }
          t.read += read;
          t.written += written;
          t.statements += 1;
        }
        const result: unknown = Reflect.apply(original, this, args);
        return result;
      },
    );
  }
}

function isRowCounts(v: unknown): v is RowCounts {
  return (
    typeof v === "object" && v !== null && "rowsRead" in v && "rowsWritten" in v
  );
}

/** End a meter: its cursors summed, its parts and totals as one `rows` span. */
function emit(
  className: string,
  kind: string,
  object: string,
  request: Request | undefined,
  meter: Meter,
): void {
  settle(meter);
  const total = { ...meter.direct };
  // Cursor statements are counted by `add` only for those outside a meter; here, each cursor's.
  const byQuery = new Map<string, Tally>(
    [...meter.hidden].map(([q, t]) => [q, { ...t, statements: 0 }]),
  );
  for (const { cursor, part, query } of meter.cursors) {
    let q = byQuery.get(query);
    if (q === undefined) {
      q = tally();
      byQuery.set(query, q);
    }
    q.read += cursor.rowsRead;
    q.written += cursor.rowsWritten;
    q.statements += 1;
    total.read += cursor.rowsRead;
    total.written += cursor.rowsWritten;
    total.statements += 1;
    if (part !== undefined) {
      part.read += cursor.rowsRead;
      part.written += cursor.rowsWritten;
      part.statements += 1;
    }
  }
  const url = request === undefined ? undefined : new URL(request.url);
  span(
    className,
    kind,
    object,
    request?.method,
    url?.pathname,
    total,
    meter.parts,
    meter.plans,
    [
      ...[...byQuery]
        .sort(([, a], [, b]) => b.read + b.written - (a.read + a.written))
        .slice(0, TOP),
      // Calls (setAlarm, the key-value API) are few, and a write among them is the one to see.
      ...meter.calls,
    ],
  );
}

/** How many of an invocation's costliest statements its span names, and how much of each's text. */
const TOP = 5;
const TOP_TEXT = 160;
/** How much of a flagged statement's text its span names: enough to tell statements apart in a list. */
const PLAN_TEXT = 400;

/** A flagged statement's text as the rows suite's list keys it: one line, cut at PLAN_TEXT. */
function planText(query: string): string {
  return query.replace(/\s+/g, " ").trim().slice(0, PLAN_TEXT);
}

function span(
  className: string,
  kind: string,
  object: string,
  method: string | undefined,
  path: string | undefined,
  total: Tally,
  parts: ReadonlyMap<string, Tally>,
  plans: ReadonlyMap<string, readonly PlanKind[]>,
  top: readonly [string, Tally][] = [],
): void {
  tracing.enterSpan("rows", (s) => {
    s.setAttribute("rows.class", className);
    s.setAttribute("rows.kind", kind);
    s.setAttribute("rows.object", object);
    if (method !== undefined) s.setAttribute("rows.method", method);
    if (path !== undefined) s.setAttribute("rows.path", path);
    s.setAttribute("rows.read", total.read);
    s.setAttribute("rows.written", total.written);
    s.setAttribute("rows.statements", total.statements);
    if (total.fts > 0) s.setAttribute("rows.fts", total.fts);
    if (parts.size > 0)
      s.setAttribute("rows.parts", JSON.stringify(Object.fromEntries(parts)));
    if (plans.size > 0)
      s.setAttribute(
        "rows.plans",
        JSON.stringify(
          [...plans].map(([q, kinds]) => ({ sql: planText(q), kinds })),
        ),
      );
    if (top.length > 0)
      s.setAttribute(
        "rows.top",
        JSON.stringify(
          top.map(([q, t]) => ({
            sql: q.replace(/\s+/g, " ").trim().slice(0, TOP_TEXT),
            ...t,
          })),
        ),
      );
  });
}

/** What meterRows needs of a Durable Object: its state and env, which DurableObject keeps protected. */
function stateOf(
  target: object,
): { storage: DurableObjectStorage; object: string } | undefined {
  const env: unknown = Reflect.get(target, "env");
  if (typeof env !== "object" || env === null) return undefined;
  if (Reflect.get(env, "GITHOST_ROW_METER") !== "1") return undefined;
  const ctx: unknown = Reflect.get(target, "ctx");
  if (typeof ctx !== "object" || ctx === null) return undefined;
  const storage: unknown = Reflect.get(ctx, "storage");
  const id: unknown = Reflect.get(ctx, "id");
  if (typeof storage !== "object" || storage === null) return undefined;
  const name: unknown =
    typeof id === "object" && id !== null ? Reflect.get(id, "name") : undefined;
  return {
    storage: storage as DurableObjectStorage,
    object: typeof name === "string" ? name : String(id).slice(0, 12),
  };
}

/**
 * Meter every invocation of `cls`: its handlers, and the RPC methods named in `rpc`. Call once,
 * after the class's declaration. An entry point called from within another (a handler calling an
 * RPC method on itself) is counted in the outer one's invocation.
 */
function meterRows(
  cls: abstract new (...args: never[]) => object,
  rpc: readonly string[] = [],
): void {
  const proto: unknown = cls.prototype;
  if (typeof proto !== "object" || proto === null) return;
  for (const name of [...HANDLERS, ...rpc]) {
    const original: unknown = Reflect.get(proto, name);
    if (typeof original !== "function") continue;
    const kind = (HANDLERS as readonly string[]).includes(name)
      ? name
      : "rpc " + name;
    Reflect.set(
      proto,
      name,
      function (this: object, ...args: unknown[]): unknown {
        const state =
          store.getStore() === undefined ? stateOf(this) : undefined;
        if (state === undefined) {
          const result: unknown = Reflect.apply(original, this, args);
          return result;
        }
        patch(state.storage);
        // What ran outside any meter since this object's last invocation, as a count of its own.
        const before = tally();
        for (const owner of [
          state.storage.sql,
          state.storage.kv,
          state.storage,
        ]) {
          const t = outside.get(owner);
          if (t !== undefined) {
            before.read += t.read;
            before.written += t.written;
            before.statements += t.statements;
          }
          outside.set(owner, tally());
        }
        if (before.statements > 0)
          span(
            cls.name,
            "outside",
            state.object,
            undefined,
            undefined,
            before,
            new Map(),
            new Map(),
          );
        const meter: Meter = {
          cursors: [],
          direct: tally(),
          calls: new Map(),
          parts: new Map(),
          className: cls.name,
          plans: new Map(),
          fed: undefined,
          pending: undefined,
          hidden: new Map(),
        };
        const request =
          name === "fetch" && args[0] instanceof Request ? args[0] : undefined;
        const done = (): void => {
          emit(cls.name, kind, state.object, request, meter);
        };
        let result: unknown;
        try {
          result = store.run({ meter, part: undefined }, (): unknown => {
            const r: unknown = Reflect.apply(original, this, args);
            return r;
          });
        } catch (error) {
          done();
          throw error;
        }
        if (result instanceof Promise) return result.finally(done);
        done();
        return result;
      },
    );
  }
}

export { meterRows };
