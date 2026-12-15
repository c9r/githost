// The frozen-pack rewrite as a job the Repo DO collects by key (repo.ts rewriteStep, engine
// reclaim.rs). On the dogfood, four rewrites in five were thrown away because a push moved a root
// while each ran (843 MB copied each time), and a lost connection lost the rewrite with it. Here
// the engine is a stand-in that counts calls: a lost call and a moved root cost one more collect
// of the same key, never another rewrite.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import { patchEnv } from "./interleave";

let n = 0;
/** A fresh repository's Repo DO, its storage key `r<id>`. */
async function freshRepo() {
  const id = 99_500 + ++n;
  const name = `reclaimjob${n}`;
  const full = `ai-org/${name}`;
  const stub = repoStub(env, full);
  await stub.initRepo(
    {
      id,
      owner: "ai-org",
      ownerType: "Organization",
      name,
      visibility: "private",
      protected: [],
      createdAt: Date.now(),
    },
    full,
    [],
    SYSTEM,
  );
  const key = `r${id}`;
  await runInDurableObject(stub, (_i: Repo, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('key', ?)",
      key,
    );
  });
  return { stub, key };
}

/** One rewrite call the engine got. */
interface Sent {
  pack: string;
  key: string;
  roots: string[];
  extra: string;
}

/** An engine that answers rewrite with `answer(call number, body)` and forget with success. */
function engine(
  calls: Sent[],
  forgets: string[][],
  answer: (i: number, body: Sent) => Response | Promise<Response>,
) {
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (req: Request) => {
        if (req.url.endsWith("/rewrite")) {
          const body = await req.json<Sent>();
          calls.push(body);
          return answer(calls.length, body);
        }
        if (req.url.endsWith("/forget")) {
          forgets.push((await req.json<{ keys: string[] }>()).keys);
          return Response.json({ forgotten: 1 });
        }
        return new Response("not in this test", { status: 503 });
      },
    }),
  };
}

const done = (extras: { key: string; objects: number; bytes: number }[]) =>
  Response.json({ objects: 5, bytes: 500, deduplicated: 0, extras });

