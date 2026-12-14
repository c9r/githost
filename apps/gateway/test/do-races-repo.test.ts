// Interleavings across the Repo DO's awaits (program projects/platform/notebooks/do-concurrency.md).
// Each test builds its interleaving deterministically (./interleave.ts): a binding of the live
// instance is replaced so that, inside the await the race needs, the call another request would
// make at that moment runs on the same instance.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import { patchEnv } from "./interleave";

const ZERO = "0".repeat(40);

let n = 0;
/** A fresh repository's Repo DO, its storage key `r<id>`. */
async function freshRepo() {
  const id = 99_300 + ++n;
  const name = `races${n}`;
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

/** An engine that answers every call with `body` (engineFetch goes through EngineDomain when bound). */
function engine(answer: (url: string) => Response) {
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (req: Request | string) =>
        Promise.resolve(answer(typeof req === "string" ? req : req.url)),
    }),
  };
}

describe("Repo: a repack and a push", () => {
  it("a push the engine checked against the packs a repack replaced isn't counted as overlapping its output", async () => {
    const { stub, key } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      // Overlapping packs, so the alarm plans a repack of them.
      for (let i = 0; i < 12; i++)
        sql.exec(
          "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, 1, 100, 1, 'a', ?)",
          `${key}/${i}.pack`,
          Date.now(),
        );
      // What the push's engine check saw: the packs before the repack.
      const known = sql
        .exec<{ key: string }>("SELECT key FROM packs ORDER BY seq")
        .toArray()
        .map((r) => r.key);
      patchEnv(inst, {
        EngineDomain: engine((url) =>
          url.endsWith("/repack")
            ? Response.json({ objects: 12, bytes: 1200 })
            : new Response("not in this test", { status: 503 }),
        ),
      });
      await inst.alarm();
      expect(
        sql.exec("SELECT count(*) AS n FROM packs").one().n,
        "the repack swapped",
      ).toBeLessThan(12);
      const results = await inst.update(
        "a",
        [{ ref: "refs/heads/main", old: ZERO, new: "a".repeat(40) }],
        false,
        {
          key: `${key}/pushed.pack`,
          objects: 1,
          bytes: 10,
          duplicates: 0,
          agent: "a",
          known,
        },
      );
      expect(results[0]?.error ?? null).toBeNull();
      expect(
        sql
          .exec<{ duplicates: number }>(
            "SELECT duplicates FROM packs WHERE key = ?",
            `${key}/pushed.pack`,
          )
          .one().duplicates,
        "the push holds no object the repack's output holds beyond what it was checked against",
      ).toBe(0);
    });
  });
});

describe("Repo: a push's provenance", () => {
  it("a release tag that lands while a push's events are still being sent doesn't take the push's sessions", async () => {
    const { stub } = await freshRepo();
    const oid = "b".repeat(40);
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const full = `ai-org/${inst.state().key ?? ""}`;
      // While the push's outbox flush awaits its queue send, a release with a new tag is saved
      // (saveRelease applies the tag outside push()).
      const outbox: unknown = Reflect.get(inst, "outbox");
      const host: unknown =
        typeof outbox === "object" && outbox !== null
          ? Reflect.get(outbox, "h")
          : undefined;
      if (typeof host !== "object" || host === null)
        throw new Error("no outbox host");
      let landed = false;
      const send = async () => {
        if (!landed) {
          landed = true;
          await inst.saveRelease(
            { repo: full, name: "rel-bot", kind: "agent" },
            undefined,
            {
              tag: "v1",
              target: oid,
              name: null,
              body: null,
              draft: false,
              prerelease: false,
            },
            { ref: "refs/tags/v1", old: ZERO, new: oid },
            { origin: "http://h", full },
          );
        }
      };
      Reflect.set(host, "queue", { send, sendBatch: send });
      const results = await inst.update(
        { repo: full, name: "pusher", kind: "agent" },
        [{ ref: "refs/heads/main", old: ZERO, new: oid }],
        false,
        undefined,
        {
          session: null,
          trailers: ["https://sessions.test/s1"],
          truncated: false,
        },
      );
      expect(results[0]?.error ?? null).toBeNull();
      expect(landed, "the release landed inside the push's send").toBe(true);
      const sessions = (ref: string) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'push'",
          )
          .toArray()
          .map(
            (r) =>
              JSON.parse(r.payload) as {
                ref: string;
                provenance?: { sessions?: string[] };
              },
          )
          .find((p) => p.ref === ref)?.provenance?.sessions;
      expect(sessions("refs/heads/main")).toEqual(["https://sessions.test/s1"]);
      expect(sessions("refs/tags/v1")).toEqual([]);
    });
  });
});

describe("Repo: the outbox", () => {
  it("a flush asked for while the last bounded round sends has its events go out from the alarm", async () => {
    const { stub } = await freshRepo();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      const outbox: unknown = Reflect.get(inst, "outbox");
      const host: unknown =
        typeof outbox === "object" && outbox !== null
          ? Reflect.get(outbox, "h")
          : undefined;
      if (typeof host !== "object" || host === null)
        throw new Error("no outbox host");
      // Each send of the flush's rounds, a write lands (a new branch): its flush joins this one.
      // Not awaited: the write's own flush joins this one, which is waiting on this send.
      let sends = 0;
      const writes: Promise<unknown>[] = [];
      const send = () => {
        sends++;
        if (sends <= 3)
          writes.push(
            inst.update(
              "w",
              [
                {
                  ref: `refs/heads/b${sends}`,
                  old: ZERO,
                  new: "c".repeat(40),
                },
              ],
              false,
            ),
          );
        return Promise.resolve();
      };
      Reflect.set(host, "queue", { send, sendBatch: send });
      await state.storage.deleteAlarm();
      await inst.update(
        "w",
        [{ ref: "refs/heads/main", old: ZERO, new: "c".repeat(40) }],
        false,
      );
      await Promise.all(writes);
      expect(sends, "three rounds sent").toBe(3);
      const unsent = sql
        .exec("SELECT count(*) AS n FROM repo_events WHERE sent = 0")
        .one().n;
      expect(unsent, "the last write's events wait").toBeGreaterThan(0);
      const at = await state.storage.getAlarm();
      expect(at, "the alarm sends them").not.toBeNull();
      expect(at ?? Infinity).toBeLessThanOrEqual(Date.now());
    });
  });
});
