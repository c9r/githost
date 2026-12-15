// The subrequest counter (src/budget.ts): every binding call counts; enforce mode fails past 16.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted, SubrequestBudgetExceeded } from "../src/budget";

describe("subrequest budget", () => {
  it("counts DO stub calls and R2 operations, not namespace lookups", async () => {
    const b = new Budget(16, true);
    const e = budgeted(env, b, {
      REPO: "durable-object",
      packs: "r2",
    });
    const stub = e.REPO.get(e.REPO.idFromName("budget-probe"));
    expect(b.used).toBe(0);
    // Unconstructed, so it answers NotFound: a refused call is still a subrequest.
    await stub.createdId().catch(() => undefined);
    await e.packs.head("nothing");
    expect(b.used).toBe(2);
  });

  it("throws past the budget in enforce mode, and only counts otherwise", async () => {
    const strict = budgeted(env, new Budget(2, true), {
      packs: "r2",
    });
    await strict.packs.head("a");
    await strict.packs.head("b");
    expect(() => strict.packs.head("c")).toThrow(SubrequestBudgetExceeded);
    const counting = new Budget(1, false);
    const loose = budgeted(env, counting, { packs: "r2" });
    await loose.packs.head("a");
    await loose.packs.head("b");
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
