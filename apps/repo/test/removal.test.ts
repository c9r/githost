// Removing a commit for good, its first part (packs/removal-ops.ts): an administrator's ask is
// recorded, its look starts as the repository's one pack job with only the roots that can be in
// the way, and the engine's answer says what's in the way, or why it can't go on.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  HoldsResult,
  JobRequest,
  PackJobReport,
} from "@githost/engine/contract";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as RemovalOps from "../src/packs/removal-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const ADMIN: Repo.Actor = { accountId: 11, ownerId: null };

/** Each roots object the fake engine stored, by key. */
const stored = new Map<string, string[]>();

/** A constructed repository with a pack, a branch, a kept tip and a closed pull. */
async function repository(
  repoId: number,
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        async putRoots(_granted, key, roots, bytes) {
          const text = await new Response(roots).text();
          expect(text.length).toBe(bytes);
          stored.set(key, text === "" ? [] : text.trimEnd().split("\n"));
        },
        startJob(req) {
          started.push(req);
          return engine.down
            ? Promise.reject(new Error("engine unreachable"))
            : Promise.resolve({ job_id: req.job_id, forgotten: [] });
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "removal" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (c) => {
    c.storage.transactionSync(() => {
      listPack(
        c.sql,
        {
          key: `r${String(repoId)}/1700000000000-p0.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        oid(1),
      );
      c.sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/old', ?, NULL, 1)",
        oid(2),
      );
      // No open issue: closed, so it's what a removal may let go of, not what's in the way.
      c.sql.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (1, 'topic', ?, ?, 'main', ?, 0)",
        oid(3),
        repoId,
        oid(1),
      );
    });
  });
}

/** The engine's report for the look `req` started, swapped as packs/swap does. */
async function answer(
  repoId: number,
  req: JobRequest | undefined,
  result: PackJobReport["result"],
): Promise<void> {
  if (req === undefined) throw new Error("no look started");
  await inRepo(repoId, (c) => {
    expect(
      JobsOps.recordReport(c, req.job_id, {
        repo: "r" + String(repoId),
        job_id: req.job_id,
        kind: req.job.kind,
        result,
      }),
    ).toBe("reported");
    JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
  });
}

const holds = (commit: string, holding: string[]): HoldsResult => ({
  commit,
  kind: "commit",
  stored: true,
  roots: 1,
  holding,
  holding_total: holding.length,
  broken: [],
  broken_total: 0,
  files_total: 1,
  files_checked: 1,
  files_unread: 0,
  copies_total: 0,
  copies_unread: 0,
  copies: [],
});

/**
 * A removal asked for, its look taken off the queue: the object's own alarm would run it between
 * visits, so each step runs when the test calls it (look).
 */
const ask = (repoId: number, commit: string): Promise<number> =>
  inRepo(repoId, (c) => {
    const { id } = RemovalOps.ask(c, commit, ADMIN, Date.now());
    unqueue(c);
    return id;
  });

const unqueue = (c: Repo.Context): number =>
  c.sql
    .exec("DELETE FROM actor_queue WHERE type = 'packs/removal' RETURNING 1")
    .toArray().length;

/** Run the queued packs/removal for `id`. */
const look = (repoId: number, id: number): Promise<void> =>
  inRepo(repoId, (c) => RemovalOps.look(c, { type: "packs/removal", id }));

describe("removing a commit for good: the look", () => {
  it("looks only at what can be in the way, and shows it; one looks at a time", async () => {
    const started: JobRequest[] = [];
    await repository(9401, started);
    const commit = oid(9);
    const id = await ask(9401, commit);
    await inRepo(9401, (c) => {
      expect(() => RemovalOps.ask(c, oid(8), ADMIN, Date.now())).toThrow(
        /Another removal/,
      );
      expect(() => RemovalOps.ask(c, "main", ADMIN, Date.now())).toThrow(
        /40 hexadecimal/,
      );
    });
    await look(9401, id);
    const req = started[0];
    if (req?.job.kind !== "reaches") throw new Error("no look started");
    expect([req.job.commit, req.job.files]).toEqual([commit, true]);
    // The branch, and not the kept tip or the closed pull: those it may let go of.
    expect(stored.get(req.job.rootsKey)).toEqual([oid(1)]);
    expect(await inRepo(9401, (c) => RemovalOps.state(c.sql, id))).toEqual({
      id,
      state: "looking",
    });

    const look1 = holds(commit, [oid(1)]);
    await answer(9401, req, { ok: true, kind: "reaches", value: look1 });
    await inRepo(9401, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "shown",
        commit,
        look: look1,
      });
      // Shown, so another can be asked.
      expect(RemovalOps.ask(c, oid(8), ADMIN, Date.now()).state).toBe(
        "looking",
      );
    });
  });

  it("waits for a pack job under way, and starts when it ends", async () => {
    const started: JobRequest[] = [];
    await repository(9402, started);
    await inRepo(9402, async (c) => {
      ReclaimOps.markReclaim(c.sql, Date.now());
      await ReclaimOps.reclaim(c);
    });
    expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
    const id = await ask(9402, oid(9));
    await look(9402, id);
    expect(started.length, "the scan runs").toBe(1);
    const scan = started[0];
    if (scan === undefined) throw new Error("no scan");
    await inRepo(9402, (c) => {
      JobsOps.recordReport(c, scan.job_id, {
        repo: "r9402",
        job_id: scan.job_id,
        kind: "scan",
        result: {
          ok: true,
          kind: "scan",
          value: { packs: [], reachable: 1, missing: 0 },
        },
      });
      JobsOps.swap(c, { type: "packs/swap", jobId: scan.job_id });
      expect(unqueue(c), "sent again by the scan's swap").toBe(1);
    });
    await look(9402, id);
    expect(started.map((r) => r.job.kind)).toEqual(["scan", "reaches"]);
  });

  it("refuses what isn't a commit stored here, and fails when the engine can't start", async () => {
    const started: JobRequest[] = [];
    const engine = { down: false };
    await repository(9403, started, engine);

    const tag = await ask(9403, oid(7));
    await look(9403, tag);
    await answer(9403, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: { commit: oid(7), kind: "tag", stored: true, names: oid(1) },
    });
    const never = await ask(9403, oid(6));
    await look(9403, never);
    // An id that never existed answers as one gone for good: neither can be removed.
    await answer(9403, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: { ...holds(oid(6), []), kind: null, stored: false },
    });
    engine.down = true;
    const down = await ask(9403, oid(5));
    await look(9403, down);
    await inRepo(9403, (c) => {
      expect(RemovalOps.state(c.sql, tag)).toEqual({
        id: tag,
        state: "refused",
        reason: "That id is a tag's, not a commit's",
      });
      expect(RemovalOps.state(c.sql, never)).toEqual({
        id: never,
        state: "refused",
        reason: "No commit with that id is stored in this repository",
      });
      expect(RemovalOps.state(c.sql, down)).toEqual({
        id: down,
        state: "failed",
        error: "not started: engine unreachable",
      });
      expect(PacksSql.selectJobRunning(c.sql)).toBe(false);
      expect(RemovalOps.state(c.sql, 999)).toBeUndefined();
    });
  });
});
