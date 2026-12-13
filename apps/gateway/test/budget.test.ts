// The subrequest counter (src/budget.ts): every binding call counts; enforce mode fails past 16.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted, SubrequestBudgetExceeded } from "../src/budget";
import type { Env } from "../src/env";

describe("subrequest budget", () => {
  it("counts DO stub calls and R2 operations, not namespace lookups", async () => {
    const b = new Budget(16, true);
    const e = budgeted(env as unknown as Env, b, {
      REGISTRY: "durable-object",
      PACKS: "r2",
    });
    const stub = e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
    expect(b.used).toBe(0);
    await stub.accountsForWrite(["nope"]);
    await e.PACKS.head("nothing");
    expect(b.used).toBe(2);
  });

  it("throws past the budget in enforce mode, and only counts otherwise", async () => {
    const strict = budgeted(env as unknown as Env, new Budget(2, true), {
      PACKS: "r2",
    });
    await strict.PACKS.head("a");
    await strict.PACKS.head("b");
    expect(() => strict.PACKS.head("c")).toThrow(SubrequestBudgetExceeded);
    const counting = new Budget(1, false);
    const loose = budgeted(env as unknown as Env, counting, { PACKS: "r2" });
    await loose.PACKS.head("a");
    await loose.PACKS.head("b");
    expect(counting.used).toBe(2);
  });

  it("reports the count on every response", async () => {
    const res = await SELF.fetch("http://h/acceptance/repos/none/log", {
      headers: { authorization: "Bearer test-admin" },
    });
    await res.text();
    expect(res.headers.get("x-githost-subrequests")).toBe("1");
  });
});
