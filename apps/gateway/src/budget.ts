// Subrequest budget (charter: every Worker invocation makes a small, fixed number of
// subrequests). Production enforces Cloudflare's limit; local development doesn't, so the
// Worker counts its own and, in enforce mode, fails past the budget here first.
//
// `budgeted(env, budget)` returns an Env whose bindings count every call: Durable Object stub
// calls (RPC methods and fetch), R2 operations (including multipart parts), service bindings,
// D1 statements and batches, and engine fetches made through `engineFetch`. A stray global `fetch()` inside the request is
// counted too, through AsyncLocalStorage.

import { AsyncLocalStorage } from "node:async_hooks";
import { BodyTooLarge, isStrict, MAX_OUTGOING_BODY } from "./limits";

export const BUDGET = 16;

export class SubrequestBudgetExceeded extends Error {
  constructor(
    readonly used: number,
    readonly limit: number,
    readonly what: string,
  ) {
    super(
      `subrequest budget exceeded: ${what} would be subrequest ${used} of ${limit}`,
    );
    this.name = "SubrequestBudgetExceeded";
  }
}

export class Budget {
  used = 0;
  readonly log: string[] = [];
  /** What the budget is for, e.g. "GET /repo.git/info/refs", for messages. */
  label = "";
  constructor(
    readonly limit = BUDGET,
    readonly enforce = false,
  ) {}
  spend(what: string): void {
    this.used++;
    this.log.push(what);
    if (this.used <= this.limit) return;
    if (this.enforce)
      throw new SubrequestBudgetExceeded(this.used, this.limit, what);
    if (this.used === this.limit + 1)
      console.warn(
        `subrequests over budget (${this.limit}) at ${what} [${this.label}]: ${this.log.join(", ")}`,
      );
  }
}

const als = new AsyncLocalStorage<Budget>();
const budgets = new WeakMap<object, Budget>();

/** Run `fn` with `budget` as the current request's budget (for stray global fetches). */
export function runWith<T>(budget: Budget, fn: () => T): T {
  return als.run(budget, fn);
}

const rawFetch: typeof fetch = globalThis.fetch.bind(globalThis);
let patched = false;
function patchGlobalFetch() {
  if (patched) return;
  patched = true;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const b = als.getStore();
    if (b !== undefined)
      b.spend(
        `fetch ${typeof input === "string" ? input : input instanceof URL ? input.href : input.url}`,
      );
    return rawFetch(input, init);
  };
}

/** A fetch to the engine, counted against the request's budget (one subrequest). */
/**
 * A request to the engine: in production through the ENGINE Container binding (the instance
 * for the repository in the path; counted as a DO call by the budgeted binding), locally to
 * ENGINE_URL (counted here). One subrequest either way.
 */
export async function engineFetch(
  env: object,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const ns = (env as { ENGINE?: DurableObjectNamespace }).ENGINE;
  let res: Response;
  if (ns !== undefined) {
    // The instance for the repository: in the path (`/repos/<repo>/…`), or for `/engine/<area>/…`
    // calls, whose body names it, in the `x-githost-repo` header.
    const repo =
      /^\/repos\/([^/]+)\//.exec(new URL(url).pathname)?.[1] ??
      new Headers(init?.headers).get("x-githost-repo") ??
      "default";
    res = await ns.get(ns.idFromName(repo)).fetch(new Request(url, init));
  } else {
    const b = budgets.get(env) ?? als.getStore();
    b?.spend(`engine ${new URL(url).pathname}`);
    res = await rawFetch(url, init);
  }
  // Strict mode: a Container's outgoing body is capped (bounded bodies).
  const len = Number(res.headers.get("content-length") ?? 0);
  if (isStrict(env) && len > MAX_OUTGOING_BODY) {
    await res.body?.cancel();
    throw new BodyTooLarge(
      `engine response for ${new URL(url).pathname}`,
      MAX_OUTGOING_BODY,
    );
  }
  return res;
}

function counted<T extends object>(
  target: T,
  budget: Budget,
  label: string,
  methods: Set<string> | null,
): T {
  return new Proxy(target, {
    get(t, p, _r): unknown {
      const v: unknown = Reflect.get(t, p, t);
      if (typeof p !== "string" || typeof v !== "function") return v;
      if (
        methods !== null ? !methods.has(p) : p === "then" || p === "constructor"
      )
        return methods !== null ? v.bind(t) : v;
      return (...args: unknown[]): unknown => {
        budget.spend(`${label}.${p}`);
        return Reflect.apply(v, t, args);
      };
    },
  });
}

// resumeMultipartUpload is local (no call to R2); the upload's methods count.
const R2_METHODS = new Set([
  "get",
  "put",
  "head",
  "delete",
  "list",
  "createMultipartUpload",
]);
const R2_UPLOAD_METHODS = new Set(["uploadPart", "complete", "abort"]);

