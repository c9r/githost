// The usage aspect's ops over real DO SQL. TenantDomain isn't composed yet, so each case borrows a
// fresh RepoDomain's storage (never constructed) and applies only the usage aspect's migrations.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as UsageOps from "../src/tenant/usage/usage-ops.ts";
import * as UsageSql from "../src/tenant/usage/usage-sql.ts";
import type * as Usage from "../src/tenant/usage/usage.ts";

const NOW = Date.UTC(2026, 11, 14, 12);
const GB = 1_000_000_000;

const FREE: Usage.Limits = {
  unlimited: false,
  plan: "free",
  label: "Free",
  account: "mona",
  page: "https://githost.test/settings/billing",
  grace: 1.1,
  storageBytes: GB,
  repoCount: 3,
  ciSeconds: 60_000,
};

let next = 0;

/** Run `fn` over a fresh object's SQL, with the usage tables. */
async function withUsage(fn: (sql: SqlStorage) => void): Promise<void> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "usage-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, UsageSql.migrations);
      fn(state.storage.sql);
    },
  );
}

/** The HttpError `fn` throws; fails when it throws none. */
function thrown(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected an HttpError");
}

/** Store `bytes` for `repoId` through a reservation and its settle. */
function store(
  sql: SqlStorage,
  repoId: number,
  bytes: number,
  id: string,
): void {
  const { reservationId } = UsageOps.reserve(
    sql,
    { repoId, bytes, use: "push" },
    [],
    NOW,
  );
  UsageOps.settle(sql, { repoId, id, reservationId, bytes }, NOW);
}

