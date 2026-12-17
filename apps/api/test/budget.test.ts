// api's run-time subrequest budget (@githost/lib/subrequest-budget): what counts, what doesn't, and that the call
// past the limit throws instead of being made.
import { describe, expect, it } from "vitest";
import {
  Budget,
  SubrequestBudgetExceeded,
  budgeted,
} from "@githost/lib/subrequest-budget";
import { apiMaxSubrequests } from "../src/routes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** Bindings shaped as the runtime's, each call recorded. */
function bindings() {
  const made: string[] = [];
  const stub = {
    fetch: (url: string) => {
      made.push("fetch " + url);
      return Promise.resolve(new Response("ok"));
    },
    rpc: () => {
      made.push("rpc");
      return Promise.resolve(1);
    },
  };
  const statement = {
    bind: () => statement,
    first: () => {
      made.push("first");
      return Promise.resolve(null);
    },
    all: () => {
      made.push("all");
      return Promise.resolve({ results: [] });
    },
  };
  const d1 = {
    prepare: () => statement,
    batch: () => {
      made.push("batch");
      return Promise.resolve([]);
    },
    withSession: () => d1,
  };
  const env = {
    RepoDomain: {
      idFromName: (n: string) => ({ name: n }),
      get: () => stub,
      getByName: () => stub,
    },
    RepoService: stub,
    directory: d1,
    AnonLimiter: {
      limit: () => {
        made.push("limit");
        return Promise.resolve({ success: true });
      },
    },
    SERVICE_KEYS: "keys",
  };
  return { env, made };
}

describe("the subrequest budget", () => {
  it("counts stub and service calls, D1 statements and batches, and limiter calls; naming, preparing and binding are free", async () => {
    const { env, made } = bindings();
    const budget = new Budget(100);
    const e = budgeted(env, budget);
    expect(e.SERVICE_KEYS).toBe("keys");
    e.RepoDomain.idFromName("r1");
    const stub = e.RepoDomain.getByName();
    expect(budget.used).toBe(0);
    await stub.fetch("https://r/1");
    await stub.rpc();
    await e.RepoService.fetch("https://s/1");
    const st = e.directory.prepare().bind().bind();
    expect(budget.used).toBe(3);
    await st.first();
    await e.directory.withSession().prepare().all();
    await e.directory.batch();
    await e.AnonLimiter.limit();
    expect(budget.used).toBe(7);
    expect(made).toEqual([
      "fetch https://r/1",
      "rpc",
      "fetch https://s/1",
      "first",
      "all",
      "batch",
      "limit",
    ]);
  });

  it("hands the runtime its own objects: a batch gets the statements, not their proxies", async () => {
    const seen: unknown[] = [];
    const raw = { bind: () => raw, first: () => Promise.resolve(null) };
    const d1 = {
      prepare: () => raw,
      batch: (list: unknown[]) => {
        seen.push(...list);
        return Promise.resolve([]);
      },
    };
    const e = budgeted({ directory: d1 }, new Budget(10));
    const st = e.directory.prepare().bind();
    expect(st).not.toBe(raw);
    await e.directory.batch([st, st]);
    expect(seen).toEqual([raw, raw]);
    expect(seen[0]).toBe(raw);
  });

  it("throws at the call past the limit, before it's made", async () => {
    const { env, made } = bindings();
    const e = budgeted(env, new Budget(2));
    const stub = e.RepoDomain.getByName();
    await stub.fetch("https://r/1");
    await stub.fetch("https://r/2");
    expect(() => stub.fetch("https://r/3")).toThrow(SubrequestBudgetExceeded);
    expect(made).toEqual(["fetch https://r/1", "fetch https://r/2"]);
  });

  it("holds every request: the limit is the most any route declares, and a route answers within it", async () => {
    expect(apiMaxSubrequests()).toBeGreaterThan(0);
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(w.subrequests()).toBeLessThanOrEqual(apiMaxSubrequests());
  });
});
