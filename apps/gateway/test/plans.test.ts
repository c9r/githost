// Plans' logic in a real Account DO's SQLite (src/plans/plans-ops.ts): the config's checks,
// storage and CI minutes refused only past their grace, warnings at 80% and 100%, notices once,
// engine minutes recorded but never limited, idempotent CI charges, ordered storage reports,
// months, plan changes. The end-to-end checks are tests/api/plans.ts.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin } from "../src/env";
import type { Account } from "../src/accounts/account";
import { plansError, plansOf, refusedAt } from "../src/plans/plans-config";
import * as PlansOps from "../src/plans/plans-ops";

const PLANS = {
  default: "free",
  plans: {
    free: { label: "Free", limits: { ciMinutes: 100, storage: 1000 } },
    paid: { label: "Paid", price: "$10 a month", limits: { ciMinutes: 1000 } },
  },
};
const E = { PLANS: JSON.stringify(PLANS), ENGINE_IDLE_MS: String(2 * 60_000) };
const T = Date.UTC(2031, 2, 10, 12);
const MIN = 60_000;

describe("plans config", () => {
  it("is off without PLANS, refuses a malformed one loudly, and defaults the grace to 1.1", () => {
    expect(plansOf({})).toBeUndefined();
    expect(plansOf({ PLANS: "  " })).toBeUndefined();
    expect(plansOf(E)).toMatchObject({ default: "free", grace: 1.1 });
    expect(plansError("{")).toBe("PLANS is not JSON");
    expect(
      plansError(
        JSON.stringify({
          default: "free",
          plans: { free: { label: "F", listed: false, limits: {} } },
        }),
      ),
    ).toMatch(/default plan .* must be listed/);
    expect(
      plansError(
        JSON.stringify({
          default: "free",
          plans: {
            free: { label: "F", limits: {} },
            own: { label: "O", listed: false },
          },
        }),
      ),
    ).toBeUndefined();
    expect(
      plansError(
        JSON.stringify({
          default: "x",
          plans: { free: { label: "F", limits: {} } },
        }),
      ),
    ).toMatch(/default must name one of the plans/);
    expect(
      plansError(
        JSON.stringify({
          default: "free",
          plans: { free: { label: "F", limits: { minutes: 1 } } },
        }),
      ),
    ).toMatch(/unknown limit minutes/);
    expect(
      plansError(
        JSON.stringify({
          default: "free",
          plans: { free: { label: "F", limits: { ciMinutes: -1 } } },
        }),
      ),
    ).toMatch(/whole number/);
    expect(
      plansError(
        JSON.stringify({
          default: "free",
          grace: 0.5,
          plans: { free: { label: "F", limits: {} } },
        }),
      ),
    ).toMatch(/grace/);
    expect(() => plansOf({ PLANS: "{nope" })).toThrow(/PLANS/);
    expect(refusedAt(500, 1.1)).toBe(550);
    expect(refusedAt(1e9, 1.1)).toBe(1.1e9);
  });
});

