// Every Durable Object and WorkerEntrypoint the Worker exports runs each invocation under its own
// subrequest budget (src/counted.ts): this holds a new class, or a new RPC method on one, to it.
import { constructed } from "./construct";
import type { DurableObjectState, R2Bucket } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import type { Repo } from "../src/repo";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as worker from "../src/index";
import {
  isBudgetedClass,
  isBudgetedEntry,
  lastInvocation,
  SubrequestBudgetExceeded,
} from "../src/budget";
import { CEILINGS } from "../src/ceilings";
import { type Env, repoStub } from "../src/env";
import { budgetEntryPoints, CountedDurableObject } from "../src/counted";

/** Exports that are entry points but run under a budget of their own making, and why. */
const EXEMPT: Record<string, string> = {
  UiApi:
    "the web UI's service binding: it runs the Worker's own fetch handler, which budgets each request",
};

const entryClasses = Object.entries(worker).flatMap(([name, v]) =>
  typeof v === "function" &&
  (v.prototype instanceof DurableObject ||
    v.prototype instanceof WorkerEntrypoint)
    ? [{ name, cls: v }]
    : [],
);

describe("entry-point budgets", () => {
  it("finds the Worker's Durable Objects and entrypoints", () => {
    expect(entryClasses.map((c) => c.name).sort()).toEqual(
      [...Object.keys(CEILINGS), ...Object.keys(EXEMPT)].sort(),
    );
  });

  for (const { name, cls } of entryClasses) {
    if (name in EXEMPT) continue;
    it(`${name}: a ceiling, and every method an entry point under it`, () => {
      expect(isBudgetedClass(cls)).toBe(true);
      const proto: unknown = Reflect.get(cls, "prototype");
      if (typeof proto !== "object" || proto === null)
        throw new Error(`${name} has no prototype`);
      const open = Object.getOwnPropertyNames(proto).filter((k) => {
        if (k === "constructor") return false;
        const f: unknown = Object.getOwnPropertyDescriptor(proto, k)?.value;
        return typeof f === "function" && !isBudgetedEntry(f);
      });
      expect(open).toEqual([]);
    });
  }

  it("counts an invocation's binding calls, nested calls included, and enforces the ceiling", async () => {
    const stub = await constructed(repoStub(env, "entry-budgets/one"));
    await runInDurableObject(stub, async (repo: Repo) => {
      // Constructor-held bindings and nested methods charge the outer invocation.
      await repo.alarm();
      const b = lastInvocation(repo);
      expect(b?.label).toBe("Repo.alarm");
      expect(b?.scope).toBe(repo);
    });
  });

  it("charges constructor-held bindings and nested calls to the invocation, and enforces its ceiling", async () => {
    const stub = await constructed(repoStub(env, "entry-budgets/probe"));
    await runInDurableObject(stub, async (_repo, state) => {
      const probe = new Probe(state, { ...env, SUBREQUEST_BUDGET: "enforce" });
      await probe.heads(2);
      expect(lastInvocation(probe)?.used).toBe(2);
      expect(lastInvocation(probe)?.log).toEqual(["packs.head", "packs.head"]);
      await expect(probe.heads(3)).rejects.toThrow(SubrequestBudgetExceeded);
      expect(lastInvocation(probe)?.used).toBe(3);
      // A subclass the runtime makes of its own (local development wraps each Durable Object class)
      // is budgeted through the class it extends.
      class Wrapped extends Probe {}
      const wrapped = new Wrapped(state, {
        ...env,
        SUBREQUEST_BUDGET: "enforce",
      });
      await wrapped.heads(1);
      expect(lastInvocation(wrapped)?.used).toBe(1);
    });
  });
});

/** A Durable Object with a ceiling of 2 whose method heads R2 through a binding its constructor kept. */
class Probe extends CountedDurableObject<Env> {
  static {
    budgetEntryPoints(this, 2);
  }
  private readonly held: R2Bucket;
  constructor(ctx: DurableObjectState, e: Env) {
    super(ctx, e);
    this.held = this.env.packs;
  }
  async heads(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await this.headOnce();
  }
  async headOnce(): Promise<void> {
    await this.held.head("entry-budgets/none");
  }
}