describe("usage", () => {
  it("reserves under the limit, warning at 80%", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      const first = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 100_000_000, use: "push" },
        [],
        NOW,
      );
      expect(first).toEqual({ reservationId: "r1", warnings: [] });
      const second = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 750_000_000, use: "artifact" },
        [],
        NOW,
      );
      expect(second).toEqual({
        reservationId: "r2",
        warnings: [{ limit: "storage", level: 80 }],
      });
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(850_000_000);
    });
  });

  it("refuses past limit × grace, 403 over-limit naming the largest repositories", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      store(sql, 1, 600_000_000, "s1");
      store(sql, 2, 300_000_000, "s2");
      // 900 MB stored; refusing starts at 1.1 GB, so 150 MB fits (with a 100% warning) and 300 MB doesn't.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 150_000_000, use: "push" },
          [],
          NOW,
        ).warnings,
      ).toEqual([{ limit: "storage", level: 100 }]);
      const largest = [
        { name: "mona/small", bytes: 1_000 },
        { name: "mona/kiosk", bytes: 600_000_000 },
        { name: "mona/docs", bytes: 300_000_000 },
        { name: "mona/tiny", bytes: 5_000 },
      ];
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 100_000_000, use: "release-asset" },
          largest,
          NOW,
        ),
      );
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "This release asset upload would add 100 MB to mona's 1.05 GB of storage, past 1.1 GB, " +
          "where the Free plan (1 GB) refuses new storage. To store it, free space by deleting releases, " +
          "artifacts or caches you no longer need, or repositories (largest: mona/kiosk 600 MB, mona/docs 300 MB, " +
          "mona/tiny 5 kB; a deleted one counts until it's deleted for good, in 90 days or when you do it sooner), " +
          "or upgrade. Nothing of it was kept.",
      );
      // The same, for a program.
      expect(e.planLimit).toEqual({
        code: "storage_limit",
        account: "mona",
        plan: "free",
        used: 1_050_000_000,
        included: GB,
        refusedAt: 1_100_000_000,
        page: "https://githost.test/settings/billing",
      });
      // Nothing was held by the refusal.
      expect(UsageOps.usage(sql, NOW).usage.reservedBytes).toBe(150_000_000);
    });
  });

  it("refuses any push once storage is at where refusing starts", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      UsageOps.settle(sql, { repoId: 1, id: "big", bytes: 1_100_000_000 }, NOW);
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 0, use: "push" },
          [{ name: "mona/kiosk", bytes: 1_100_000_000 }],
          NOW,
        ),
      );
      expect(e.type).toBe("over-limit");
      expect(e.message).toContain(
        "past 1.1 GB, so pushes and uploads are refused",
      );
      expect(e.message).toContain(
        "(largest: mona/kiosk 1.1 GB; a deleted one counts until",
      );
      // A create's slot alone takes no storage.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 2, bytes: 0, use: "push", repo: true },
          [],
          NOW,
        ).reservationId,
      ).toBe("r1");
      // Deleting branches adds nothing and is a way to free some.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 0, use: "push", deletes: true },
          [],
          NOW,
        ).reservationId,
      ).toMatch(/^r\d+$/);
    });
  });

  it("says where storage stands from 80%, by what's stored and never by what's held", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      const push = (bytes: number) =>
        UsageOps.reserve(sql, { repoId: 1, bytes, use: "push" }, [], NOW)
          .notice;
      store(sql, 1, 700_000_000, "s1");
      expect(push(200_000_000)).toBeUndefined();
      expect(push(0)).toBeUndefined();
      store(sql, 1, 120_000_000, "s2");
      expect(push(0)).toBe(
        "storage 820 MB of 1 GB (82%) on the Free plan. Over 1.1 GB, pushes and uploads are " +
          "refused. Free space or upgrade: https://githost.test/settings/billing",
      );
    });
  });

  it("answers a crossing of 80% and of 100% once each, and again only after going back under", async () => {
    await withUsage((sql) => {
      const settle = (id: string, bytes: number) =>
        UsageOps.settle(sql, { repoId: 1, id, bytes }, NOW)?.level ?? null;
      expect(settle("before any plan", 100_000_000)).toBeNull();
      UsageOps.setLimits(sql, FREE);
      expect(settle("a", 600_000_000)).toBeNull();
      expect(settle("b", 100_000_000)).toBe(80);
      expect(settle("b", 100_000_000)).toBeNull();
      expect(settle("c", 50_000_000)).toBeNull();
      expect(settle("d", 150_000_000)).toBe(100);
      expect(settle("e", -300_000_000)).toBeNull();
      expect(settle("f", 500_000_000)).toBe(100);
    });
  });

  it("never refuses or warns when unlimited, nor before any plan", async () => {
    await withUsage((sql) => {
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 50 * GB, use: "cache-entry", repo: true },
          [],
          NOW,
        ).warnings,
      ).toEqual([]);
      UsageOps.setLimits(sql, { unlimited: true, plan: "self-host" });
      store(sql, 1, 100 * GB, "s1");
      UsageOps.ciCharge(
        sql,
        { chargeKey: "k", period: "2026-12", seconds: 10_000_000 },
        NOW,
      );
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 100 * GB, use: "push" },
          [],
          NOW,
        ).warnings,
      ).toEqual([]);
      expect(UsageOps.ciAdmit(sql, { repoId: 1 }, NOW)).toEqual({
        warnings: [],
      });
      expect(UsageOps.usage(sql, NOW).limits).toEqual({
        unlimited: true,
        plan: "self-host",
      });
    });
  });

  it("settles once by id, releasing the reservation", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      const { reservationId } = UsageOps.reserve(
        sql,
        { repoId: 1, bytes: 1_000_000, use: "push" },
        [],
        NOW,
      );
      const body = { repoId: 1, id: "push-1", reservationId, bytes: 900_000 };
      UsageOps.settle(sql, body, NOW);
      UsageOps.settle(sql, body, NOW);
      const u = UsageOps.usage(sql, NOW).usage;
      expect(u.storageBytes).toBe(900_000);
      expect(u.reservedBytes).toBe(0);
      expect(UsageOps.largestRepos(sql)).toEqual([
        { repoId: 1, bytes: 900_000 },
      ]);
      const settled = (b: Omit<Usage.SettleBody, "repoId">) => {
        UsageOps.settle(sql, { repoId: 1, ...b }, NOW);
        const { storageBytes, repoCount } = UsageOps.usage(sql, NOW).usage;
        return [storageBytes, repoCount, UsageOps.largestRepos(sql).length];
      };
      expect(settled({ id: "another", bytes: 0, repos: 1 })).toEqual([
        900_000, 1, 1,
      ]);
      // A delete releases the slot and nothing else: the bytes are kept for a restore.
      expect(settled({ id: "delete-1", bytes: 0, repos: -1 })).toEqual([
        900_000, 0, 1,
      ]);
      // What expires meanwhile comes off; gone for good, all that's left does, once.
      expect(settled({ id: "expired", bytes: -100_000 })).toEqual([
        800_000, 0, 1,
      ]);
      for (let i = 0; i < 2; i++)
        expect(settled({ id: "purge-1", bytes: 0, gone: true })).toEqual([
          0, 0, 0,
        ]);
    });
  });

  it("releases an abandoned reservation when it expires", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      UsageOps.reserve(sql, { repoId: 1, bytes: GB, use: "push" }, [], NOW);
      expect(() =>
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 200_000_000, use: "push" },
          [],
          NOW,
        ),
      ).toThrow(HttpError);
      const later = NOW + UsageOps.RESERVATION_TTL_MS;
      expect(UsageOps.usage(sql, later).usage.reservedBytes).toBe(0);
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 1, bytes: 200_000_000, use: "push" },
          [],
          later,
        ).reservationId,
      ).toBe("r2");
    });
  });

  it("counts repositories at create, refusing at the limit", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      for (const repoId of [1, 2]) {
        const { reservationId } = UsageOps.reserve(
          sql,
          { repoId, bytes: 0, use: "push", repo: true },
          [],
          NOW,
        );
        // Settled without `repos`: the reservation's slot counts.
        UsageOps.settle(
          sql,
          { repoId, id: "create-" + String(repoId), reservationId, bytes: 0 },
          NOW,
        );
      }
      // The third is held (and warned at 100%), the fourth refused while it is.
      expect(
        UsageOps.reserve(
          sql,
          { repoId: 3, bytes: 0, use: "push", repo: true },
          [],
          NOW,
        ).warnings,
      ).toEqual([{ limit: "repos", level: 100 }]);
      const e = thrown(() =>
        UsageOps.reserve(
          sql,
          { repoId: 4, bytes: 0, use: "push", repo: true },
          [],
          NOW,
        ),
      );
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "mona owns 3 repositories, as many as the Free plan allows. Delete one you no longer need, or upgrade.",
      );
      expect(UsageOps.usage(sql, NOW).usage.repoCount).toBe(2);
    });
  });

  it("refuses a new CI dispatch past limit × grace", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      UsageOps.ciCharge(
        sql,
        { chargeKey: "run:1", period: "2026-12", seconds: 60_000 },
        NOW,
      );
      expect(UsageOps.ciAdmit(sql, { repoId: 1 }, NOW)).toEqual({
        warnings: [{ limit: "ci", level: 100 }],
      });
      UsageOps.ciCharge(
        sql,
        { chargeKey: "run:2", period: "2026-12", seconds: 6_000 },
        NOW,
      );
      const e = thrown(() => UsageOps.ciAdmit(sql, { repoId: 1 }, NOW));
      expect(e.status).toBe(403);
      expect(e.type).toBe("over-limit");
      expect(e.message).toBe(
        "mona has used 1100 CI minutes in December, past 1100 (the Free plan includes 1000), " +
          "so new CI runs are refused until January 1 (UTC). Upgrade to run sooner. " +
          "Jobs already running finish; pushes, clones and the API keep working.",
      );
      // An agent's container is refused alike, from the same minutes.
      expect(thrown(() => UsageOps.containerAdmit(sql, NOW)).message).toBe(
        "mona has used 1100 minutes (agents' containers and CI) in December, past 1100 " +
          "(the Free plan includes 1000), so agents' containers and new CI runs are refused " +
          "until January 1 (UTC). Upgrade to run sooner. Agents already running finish their " +
          "turn; pushes, clones and the API keep working.",
      );
      // A new period starts fresh.
      expect(
        UsageOps.ciAdmit(sql, { repoId: 1 }, Date.UTC(2027, 0, 1)),
      ).toEqual({ warnings: [] });
    });
  });

  it("charges CI once per key, in its period, with each notice once", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      const charge = {
        chargeKey: "run:1",
        period: "2026-12",
        seconds: 49_999.2,
      };
      expect(UsageOps.ciCharge(sql, charge, NOW)).toEqual({
        applied: 50_000,
        notice: { period: "2026-12", level: 80 },
      });
      expect(UsageOps.ciCharge(sql, charge, NOW)).toEqual({
        applied: 0,
        notice: null,
      });
      // A late charge for last month counts there, not in this period.
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:0", period: "2026-11", seconds: 30_000 },
          NOW,
        ),
      ).toEqual({ applied: 30_000, notice: null });
      expect(UsageOps.usage(sql, NOW).usage.ciSeconds).toBe(50_000);
      expect(UsageOps.usage(sql, Date.UTC(2026, 10, 30)).usage.ciSeconds).toBe(
        30_000,
      );
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:2", period: "2026-12", seconds: 10_000 },
          NOW,
        ).notice,
      ).toEqual({ period: "2026-12", level: 100 });
      expect(
        UsageOps.ciCharge(
          sql,
          { chargeKey: "run:3", period: "2026-12", seconds: 10 },
          NOW,
        ).notice,
      ).toBeNull();
    });
  });

  it("records engine seconds once by id, never limited", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, { ...FREE, ciSeconds: 0 });
      UsageOps.recordEngine(sql, { id: "push-1", seconds: 90.5 }, NOW);
      UsageOps.recordEngine(sql, { id: "push-1", seconds: 90.5 }, NOW);
      UsageOps.recordEngine(sql, { id: "push-2", seconds: 30 }, NOW);
      expect(UsageOps.usage(sql, NOW).usage.engineSeconds).toBe(121);
    });
  });

  it("answers limits, counters and warnings", async () => {
    await withUsage((sql) => {
      UsageOps.setLimits(sql, FREE);
      store(sql, 1, 900_000, "push-1");
      UsageOps.settle(
        sql,
        { repoId: 1, id: "create-1", bytes: 0, repos: 1 },
        NOW,
      );
      UsageOps.reserve(sql, { repoId: 1, bytes: 1_000, use: "push" }, [], NOW);
      const answer: Usage.UsageAnswer = UsageOps.usage(sql, NOW);
      expect(answer).toEqual({
        limits: FREE,
        usage: {
          storageBytes: 900_000,
          reservedBytes: 1_000,
          repoCount: 1,
          ciSeconds: 0,
          period: "2026-12",
          engineSeconds: 0,
        },
        warnings: [],
      });
    });
  });

  it("refuses a malformed body with 400 contract", async () => {
    await withUsage((sql) => {
      const e = thrown(() =>
        UsageOps.reserve(sql, { repoId: 1, bytes: -1, use: "push" }, [], NOW),
      );
      expect(e.status).toBe(400);
      expect(e.type).toBe("contract");
    });
  });
});