describe("plans in the Account DO", () => {
  it("never limits pushes for time, refuses CI and storage only past the grace, warns at 80% and 100%", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "plans-unit")),
      (_a: Account, state) => {
        const sql = state.storage.sql;
        const who = "plans-unit";
        const view = (t = T) => PlansOps.usageView(E, sql, who, 0, t, true);
        // Pushes record engine minutes for the operator (cold: the idle time; then the gap, 1..idle).
        expect(PlansOps.admitPush(E, sql, who, "r1", T)).toEqual({
          ok: true,
          storageLeft: 1100,
          warnings: [],
        });
        PlansOps.admitPush(E, sql, who, "r1", T + 10_000);
        PlansOps.admitPush(E, sql, who, "r1", T + 100_000);
        expect(view().engineMinutes).toBe(2 + 1 + 2);
        expect(
          PlansOps.usageView(E, sql, who, 0, T).engineMinutes,
          "not shown to the account",
        ).toBeUndefined();
        expect(view().ciMinutes).toEqual({
          used: 0,
          included: 100,
          refusedAt: 110,
        });
        // A thousand pushes later, still no minutes charged and nothing refused.
        for (let i = 0; i < 50; i++)
          expect(
            PlansOps.admitPush(E, sql, who, "r1", T + i * 10 * MIN).ok,
          ).toBe(true);
        expect(view().ciMinutes.used).toBe(0);

        // CI charges apply once by key, in their own month; notices at 80% and 100%, once each.
        expect(
          PlansOps.chargeCompute(
            E,
            sql,
            who,
            [
              { key: "k1", minutes: 79, at: T },
              { key: "k1", minutes: 79, at: T },
            ],
            T,
          ),
        ).toEqual({ applied: 79, notices: [] });
        const at80 = PlansOps.chargeCompute(
          E,
          sql,
          who,
          [{ key: "k2", minutes: 1, at: T }],
          T,
        );
        expect(at80.notices).toHaveLength(1);
        const [n80] = at80.notices;
        if (n80 === undefined) throw new Error("no 80% CI notice");
        expect(n80).toMatchObject({ key: "ci:80:2031-03" });
        expect(n80.title).toMatch(
          /CI minutes 80 of 100 \(80%\) for March on the Free plan\. Over 110, new CI runs are refused until April 1 \(UTC\)/,
        );
        expect(
          PlansOps.chargeCompute(
            E,
            sql,
            who,
            [{ key: "k3", minutes: 5, at: T }],
            T,
          ).notices,
          "no second 80% notice",
        ).toEqual([]);
        expect(PlansOps.warningsOf(E, sql, who, T)).toMatchObject([
          { code: "ci_minutes_warning", level: 80 },
        ]);
        const at100 = PlansOps.chargeCompute(
          E,
          sql,
          who,
          [{ key: "k4", minutes: 15, at: T }],
          T,
        );
        expect(at100.notices.map((n) => n.key)).toEqual(["ci:100:2031-03"]);
        // 100 of 100: warned, not refused; refusing starts at 110.
        expect(PlansOps.admitCompute(E, sql, who, T)).toBeNull();
        PlansOps.chargeCompute(
          E,
          sql,
          who,
          [{ key: "k5", minutes: 9, at: T }],
          T,
        );
        expect(
          PlansOps.admitCompute(E, sql, who, T),
          "109: still allowed",
        ).toBeNull();
        PlansOps.chargeCompute(
          E,
          sql,
          who,
          [{ key: "k6", minutes: 1, at: T }],
          T,
        );
        const refused = PlansOps.admitCompute(E, sql, who, T);
        expect(refused).toMatchObject({
          code: "ci_minutes_limit",
          used: 110,
          included: 100,
          refusedAt: 110,
        });
        expect(refused?.message).toMatch(
          /has used 110 CI minutes in March, past 110 \(the Free plan includes 100\), so new CI runs are refused until April 1 \(UTC\)\. Upgrade/,
        );
        expect(refused?.message).toMatch(
          /Jobs already running finish; pushes, clones and the API keep working\./,
        );
        expect(
          PlansOps.admitPush(E, sql, who, "r1", T).ok,
          "pushes go on when CI minutes are out",
        ).toBe(true);
        // A new month starts again.
        const april = Date.UTC(2031, 3, 1, 0, 0, 5);
        expect(PlansOps.admitCompute(E, sql, who, april)).toBeNull();
        expect(view(april)).toMatchObject({
          period: "2031-04",
          ciMinutes: { used: 0 },
          warnings: [],
        });

        // Storage: absolute per repository, the latest seq wins, the total follows.
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r1", "o/big", 600, 2, april),
        ).toEqual({ total: 600, notices: [] });
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r1", "o/big", 400, 1, april)
            .total,
          "older: ignored",
        ).toBe(600);
        const s80 = PlansOps.setRepoStorage(
          E,
          sql,
          who,
          "r2",
          "o/small",
          250,
          1,
          april,
        );
        expect(s80.total).toBe(850);
        expect(s80.notices).toHaveLength(1);
        const [s80n] = s80.notices;
        if (s80n === undefined) throw new Error("no 80% storage notice");
        expect(s80n.title).toMatch(/storage 850 B|storage 1 kB of 1 kB/);
        expect(PlansOps.admitPush(E, sql, who, "r1", april)).toMatchObject({
          ok: true,
          storageLeft: 250,
          warnings: [{ code: "storage_warning", level: 80 }],
        });
        // Past 100%: warned; not refused until 1100.
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r2", "o/small", 450, 2, april)
            .notices,
        ).toHaveLength(1);
        expect(PlansOps.pushCheck(E, sql, who)).toBeNull();
        PlansOps.setRepoStorage(E, sql, who, "r2", "o/small", 500, 3, april);
        const full = PlansOps.pushCheck(E, sql, who);
        expect(full).toMatchObject({
          code: "storage_limit",
          used: 1100,
          included: 1000,
          refusedAt: 1100,
        });
        expect(full?.message).toMatch(/largest: o\/big 1 kB, o\/small 1 kB/);
        expect(full?.message).toMatch(/Nothing stored has been removed/);
        expect(PlansOps.storageRefusal(E, sql, who, 5000).message).toMatch(
          /This push would add 5 kB/,
        );
        // Uploads (M6): room checked against the same figure; refused only past refused_at.
        expect(
          PlansOps.storageRoom(E, sql, who, 1, "artifact")?.message,
        ).toMatch(/This artifact upload would add 1 kB/);
        // Hovering just below a level sends no new notice; falling well below and rising again does.
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r2", "o/small", 380, 4, april)
            .notices,
          "980: still level 100",
        ).toEqual([]);
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r2", "o/small", 450, 5, april)
            .notices,
          "back to 1050: no repeat",
        ).toEqual([]);
        expect(
          PlansOps.setRepoStorage(E, sql, who, "r2", "o/small", 0, 6, april)
            .notices,
          "deleted: 600",
        ).toEqual([]);
        expect(
          PlansOps.setRepoStorage(
            E,
            sql,
            who,
            "r2",
            "o/small",
            450,
            7,
            april,
          ).notices.map((n) => n.key.split(":").slice(0, 2).join(":")),
        ).toEqual(["storage:100"]);

        // A plan change: unknown plans refused; the same plan again changes nothing; limits follow.
        expect(
          PlansOps.applyPlan(E, sql, who, {
            plan: "gold",
            source: "admin",
            at: april,
          }),
        ).toEqual({ ok: false, error: "unknown plan" });
        expect(
          PlansOps.applyPlan(E, sql, who, {
            plan: "paid",
            source: "stripe",
            at: april,
          }),
        ).toEqual({ ok: true, plan: "paid" });
        expect(
          PlansOps.applyPlan(E, sql, who, {
            plan: "paid",
            source: "stripe",
            at: april,
          }),
        ).toEqual({ ok: true, plan: "paid" });
        expect(view(april), "after the change").toMatchObject({
          plan: { name: "paid", price: "$10 a month" },
          storage: { bytes: 1050, included: null },
          warnings: [],
        });
        // A plan dropped from the config falls back to the default.
        const without = {
          ...E,
          PLANS: JSON.stringify({
            default: "free",
            plans: { free: PLANS.plans.free },
          }),
        };
        expect(PlansOps.currentPlan(without, sql, who).name).toBe("free");
      },
    );
  });

  it("is not reached without PLANS: the Account DO's plan methods answer null and write nothing", async () => {
    await runInDurableObject(
      await constructed(accountStubByLogin(env, "plans-off")),
      async (a: Account, state) => {
        expect(await a.admitPush("r1")).toBeNull();
        expect(await a.pushCheck()).toBeNull();
        expect(await a.admitCompute()).toBeNull();
        expect(await a.planUsage("plans-off")).toBeNull();
        expect(await a.setRepoStorage("r1", "o/r", 10, 1)).toEqual([]);
        // The tables exist on every instance (migrations), and stay empty.
        for (const t of [
          "plans_account",
          "plans_usage",
          "plans_repo_storage",
          "plans_engine",
          "plans_notices",
        ])
          expect(
            state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${t}`).one().n,
            t,
          ).toBe(0);
      },
    );
  });
});