describe("Repo: the rewrite job", () => {
  it("a lost call and a running job are collected by key: one rewrite, swapped once it answers", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      const meta = (k: string) =>
        sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
          .toArray()[0]?.v;
      const due = () =>
        sql.exec("UPDATE meta SET v = '0' WHERE k = 'reclaim_retry'");
      const garbage = (k: string) =>
        sql.exec("SELECT 1 FROM pack_garbage WHERE key = ?", k).toArray()
          .length > 0;
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 9, 900, 0, 'a', ?), (?, 1, 100, 0, 'a', ?)",
        `${key}/old.pack`,
        Date.now(),
        `${key}/newer.pack`,
        Date.now(),
      );
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      );
      const job = {
        pick: `${key}/old.pack`,
        key: `${key}/out.pack`,
        extras: [],
        older: [],
      };
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_job', ?)",
        JSON.stringify(job),
      );
      const calls: Sent[] = [];
      const forgets: string[][] = [];
      patchEnv(inst, {
        EngineDomain: engine(calls, forgets, (i) => {
          if (i === 1) throw new Error("Network connection lost.");
          if (i === 2) return Response.json({ running: true }, { status: 202 });
          return done([]);
        }),
      });

      await inst.alarm();
      expect(calls.length, "one call a turn").toBe(1);
      expect(JSON.parse(meta("reclaim_job") ?? "null")).toEqual(job);
      expect(garbage(job.key), "the output isn't thrown away").toBe(false);
      expect(
        Number(meta("reclaim_retry")) - Date.now(),
        "collected again within a minute",
      ).toBeLessThanOrEqual(30_000);

      due();
      await inst.alarm();
      expect(calls.length).toBe(2);
      expect(meta("reclaim_job"), "still running").toBeDefined();

      due();
      await inst.alarm();
      expect(calls.length).toBe(3);
      expect(
        calls.map((c) => c.key),
        "every call names the same job",
      ).toEqual([job.key, job.key, job.key]);
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
          .toArray()
          .map((r) => r.key),
        "swapped in place",
      ).toEqual([job.key, `${key}/newer.pack`]);
      expect(meta("reclaim_job")).toBeUndefined();
      expect(garbage(job.pick)).toBe(true);
      expect(forgets).toEqual([[job.pick]]);
    });
  });

  it("a root that moves while the job is collected is collected again, and its extras are listed", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      const meta = (k: string) =>
        sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
          .toArray()[0]?.v;
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 9, 900, 0, 'a', ?)",
        `${key}/old.pack`,
        Date.now(),
      );
      const [a, b] = ["a".repeat(40), "b".repeat(40)];
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", a);
      const job = {
        pick: `${key}/old.pack`,
        key: `${key}/out.pack`,
        extras: [],
        older: [],
      };
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_job', ?)",
        JSON.stringify(job),
      );
      const calls: Sent[] = [];
      const forgets: string[][] = [];
      patchEnv(inst, {
        EngineDomain: engine(calls, forgets, (i, body) => {
          if (i === 1) {
            // A push lands while the call is out: a branch pushed back onto a commit the old
            // pack alone holds.
            sql.exec(
              "INSERT INTO refs (name, oid) VALUES ('refs/heads/back', ?)",
              b,
            );
            return done([]);
          }
          return done([{ key: body.extra, objects: 3, bytes: 30 }]);
        }),
      });

      await inst.alarm();
      expect(calls.length).toBe(1);
      expect(meta("reclaim_job"), "not swapped, not dropped").toBeDefined();
      expect(
        sql.exec("SELECT 1 FROM pack_garbage WHERE key = ?", job.key).toArray(),
      ).toEqual([]);
      expect(Number(meta("reclaim_retry")), "due at once").toBeLessThanOrEqual(
        Date.now(),
      );

      await inst.alarm();
      expect(calls.length).toBe(2);
      expect(calls[1]?.key, "the same job, collected").toBe(job.key);
      expect(calls[1]?.roots).toEqual([a, b]);
      const extra = calls[1]?.extra;
      expect(
        sql
          .exec<{ key: string; merged: string | null; duplicates: number }>(
            "SELECT key, merged, duplicates FROM packs ORDER BY seq",
          )
          .toArray(),
        "the output in place, then the extra pack of what the moved root reaches",
      ).toEqual([
        { key: job.key, merged: job.pick, duplicates: 0 },
        { key: extra, merged: job.pick, duplicates: 0 },
      ]);
      expect(meta("reclaim_job")).toBeUndefined();
      expect(forgets).toEqual([[job.pick]]);
    });
  });

  it("a job whose pack left the list is dropped, and what it stored goes", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 9, 900, 0, 'a', ?)",
        `${key}/merged.pack`,
        Date.now(),
      );
      const job = {
        pick: `${key}/old.pack`,
        key: `${key}/out.pack`,
        extras: [`${key}/x.pack`],
      };
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_job', ?)",
        JSON.stringify(job),
      );
      const calls: Sent[] = [];
      patchEnv(inst, {
        EngineDomain: engine(calls, [], () => done([])),
      });
      await inst.alarm();
      expect(calls.length, "no engine call").toBe(0);
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
          .toArray()
          .map((r) => r.key),
      ).toEqual([job.key, `${key}/x.pack`].sort());
      expect(
        sql.exec("SELECT 1 FROM meta WHERE k = 'reclaim_job'").toArray(),
      ).toEqual([]);
    });
  });

  // rev-engine's E1: the rewrite leaves to an older pack what it holds; a repack that merged that
  // older pack (unfrozen, so a merge may take it while the frozen pick stays) left out what the
  // pick still held. Both swapped, the object was in no pack.
  it("no repack runs while a rewrite is under way, and a rewrite whose older pack left the list is dropped", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      const meta = (k: string) =>
        sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
          .toArray()[0]?.v;
      const listed = () =>
        sql
          .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
          .toArray()
          .map((r) => r.key);
      const [older, pick, a, b] = ["older", "pick", "a", "b"].map(
        (n) => `${key}/${n}.pack`,
      );
      // An unfrozen older pack, the frozen pick (over half the merge cap), and two newer ones, the
      // last overlapping: a repack is due, and its plan takes `older` but not the pick.
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 5, 100, 0, 'a', ?), (?, 9, 9000000000000, 3, 'a', ?), (?, 1, 100, 0, 'a', ?), (?, 1, 100, 1, 'a', ?)",
        older,
        Date.now(),
        pick,
        Date.now(),
        a,
        Date.now(),
        b,
        Date.now(),
      );
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        "a".repeat(40),
      );
      const job = { pick, key: `${key}/out.pack`, extras: [], older: [older] };
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_job', ?)",
        JSON.stringify(job),
      );
      const rewrites: Sent[] = [];
      const repacks: unknown[] = [];
      let answer: () => Response = () =>
        Response.json({ running: true }, { status: 202 });
      patchEnv(inst, {
        EngineDomain: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async (req: Request) => {
              if (req.url.endsWith("/rewrite")) {
                rewrites.push(await req.json<Sent>());
                return answer();
              }
              if (req.url.endsWith("/repack")) {
                repacks.push(await req.json());
                return Response.json({ objects: 7, bytes: 300 });
              }
              if (req.url.endsWith("/forget"))
                return Response.json({ forgotten: 1 });
              return new Response("not in this test", { status: 503 });
            },
          }),
        },
      });

      // While the rewrite runs, the alarm collects it and repacks nothing.
      await inst.alarm();
      expect(repacks, "no repack while a rewrite is under way").toEqual([]);
      expect(rewrites.length).toBe(1);
      expect(meta("reclaim_job")).toBeDefined();

      // The older pack leaves the list while the call is out (a repack that ran before this
      // guard, or any other way): the answer is refused, and its output and extras are garbage.
      answer = () => {
        sql.exec("DELETE FROM packs WHERE key = ?", older);
        return done([{ key: `${key}/x.pack`, objects: 1, bytes: 10 }]);
      };
      sql.exec("UPDATE meta SET v = '0' WHERE k = 'reclaim_retry'");
      await inst.alarm();
      expect(rewrites.length).toBe(2);
      expect(meta("reclaim_job"), "dropped").toBeUndefined();
      expect(listed(), "the pick stays, not replaced").toEqual([pick, a, b]);
      const garbage = sql
        .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
        .toArray()
        .map((r) => r.key);
      expect(garbage).toContain(job.key);
      expect(garbage).toContain(`${key}/x.pack`);
      expect(garbage).not.toContain(pick);

      // Once no rewrite is under way, the repack goes.
      await inst.alarm();
      expect(repacks.length).toBe(1);
    });
  });

  it("a rewrite job begun before older packs were kept is dropped, never swapped", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 9, 900, 0, 'a', ?)",
        `${key}/old.pack`,
        Date.now(),
      );
      const job = {
        pick: `${key}/old.pack`,
        key: `${key}/out.pack`,
        extras: [],
      };
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_job', ?)",
        JSON.stringify(job),
      );
      const calls: Sent[] = [];
      patchEnv(inst, { EngineDomain: engine(calls, [], () => done([])) });
      await inst.alarm();
      expect(calls.length, "no engine call").toBe(0);
      expect(
        sql.exec("SELECT 1 FROM meta WHERE k = 'reclaim_job'").toArray(),
      ).toEqual([]);
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM packs")
          .toArray()
          .map((r) => r.key),
      ).toEqual([`${key}/old.pack`]);
    });
  });
  it("an expiry asked for while a scan is out isn't held to the daily scan: the next turn scans", async () => {
    // The kept-tips test's stall: expireKept cleared reclaim_at while a scan was out, the scan set
    // it again on finishing, and the expiry's rewrite waited RECLAIM_EVERY_MS.
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 3, 300, 0, 'a', ?)",
        `${key}/one.pack`,
        Date.now(),
      );
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?), ('refs/archive/heads/a/20261201T000000Z', ?)",
        "a".repeat(40),
        "b".repeat(40),
      );
      sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('reclaim_due', '1')",
      );
      const scans: string[][] = [];
      patchEnv(inst, {
        EngineDomain: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async (req: Request) => {
              if (!req.url.endsWith("/scan"))
                return new Response("not in this test", { status: 503 });
              const { roots } = await req.json<{ roots: string[] }>();
              scans.push(roots);
              // An administrator expires the kept tips while the first scan is out.
              if (scans.length === 1)
                expect((await inst.expireKept(Date.now())).kept).toBe(1);
              return Response.json({
                packs: [
                  {
                    key: `${key}/one.pack`,
                    bytes: 300,
                    live: 300,
                    unreachable: 0,
                    duplicates: 0,
                  },
                ],
              });
            },
          }),
        },
      });

      await inst.alarm();
      expect(scans.length, "the scan that was due").toBe(1);
      expect(scans[0], "walked with the kept tip").toContain("b".repeat(40));

      await inst.alarm();
      expect(
        sql
          .exec("SELECT 1 FROM refs WHERE name LIKE 'refs/archive/%'")
          .toArray().length,
        "the kept tip expired",
      ).toBe(0);
      expect(scans.length, "scanned again at once, without it").toBe(2);
      expect(scans[1]).not.toContain("b".repeat(40));
    });
  });
});
