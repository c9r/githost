// Subrequest budget (charter: every Worker invocation makes a small, fixed number of
// subrequests). Production enforces Cloudflare's limit; local development doesn't, so the
// Worker counts its own and, in enforce mode, fails past the budget here first.
//
// `budgeted(env, budget)` returns an Env whose bindings count every call: Durable Object stub
// calls (RPC methods and fetch), R2 operations (including multipart parts), service bindings,
// D1 statements and batches, and engine fetches made through `engineFetch`. A stray global `fetch()` inside the request is
// counted too, through AsyncLocalStorage.

import type {
  D1Database,
  D1DatabaseSession,
  D1PreparedStatement,
  DurableObjectNamespace,
  R2Bucket,
  R2MultipartUpload,
} from "@cloudflare/workers-types";
import { AsyncLocalStorage } from "node:async_hooks";
import { absentAnswer, type Construction, isUnbuilt } from "./construct";
import {
  engineInbound,
  grantsHeader,
  mintEgress,
  readsNamed,
} from "./engine-auth";
import { localSized } from "./engine-size";
import { NOT_STARTED } from "./container-start";
import { EngineNotUp } from "./engine-up";
import { BodyTooLarge, isStrict, MAX_OUTGOING_BODY } from "./limits";

export { BUDGET, Budget, SubrequestBudgetExceeded } from "./budget-count";
import { BUDGET, Budget } from "./budget-count";
import type { Spender } from "./budget-count";

const als = new AsyncLocalStorage<Budget>();

/** Charges the budget of the invocation running now, if there is one (runWith, budgetEntryPoints). */
const AMBIENT: Spender = { spend: (what) => als.getStore()?.spend(what) };
const budgets = new WeakMap<object, Budget>();

/** Charge one subrequest to the request running now (a Cache API call, which is one). */
export function chargeAmbient(what: string): void {
  als.getStore()?.spend(what);
}

/**
 * Subrequests left to the invocation running now (budgetEntryPoints, runWith); Infinity outside
 * one. The actor queue's drain reads it before each message (domain/queue-ops.ts).
 */
export function budgetLeft(): number {
  const b = als.getStore();
  return b === undefined ? Number.POSITIVE_INFINITY : b.limit - b.used;
}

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

/**
 * A request to the engine: in production through the EngineDomain Container binding (the instance
 * for the repository in the path; counted as a DO call by the budgeted binding), locally to
 * ENGINE_URL (counted here). One subrequest either way.
 *
 * The one door to the engine, so it's where the engine's credentials are set (engine-auth.ts):
 * the engine's inbound key, never INTERNAL_SECRET, and a token for its calls back to /internal
 * that reach only this repository's storage and what the call names. Callers pass neither.
 */
