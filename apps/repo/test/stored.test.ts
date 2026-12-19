// The stored aspect: aspects add bytes inside their own transactions, and the payer's Tenant hears
// them coalesced, as one idempotent settle per drain, resent unchanged after a failure.
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Usage from "../src/tenant/usage/usage.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

const OWNER = 11;
let next = 7000;

/** A constructed repository whose Tenant port records settles, failing the first `failures`. */
async function repo(failures = 0): Promise<{
  stub: DurableObjectStub<RepoDomain>;
  settles: Usage.SettleBody[];
}> {
  const repoId = next++;
  const settles: Usage.SettleBody[] = [];
  let left = failures;
  const ports: Repo.Ports = {
    beacon: NO_BEACON,
    crossRefs: NO_CROSS_REFS,
    projectFacts: NO_PROJECTS,
    webhooks: NO_WEBHOOKS,
    forks: unusedForks,
    jobs: NO_JOBS,
    planner: NO_PLANNER,
    tenant: {
      roles: () => Promise.reject(new Error("no roles batch here")),
      role: async () => ({
        role: null,
        inside: false,
        epoch: 1,
        refs: [],
        paths: [],
        countsAs: null,
        cappedBy: null,
        grantVersion: null,
        grant: null,
        stopped: null,
        teams: [],
      }),
      grant: () => Promise.reject(new Error("no grant reads here")),
      reserve: async () => ({ ok: true, reservationId: "res-1" }),
      chargeCi: () => Promise.resolve(),
      places: () => Promise.reject(new Error("no places here")),
      admitCi: () => Promise.resolve({ ok: true as const }),
      settle: async (_t, s) => {
        if (left-- > 0) throw new Error("tenant unavailable");
        settles.push(s);
      },
      usage: () =>
        Promise.resolve({
          limits: { unlimited: true as const, plan: "none" },
          usage: {
            storageBytes: 0,
            reservedBytes: 0,
            repoCount: 0,
            ciSeconds: 0,
            period: "",
            engineSeconds: 0,
          },
          warnings: [],
        }),
      teamIds: async () => [],
      expandTeams: async () => ({ members: [], next: null }),
      approvers: () => Promise.resolve([]),
      owns: async () => false,
      issueTypes: async () => [],
      deliver: async (_t, b) => ({
        acked: b.events.at(-1)?.seq ?? 0,
        refused: [],
      }),
      removeStatus: () => Promise.resolve(),
      audit: () => Promise.resolve(),
      unlist: async () => {},
    },
    engine: noEngine,
    inbox: {
      deliver: async (_a, b) => ({
        acked: b.events.at(-1)?.seq ?? 0,
        refused: [],
      }),
    },
    directory: {
      claimWiki: () => Promise.reject(new Error("unused")),
      settle: () => Promise.reject(new Error("unused")),
      liveRepos: async (ids: readonly number[]) => new Set(ids),
      wikiOf: async () => null,
      markDeleted: async () => {},
      restore: async () => {},
      release: async () => {},
      placeholders: () => Promise.resolve(new Map()),
      codeOwners: async () => ({ owner: null, ids: new Map() }),
      logins: async () => new Map(),
      move: async () => "moved" as const,
      ended: async () => new Set<number>(),
      siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
      askHearers: () =>
        Promise.resolve({ owner: null, saver: null, people: [] }),
      takenNames: async () => new Set<string>(),
      ids: async () => new Map<string, number>(),
      rename: () => Promise.resolve("renamed" as const),
    },
  };
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = ports;
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "web",
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  return { stub, settles };
}

/** Run `f` in the object, then everything due on its queue. */
async function thenDrain(
  stub: DurableObjectStub<RepoDomain>,
  f: (state: DurableObjectState) => void,
): Promise<void> {
  await runInDurableObject(
    stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      f(state);
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL",
      );
      await instance.alarm();
    },
  );
}

const queued = (state: DurableObjectState): number =>
  state.storage.sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'stored/settle'",
    )
    .one().n;

describe("stored bytes", () => {
  it("coalesces writes into one settle, and queues one message for them", async () => {
    const { stub, settles } = await repo();
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 300);
      });
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, -100);
        StoredSql.addStoredBytes(state.storage.sql, 50);
      });
      expect(queued(state)).toBe(1);
    });
    expect(settles.map((s) => [s.id, s.bytes])).toEqual([["stored-1", 250]]);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        expect(StoredSql.select(state.storage.sql)).toEqual({
          bytes: 250,
          unsettled: 0,
        });
        expect(queued(state)).toBe(0);
      },
    );
    // The next change is a new settle.
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 7);
      });
    });
    expect(settles.map((s) => [s.id, s.bytes])).toEqual([
      ["stored-1", 250],
      ["stored-2", 7],
    ]);
  });

  it("resends the same id and amount after a failure, with later writes in the next settle", async () => {
    const { stub, settles } = await repo(1);
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 40);
      });
    });
    expect(settles).toEqual([]);
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 2);
      });
    });
    expect(settles.map((s) => [s.id, s.bytes])).toEqual([
      ["stored-1", 40],
      ["stored-2", 2],
    ]);
  });

  it("rolls the count back with its transaction", async () => {
    const { stub } = await repo();
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        expect(() =>
          state.storage.transactionSync(() => {
            StoredSql.addStoredBytes(state.storage.sql, 99);
            throw new Error("the write failed");
          }),
        ).toThrow("the write failed");
        expect(StoredSql.select(state.storage.sql)).toEqual({
          bytes: 0,
          unsettled: 0,
        });
        expect(queued(state)).toBe(0);
      },
    );
  });
});
