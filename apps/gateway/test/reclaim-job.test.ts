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
});