export async function engineFetch(
  env: object,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const ns = (env as { EngineDomain?: DurableObjectNamespace }).EngineDomain;
  const secrets = env as { INTERNAL_SECRET?: string };
  const headers = new Headers(init?.headers);
  // The repository: in the path (`/repos/<repo>/…`), or for `/engine/<area>/…` calls, whose body
  // names it, in the `x-githost-repo` header.
  const named =
    /^\/repos\/([^/]+)\//.exec(new URL(url).pathname)?.[1] ??
    headers.get("x-githost-repo") ??
    undefined;
  const repo = named === undefined ? undefined : decodeURIComponent(named);
  headers.set("x-githost-secret", await engineInbound(secrets));
  headers.delete("x-githost-egress");
  headers.delete("x-githost-egress-grants");
  let body = init?.body;
  const egress =
    repo === undefined
      ? undefined
      : await mintEgress(secrets, repo, readsNamed(headers, body));
  if (egress !== undefined) {
    headers.set("x-githost-egress", egress.token);
    // The grants travel with what they cover: in a JSON body (`egress_grants`) where the call
    // names its packs there, else in a header beside `x-githost-packs`, which grows faster.
    const json = typeof body === "string" ? jsonObject(body) : undefined;
    if (egress.grants.size === 0) {
      // nothing to read besides its own
    } else if (json !== undefined)
      body = JSON.stringify({
        ...json,
        egress_grants: Object.fromEntries(egress.grants),
      });
    else headers.set("x-githost-egress-grants", grantsHeader(egress.grants));
  }
  init = { ...init, headers, ...(body !== undefined ? { body } : {}) };
  let res: Response;
  if (ns !== undefined) {
    // Each repository has its own engine; a call that names none would share one Container
    // across every tenant (notebooks/choke-points.md), so it's a bug, not a fallback.
    if (named === undefined || named === "")
      throw new Error(
        `engineFetch: no repository named for ${new URL(url).pathname}`,
      );
    res = await ns.get(ns.idFromName(named)).fetch(new Request(url, init));
    // Its Container couldn't start (container-start.ts readyOrRefused): EngineNotUp, which every
    // front answers as a 503 with Retry-After.
    if (res.status === 503 && res.headers.get(NOT_STARTED) !== null)
      throw new EngineNotUp(`${named}'s container`, (await res.text()).trim());
  } else {
    const b = budgets.get(env) ?? als.getStore();
    b?.spend(`engine ${new URL(url).pathname}`);
    // No Engine DO: the same sizing by object count, kept here (engine-size.ts).
    const repo = /^\/repos\/([^/]+)\//.exec(new URL(url).pathname)?.[1];
    // A local engine that doesn't answer (still building, or gone) is EngineNotUp: a 503 with
    // Retry-After (engine-up.ts), never a 500 or 502.
    const reach: typeof rawFetch = (input, i) =>
      rawFetch(input, i).catch((e: unknown) => {
        throw new EngineNotUp(new URL(url).origin, e);
      });
    res =
      repo === undefined
        ? await reach(url, init)
        : await localSized(env, repo, url, init, reach);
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

/** A JSON object body, parsed; undefined for anything else. */
function jsonObject(body: string): Record<string, unknown> | undefined {
  if (!body.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function counted<T extends object>(
  target: T,
  budget: Spender,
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

function countedR2(bucket: R2Bucket, budget: Spender, label: string): R2Bucket {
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
  budget: Spender,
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
  budget: Spender,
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
  budget: Spender,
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

export type { BindingKind } from "./bindings";
import type { BindingKind } from "./bindings";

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
  const out = countEnv(env, budget, kinds);
  budgets.set(out, budget);
  return out;
}

function countEnv<E extends object>(
  env: E,
  budget: Spender,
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
  return out as E;
}

export function budgetOf(env: object): Budget | undefined {
  return budgets.get(env);
}

/** `SUBREQUEST_BUDGET`: "enforce" throws past the budget; anything else only counts. */
export function newBudget(mode: string | undefined): Budget {
  return new Budget(BUDGET, mode === "enforce");
}

/**
 * An Env for a Durable Object or a WorkerEntrypoint, for its `super(ctx, env)`: each binding call
 * counts against the budget of the invocation running when the call is made (budgetEntryPoints),
 * so a helper that keeps a binding from the constructor is counted too. A call made outside any
 * invocation (in the constructor itself) isn't counted.
 */
export function countedEnv<E extends object>(
  env: E,
  kinds: Record<string, BindingKind>,
): E {
  return countEnv(env, AMBIENT, kinds);
}

/** A string setting of the instance's Env (its `env` is protected, so it's read by name). */
function setting(
  instance: object,
  key: "SUBREQUEST_BUDGET" | "AUDIT",
): string | undefined {
  const env: unknown = Reflect.get(instance, "env");
  if (typeof env !== "object" || env === null) return undefined;
  const v: unknown = Reflect.get(env, key);
  return typeof v === "string" ? v : undefined;
}

const finished = new WeakMap<object, Budget>();
const budgetedClasses = new WeakSet<object>();
const entries = new WeakSet<object>();

/**
 * Whether budgetEntryPoints has given `cls`, or a class it extends, its budgets. The runtime may
 * construct a subclass of its own: local development's wraps each Durable Object class.
 */
export function isBudgetedClass(cls: object): boolean {
  for (let c: object | null = cls; c !== null; c = Reflect.getPrototypeOf(c))
    if (budgetedClasses.has(c)) return true;
  return false;
}

/** Whether `f` is a method budgetEntryPoints made an entry point (for the coverage test). */
export function isBudgetedEntry(f: unknown): boolean {
  return typeof f === "function" && entries.has(f);
}

/** The budget of the instance's most recent finished invocation (for tests). */
export function lastInvocation(instance: object): Budget | undefined {
  return finished.get(instance);
}

/**
 * Give each invocation of `cls` (a Durable Object or a WorkerEntrypoint) a budget of `limit`
 * subrequests. Every method on its prototype (fetch, alarm, each RPC method), called from outside
 * the instance, runs under a new Budget that its countedEnv charges; a call from inside an
 * invocation runs under that invocation's. SUBREQUEST_BUDGET "enforce" (serve, tests) throws past
 * the limit; otherwise going past it is logged, as for the Worker's git routes.
 */
export function budgetEntryPoints(
  cls: { readonly prototype: object; readonly name: string },
  limit: number,
  /** Explicit construction (src/construct.ts): calls on an unconstructed instance answer as absent. */
  construction?: Construction,
): void {
  const proto = cls.prototype;
  const name = cls.name;
  const constructs = new Set(construction?.constructs ?? []);
  budgetedClasses.add(cls);
  for (const key of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    const f: unknown = d?.value;
    if (key === "constructor" || d === undefined || typeof f !== "function")
      continue;
    const guarded = construction !== undefined && !constructs.has(key);
    const entry = function (this: unknown, ...args: unknown[]): unknown {
      // A method passed on unbound (no instance) or called within an invocation: no new budget.
      if (
        typeof this !== "object" ||
        this === null ||
        als.getStore()?.scope === this
      )
        return Reflect.apply(f, this, args);
      // A call from outside on a DO nothing has constructed: absent, nothing written (src/construct.ts).
      if (guarded && isUnbuilt(this))
        return construction.absent !== undefined
          ? construction.absent(key)
          : absentAnswer(name, key);
      const budget = new Budget(
        limit,
        setting(this, "SUBREQUEST_BUDGET") === "enforce",
      );
      budget.label = `${name}.${key}`;
      budget.scope = this;
      const done = (): void => {
        finished.set(this, budget);
        // test:api's subrequest audit (tests/api/audit.ts) reads these from serve's log.
        if (setting(this, "AUDIT") === "1")
          console.log(`audit do ${budget.label} ${budget.used}`);
      };
      return als.run(budget, () => {
        const r: unknown = Reflect.apply(f, this, args);
        if (!(r instanceof Promise)) {
          done();
          return r;
        }
        return r.finally(done);
      });
    };
    entries.add(entry);
    Object.defineProperty(proto, key, { ...d, value: entry });
  }
}