function countedR2(bucket: R2Bucket, budget: Budget, label: string): R2Bucket {
  const wrapped = counted(bucket, budget, label, R2_METHODS);
  return new Proxy(wrapped, {
    get(t, p, r): unknown {
      if (p === "createMultipartUpload" || p === "resumeMultipartUpload") {
        const f = Reflect.get(t, p, r) as (...a: unknown[]) => unknown;
        if (p === "resumeMultipartUpload")
          return (...args: unknown[]) =>
            counted(
              f(...args) as R2MultipartUpload,
              budget,
              `${label}.upload`,
              R2_UPLOAD_METHODS,
            );
        return async (...args: unknown[]) => {
          const up = (await f(...args)) as R2MultipartUpload;
          return counted(up, budget, `${label}.upload`, R2_UPLOAD_METHODS);
        };
      }
      return Reflect.get(t, p, r);
    },
  });
}

function countedNamespace<T extends DurableObjectNamespace>(
  ns: T,
  budget: Budget,
  label: string,
): T {
  return new Proxy(ns, {
    get(t, p): unknown {
      const v: unknown = Reflect.get(t, p, t);
      if (p === "get" || p === "getByName") {
        return (...args: unknown[]) =>
          counted(
            Reflect.apply(v as (...a: unknown[]) => object, t, args),
            budget,
            label,
            null,
          );
      }
      return typeof v === "function"
        ? (...a: unknown[]): unknown => Reflect.apply(v, t, a)
        : v;
    },
  });
}

/**
 * D1: every statement run (`first`, `all`, `run`, `raw`), every `batch` (one subrequest, however
 * many statements) and `exec` count; `prepare`, `bind` and `withSession` are local. Statements
 * stay the runtime's own objects (D1's batch reads their private state), so `prepare` and `bind`
 * return them unproxied and the run methods are counted by wrapping each statement's own.
 */
const D1_RUNS = ["first", "all", "run", "raw"] as const;
function countedStatement(
  st: D1PreparedStatement,
  budget: Budget,
  label: string,
): D1PreparedStatement {
  // Reflect.set is the assignment `st[m] = ...`, typed for a wrapper of any of the four.
  for (const m of D1_RUNS) {
    const f = st[m];
    const run = (...a: unknown[]): unknown => (
      budget.spend(`${label}.${m}`),
      Reflect.apply(f, st, a)
    );
    Reflect.set(st, m, run);
  }
  const bind = st.bind.bind(st);
  Reflect.set(st, "bind", (...a: unknown[]) =>
    countedStatement(bind(...a), budget, label),
  );
  return st;
}

function countedD1<T extends D1Database | D1DatabaseSession>(
  db: T,
  budget: Budget,
  label: string,
): T {
  return new Proxy(db, {
    get(t, p): unknown {
      const v: unknown = Reflect.get(t, p, t);
      if (typeof v !== "function") return v;
      if (p === "prepare")
        return (q: string) =>
          countedStatement(
            (v as D1Database["prepare"]).call(t, q),
            budget,
            label,
          );
      if (p === "withSession")
        return (...a: unknown[]) =>
          countedD1(Reflect.apply(v, t, a) as D1DatabaseSession, budget, label);
      if (p === "batch" || p === "exec")
        return (...a: unknown[]): unknown => (
          budget.spend(`${label}.${p}`),
          Reflect.apply(v, t, a)
        );
      return (...a: unknown[]): unknown => Reflect.apply(v, t, a);
    },
  });
}

export type BindingKind = "durable-object" | "r2" | "service" | "d1";

/**
 * An Env whose every binding counts its calls against `budget`. Bindings are classified by
 * `kinds`, not by shape: RPC stubs (service bindings) answer every property name. An object
 * binding not listed in `kinds` is counted conservatively: every method call is a subrequest.
 */
export function budgeted<E extends object>(
  env: E,
  budget: Budget,
  kinds: Record<string, BindingKind>,
): E {
  patchGlobalFetch();
  const out: Record<string, unknown> = {};
  const entries: [string, unknown][] = Object.entries(env);
  for (const [k, v] of entries) {
    if (v === null || (typeof v !== "object" && typeof v !== "function"))
      out[k] = v;
    else if (kinds[k] === "durable-object")
      out[k] = countedNamespace(v as DurableObjectNamespace, budget, k);
    else if (kinds[k] === "r2") out[k] = countedR2(v as R2Bucket, budget, k);
    else if (kinds[k] === "d1") out[k] = countedD1(v as D1Database, budget, k);
    else out[k] = counted(v, budget, k, null);
  }
  budgets.set(out, budget);
  return out as E;
}

export function budgetOf(env: object): Budget | undefined {
  return budgets.get(env);
}

/** `SUBREQUEST_BUDGET`: "enforce" throws past the budget; anything else only counts. */
export function newBudget(mode: string | undefined): Budget {
  return new Budget(BUDGET, mode === "enforce");
}
