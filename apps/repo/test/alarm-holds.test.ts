// What the Repo's maintenance holds the object for, in the Workers runtime: a Durable Object
// coordinates, it doesn't process. Each maintenance message runs in RepoDomain's alarm as a short
// transaction to start, an await on the engine or R2, and a guarded transaction to commit. A
// request to the Repo arriving meanwhile must not wait for the await, only for whatever
// synchronous step is running when it arrives.
//
// Ordering, not timing: each message's outside call is held by its fake until released, and a
// request has to finish while it is held. One that queued behind the message would never finish,
// however fast the machine. Then the one step that grows with the repository, the copy of its
// roots, is shown to let requests in, and to stay right when one of them is a push or a check.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { JobRequest, ListPage } from "@githost/engine/contract";
import * as CheckOps from "../src/packs/check-ops.ts";
import * as CollectOps from "../src/packs/collect-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Engine from "../src/repo/engine-port.ts";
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

/** One outside call held until `release`: `entered` resolves when it's made. */
interface Gate {
  readonly entered: Promise<void>;
  enter(): void;
  readonly open: Promise<void>;
  release(): void;
}

function gate(): Gate {
  let enter = (): void => {};
  let release = (): void => {};
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const open = new Promise<void>((r) => {
    release = r;
  });
  return { entered, enter, open, release };
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** A constructed repository with a pack, `roots` branches, and `engine` as its engine. */
async function repository(
  repoId: number,
  roots: number,
  engine: Engine.Port,
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = { ...instance.portsOf(), engine };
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
      name: "holds" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() => {
      PacksSql.insert(
        context.sql,
        {
          key: `r${String(repoId)}/1700000000000-p.pack`,
          objects: 10,
          bytes: 1000,
          agent: "acme",
          cut: null,
          merged: null,
        },
        PacksSql.UNCOUNTED,
        1,
      );
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        oid(1),
      );
      // The rest as branches, written by SQL: a hex object id from each number.
      if (roots > 1)
        context.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO refs (name, oid, peeled)
           SELECT 'refs/heads/b' || i, substr('0000000000000000000000000000000000000000' || printf('%x', i), -40), NULL FROM n`,
          roots,
        );
    });
  });
}

/** Due now: the message, and the alarm set for it. */
async function due(
  repoId: number,
  mark: (context: Repo.Context, now: number) => void,
): Promise<void> {
  await inRepo(repoId, async (context) => {
    context.storage.transactionSync(() => {
      mark(context, Date.now());
    });
    await context.storage.setAlarm(Date.now());
  });
}

/** One request to the Repo, as small as a request gets: its time in ms. */
async function probe(repoId: number): Promise<number> {
  const t0 = Date.now();
  await runInDurableObject(
    stub(repoId),
    (_instance: RepoDomain, state: DurableObjectState) =>
      state.storage.sql.exec("SELECT 1").toArray(),
  );
  return Date.now() - t0;
}

/**
 * The alarm run while its outside call is held: a request finishes before the call is let go,
 * then the alarm finishes. → the request's time.
 */
async function heldAlarm(repoId: number, held: Gate): Promise<number> {
  const alarm = runDurableObjectAlarm(stub(repoId));
  const first = await Promise.race([
    held.entered.then(() => "held"),
    alarm.then(() => "ended"),
  ]);
  expect(first, "the alarm ended without making the held call").toBe("held");
  // Not yet released: a request that waited for the call would hang here.
  const ms = await probe(repoId);
  held.release();
  expect(await alarm).toBe(true);
  return ms;
}

/**
 * Run the object's alarms until `until`, → how many ran here. Work that goes a step a message may
 * span several, and one that's due may be taken by the runtime first: then there's none to run, and
 * this waits for it.
 */
async function alarmsUntil(
  repoId: number,
  until: () => boolean,
): Promise<number> {
  let ran = 0;
  while (!until())
    if (await runDurableObjectAlarm(stub(repoId))) ran++;
    else await scheduler.wait(5);
  return ran;
}

/** How many roots reclaim's fold has brought into pack_roots so far (ReclaimOps.copyRoots). */
const folded = (c: Repo.Context): number =>
  c.sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM pack_roots WHERE live = 1")
    .one().n;

const list = (keys: string[]): ListPage => ({
  objects: keys.map((key) => ({ key, uploaded: 0, size: 1 })),
  cursor: null,
});

describe("the Repo's maintenance holds the object only for its transactions", () => {
  it("reclaim: a request is served while the roots upload is held", async () => {
    const held = gate();
    await repository(9601, 1, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        held.enter();
        await held.open;
        await new Response(roots).arrayBuffer();
      },
      startJob(req) {
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9601, (c, now) => ReclaimOps.markReclaim(c.sql, now));
    const ms = await heldAlarm(9601, held);
    console.log(`reclaim, roots upload held: a request took ${String(ms)} ms`);
  });

  it("reclaim: a request is served while the job's start is held", async () => {
    const held = gate();
    await repository(9602, 1, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        await new Response(roots).arrayBuffer();
      },
      async startJob(req) {
        held.enter();
        await held.open;
        return { job_id: req.job_id, forgotten: [] };
      },
    });
    await due(9602, (c, now) => ReclaimOps.markReclaim(c.sql, now));
    const ms = await heldAlarm(9602, held);
    console.log(`reclaim, job start held: a request took ${String(ms)} ms`);
  });

  it("check: a request is served while the roots upload is held", async () => {
    const held = gate();
    await repository(9603, 1, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        held.enter();
        await held.open;
        await new Response(roots).arrayBuffer();
      },
      startJob(req) {
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9603, (c) => {
      CheckOps.request(c);
    });
    const ms = await heldAlarm(9603, held);
    console.log(`check, roots upload held: a request took ${String(ms)} ms`);
  });

  it("commit walk: a request is served while the engine's log is held", async () => {
    const held = gate();
    await repository(9604, 1, {
      ...noEngine,
      async code<T>(): Promise<Engine.Answer<T>> {
        held.enter();
        await held.open;
        return { ok: true, value: [] as T };
      },
    });
    await due(9604, (c, now) => {
      PacksSql.setWork(c.sql, "commits", now);
      QueueSql.enqueue(
        c.sql,
        { type: "packs/commits" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    });
    const ms = await heldAlarm(9604, held);
    console.log(`commit walk, log held: a request took ${String(ms)} ms`);
  });

  it("collect: a request is served while R2's delete is held", async () => {
    const held = gate();
    await repository(9605, 1, {
      ...noEngine,
      async deletePacks(_repo, keys) {
        held.enter();
        await held.open;
        return keys.length;
      },
    });
    await due(9605, (c, now) => {
      PacksSql.insertGarbage(
        c.sql,
        "r9605/old.pack",
        "test",
        now - PacksSql.COLLECT_GRACE_MS - 1,
      );
      CollectOps.rearm(c.sql, now);
    });
    const ms = await heldAlarm(9605, held);
    console.log(`collect, delete held: a request took ${String(ms)} ms`);
  });

  it("orphans: a request is served while R2's list is held", async () => {
    const held = gate();
    await repository(9606, 1, {
      ...noEngine,
      async listPacks() {
        held.enter();
        await held.open;
        return list([]);
      },
    });
    await due(9606, (c, now) => {
      PacksSql.setWork(c.sql, "orphans", now);
      QueueSql.enqueue(
        c.sql,
        { type: "packs/orphans" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    });
    const ms = await heldAlarm(9606, held);
    console.log(`orphans, list held: a request took ${String(ms)} ms`);
  });

  it("reclaim of many roots: a request waits for a page of the copy, not all of it", async () => {
    const ROOTS = 200_000;
    let streamed = 0;
    await repository(9607, ROOTS, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        streamed = (await new Response(roots).arrayBuffer()).byteLength;
      },
      startJob(req) {
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9607, (c, now) => {
      // As a deploy finds it: the roots are there, and the log never saw them.
      c.sql.exec("DELETE FROM pack_roots_changed");
      ReclaimOps.markReclaim(c.sql, now);
    });
    // The first sync goes a bounded step a message, so it spans alarms: each run as it falls due.
    const run = { done: false };
    let alarms = 0;
    const alarm = alarmsUntil(9607, () => streamed > 0)
      .then((n) => {
        alarms = n;
      })
      .finally(() => {
        run.done = true;
      });
    // Requests served with the fold part done: folded in one statement, there are none.
    let during = 0;
    const waits: number[] = [];
    while (!run.done) {
      const t0 = Date.now();
      const copied = await inRepo(9607, folded);
      waits.push(Date.now() - t0);
      if (copied > 0 && copied < ROOTS) during++;
      // Spaced, as requests from a network are: back to back in one process they'd leave the
      // event loop no turn for the copy's own timer.
      await scheduler.wait(1);
    }
    await alarm;
    expect(streamed).toBe(ROOTS * 41);
    waits.sort((a, b) => a - b);
    console.log(
      `reclaim of ${String(ROOTS)} roots: ${String(alarms)} alarms; ${String(waits.length)} requests, ${String(during)} during the copy; median ${String(waits[Math.floor(waits.length / 2)])} ms, longest ${String(waits.at(-1))} ms`,
    );
    expect(during).toBeGreaterThan(5);
  });

  /** Run `act` in the Repo once more than `past` roots are copied and before all of them are. */
  async function midCopy(
    repoId: number,
    roots: number,
    act: (context: Repo.Context) => void,
    past = 0,
  ): Promise<void> {
    for (;;) {
      const acted = await inRepo(repoId, (c) => {
        const copied = folded(c);
        expect(copied, "the copy finished first").toBeLessThan(roots);
        if (copied <= past) return false;
        act(c);
        return true;
      });
      if (acted) return;
      await scheduler.wait(1);
    }
  }

  it("a push during the copy: its root goes to the job with its pack", async () => {
    const ROOTS = 60_000;
    const jobs: JobRequest[] = [];
    let roots = "";
    await repository(9608, ROOTS, {
      ...noEngine,
      async putRoots(_granted, _key, body) {
        roots = await new Response(body).text();
      },
      startJob(req) {
        jobs.push(req);
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9608, (c, now) => ReclaimOps.markReclaim(c.sql, now));
    const alarm = alarmsUntil(9608, () => jobs.length > 0);
    const pushed = "f".repeat(40);
    const pack = "r9608/1700000000001-pushed.pack";
    await midCopy(9608, ROOTS, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.insert(
          c.sql,
          {
            key: pack,
            objects: 1,
            bytes: 10,
            agent: "acme",
            cut: null,
            merged: null,
          },
          PacksSql.UNCOUNTED,
          2,
        );
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/pushed', ?, NULL)",
          pushed,
        );
      });
    });
    await alarm;
    // A root without its pack would be walked as if its objects were missing, and the swap, which
    // knows the root, wouldn't collect again.
    expect(roots).toContain(pushed);
    expect(jobs[0]?.scope.keys).toContain(pack);
  });

  it("two reclaims at once start one job, with every root", async () => {
    const ROOTS = 60_000;
    const sizes: number[] = [];
    const jobs: JobRequest[] = [];
    await repository(9610, ROOTS, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        sizes.push((await new Response(roots).arrayBuffer()).byteLength);
      },
      startJob(req) {
        jobs.push(req);
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9610, (c, now) => ReclaimOps.markReclaim(c.sql, now));
    const alarm = alarmsUntil(9610, () => jobs.length > 0);
    // Two thirds in: a second copy that cleared the table would leave the first to finish, and start
    // its job, before the second had put back what it cleared.
    await midCopy(9610, ROOTS, () => undefined, (ROOTS * 2) / 3);
    await Promise.all([alarm, inRepo(9610, (c) => ReclaimOps.reclaim(c))]);
    expect(sizes).toEqual([ROOTS * 41]);
    expect(jobs.length).toBe(1);
  });

  it("a check asked for during the copy runs, and the reclaim waits for it", async () => {
    const ROOTS = 60_000;
    const jobs: JobRequest[] = [];
    await repository(9609, ROOTS, {
      ...noEngine,
      async putRoots(_granted, _key, roots) {
        await new Response(roots).arrayBuffer();
      },
      startJob(req) {
        jobs.push(req);
        return Promise.resolve({ job_id: req.job_id, forgotten: [] });
      },
    });
    await due(9609, (c, now) => ReclaimOps.markReclaim(c.sql, now));
    const alarm = alarmsUntil(9609, () => jobs.length > 0);
    await midCopy(9609, ROOTS, (c) => {
      CheckOps.request(c);
    });
    await alarm;
    await runDurableObjectAlarm(stub(9609));
    expect(jobs.map((j) => j.job.kind)).toEqual(["check"]);
    await inRepo(9609, (c) => {
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeDefined();
      expect(folded(c)).toBe(ROOTS);
    });
  });
});
