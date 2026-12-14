// The base classes of every Durable Object and WorkerEntrypoint whose invocations have their own
// subrequest budget (charter: every invocation makes a small, fixed number of subrequests).
//
// A class extends CountedDurableObject or CountedEntrypoint and names its ceiling in its header:
//
//   export class Repo extends CountedDurableObject<Env> {
//     static {
//       budgetEntryPoints(this, CEILINGS.Repo);
//     }
//
// The base hands `super` an Env whose bindings charge the invocation running when each call is made
// (src/budget.ts countedEnv), so a helper that keeps a binding from the constructor is counted.
// budgetEntryPoints gives each method (fetch, alarm, every RPC method) a budget of its own per call
// from outside the instance. A class that extends the base without it fails at its first
// construction, and test/entry-budgets.test.ts holds every class index.ts exports to it.

import type {
  DurableObjectState,
  ExecutionContext,
} from "@cloudflare/workers-types";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { BINDINGS } from "./bindings";
import { countedEnv, isBudgetedClass } from "./budget";
import { devAlarms } from "./devclock";

export { budgetEntryPoints } from "./budget";

function unbudgeted(cls: { readonly name: string }): Error {
  return new Error(
    `${cls.name} has no subrequest budget: call budgetEntryPoints(this, CEILINGS.${cls.name}) in a static block of its class`,
  );
}

export class CountedDurableObject<E extends object> extends DurableObject<E> {
  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, countedEnv(env, BINDINGS));
    if (!isBudgetedClass(new.target)) throw unbudgeted(new.target);
    devAlarms(ctx.storage, this, env);
  }
}

export class CountedEntrypoint<E extends object> extends WorkerEntrypoint<E> {
  constructor(ctx: ExecutionContext, env: E) {
    super(ctx, countedEnv(env, BINDINGS));
    if (!isBudgetedClass(new.target)) throw unbudgeted(new.target);
  }
}
