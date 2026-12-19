// The roots log's mixed versions, on real engines (program projects/platform/notebooks/pack-upkeep.md:
// mixed versions are covered by tests, not by a walk). A deploy runs the new Repo beside the old
// engine for a while, or the old Repo beside the new engine. These cases run in engine-domain.test.ts
// against this engine, and, on a GitHub machine, against the engine live before the roots log: the
// same file appended to that engine's own test, which builds it as it deploys (scripts/roots-mixed.ts).
//
// The repository has two commits, A and then B, each pushed in a pack of its own. The roots object
// stored lists A alone, and B is in the job's delta: a push between the stored list and the job.
// - The new Repo before this fix sent `rootsKey` and `delta`. The live engine, which knows no delta,
//   walks from A alone, and the scan finds B's pack unreachable: a rewrite would have dropped B.
//   That's the fault this fix closes, shown on the live code.
// - The new Repo sends `roots`. The live engine refuses the job (400), so nothing runs from a list it
//   read wrong; this engine walks A and B, and says what it was given.
// - The old Repo sends `rootsKey` with the whole list. Both engines walk it all; this one says what it
//   was given, which the old Repo leaves unread.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Miniflare } from "miniflare";
// This tree's, wherever the cases run: they live here.
import { rootsDigest } from "../src/engine.ts";

/** What the cases use of the engine test they're appended to: its own helpers, as they are there. */
interface Harness {
  readonly client: (
    call: string,
    head: unknown,
    body?: Uint8Array | null,
  ) => Promise<Response>;
  readonly grant: (
    purpose: "push" | "job",
    scope: { read: string[]; keys: string[]; forget: string[] },
    write?: string | null,
    repo?: string,
  ) => Promise<string>;
  readonly git: (cwd: string, ...args: string[]) => string;
  readonly mf: () => Miniflare;
  readonly tmp: string;
}

/** Which engine runs: the one live before the roots log, or this one. */
type Engine = "live" | "this";

const REPO = "r5";
const ZERO = "0".repeat(40);

/** A JSON object's field. */
const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

function rootsMixed(h: Harness, engine: Engine): void {
  void describe(`the roots log's mixed versions, on ${engine === "live" ? "the engine live before it" : "this engine"}`, () => {
    const work = join(h.tmp, "mixed");
    const k1 = `${REPO}/1700000000000-0000-a.pack`;
    const k2 = `${REPO}/1700000000001-0000-b.pack`;
    const scope = { read: [REPO], keys: [k1, k2], forget: [] };
    let a = "";
    let b = "";
    let jobs = 0;

    /** Push `tip` (its objects since `from`) into `key`, `from` being the branch's old tip. */
    async function push(
      tip: string,
      from: string,
      key: string,
      objects: number,
    ): Promise<number> {
      const bytes = execPack(
        work,
        from === ZERO ? `${tip}\n` : `${tip}\n^${from}\n`,
      );
      const keys = from === ZERO ? [] : [k1];
      const s = { read: [REPO], keys, forget: [] };
      const res = await h.client(
        "receivePack",
        {
          grant: await h.grant("push", s, REPO, REPO),
          scope: s,
          objects,
          bytes: 0,
          key,
          commands: [{ ref: "refs/heads/main", old: from, new: tip }],
          head: from === ZERO ? null : { ref: "refs/heads/main", oid: from },
          hooks: null,
          pathGrant: null,
        },
        bytes,
      );
      assert.equal(res.status, 200, await res.clone().text());
      const v: unknown = await res.json();
      assert.equal(field(v, "stored"), true, JSON.stringify(v));
      const n = field(v, "objects");
      assert.ok(typeof n === "number");
      return n;
    }

    /** Store a roots object listing `oids`, under a key of this repository's. */
    async function rootsObject(
      name: string,
      oids: readonly string[],
    ): Promise<string> {
      const key = `${REPO}/1700000000009-${name}.roots`;
      const bucket = await h.mf().getR2Bucket("packs", "githost-engine");
      await bucket.put(`packs/${key}`, oids.map((o) => o + "\n").join(""));
      return key;
    }

    /** Start a scan of `job`'s shape: its status, and its report once there is one. */
    async function scan(
      job: Record<string, unknown>,
    ): Promise<{ status: number; report: Record<string, unknown> | null }> {
      const id = `mixed-${engine}-${String(++jobs)}`;
      const res = await h.client("startJob", {
        grant: await h.grant("job", scope, REPO, REPO),
        scope,
        objects: 0,
        bytes: 0,
        job_id: id,
        job: { kind: "scan", ...job },
      });
      const status = res.status;
      await res.arrayBuffer();
      if (status !== 200) return { status, report: null };
      const reports = await h.mf().getKVNamespace("REPORTS", "jobs-sink");
      for (let i = 0; i < 400; i++) {
        const got = await reports.get(id, "text");
        if (got !== null)
          return { status, report: JSON.parse(got) as Record<string, unknown> };
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no report for ${id}`);
    }

    /** The bytes the scan found unreachable in B's pack. */
    function unreachableInB(report: Record<string, unknown> | null): number {
      const result = field(report, "result");
      assert.equal(field(result, "ok"), true, JSON.stringify(report));
      const packs = field(field(result, "value"), "packs");
      assert.ok(Array.isArray(packs));
      const p: unknown = (packs as unknown[]).find(
        (x) => field(x, "key") === k2,
      );
      const n = field(p, "unreachable");
      assert.ok(typeof n === "number", JSON.stringify(packs));
      return n;
    }

    void it("pushes A, then B on top of it, each in a pack of its own", async () => {
      h.git(h.tmp, "init", "-q", "-b", "main", work);
      writeFileSync(join(work, "a.txt"), "a\n");
      h.git(work, "add", "a.txt");
      h.git(work, "commit", "-qm", "A");
      a = h.git(work, "rev-parse", "HEAD");
      const n = await push(a, ZERO, k1, 0);
      writeFileSync(join(work, "b.txt"), "b\n".repeat(1000));
      h.git(work, "add", "b.txt");
      h.git(work, "commit", "-qm", "B");
      b = h.git(work, "rev-parse", "HEAD");
      await push(b, a, k2, n);
    });

    const delta = () => ({ base: 1, visible: [b], kept: [], removed: [] });

    if (engine === "live")
      void it("loses B when given the stored list and a delta: the fault, on the live engine", async () => {
        const key = await rootsObject("base", [a]);
        const { status, report } = await scan({
          rootsKey: key,
          delta: delta(),
        });
        assert.equal(status, 200);
        assert.ok(
          unreachableInB(report) > 0,
          "B's pack is unreachable from A alone",
        );
      });

    void it(
      engine === "live"
        ? "refuses the roots the new Repo sends, so nothing runs from a list read without its delta"
        : "walks the stored list with its delta, and says what it was given",
      async () => {
        const key = await rootsObject("sent", [a]);
        const roots = { key, count: 2, delta: delta() };
        const { status, report } = await scan({ roots });
        if (engine === "live") {
          assert.equal(status, 400);
          return;
        }
        assert.equal(status, 200);
        assert.equal(unreachableInB(report), 0);
        assert.deepEqual(field(report, "roots"), {
          key,
          count: 2,
          digest: await rootsDigest(roots),
        });
      },
    );

    void it("walks the whole list the old Repo sends", async () => {
      // The live Repo's own scan job, captured from its test (scripts/roots-mixed.ts), its keys put
      // in this repository; else the shape it builds, as read from it.
      const captured = process.env.ROOTS_MIXED_OLD_JOB;
      const job: Record<string, unknown> =
        captured === undefined
          ? { kind: "scan", rootsKey: "", visible: 2, hidden: [] }
          : (JSON.parse(readFileSync(captured, "utf8")) as Record<
              string,
              unknown
            >);
      assert.equal(job.kind, "scan");
      assert.ok(
        !("roots" in job) && !("delta" in job),
        "the old Repo sends neither",
      );
      const key = await rootsObject("whole", [a, b]);
      const { kind: _, reach: __, ...rest } = job;
      const { status, report } = await scan({ ...rest, rootsKey: key });
      assert.equal(status, 200);
      assert.equal(unreachableInB(report), 0);
      if (engine === "this") {
        assert.deepEqual(field(report, "roots"), {
          key,
          count: null,
          digest: await rootsDigest({ key }),
        });
        const out = process.env.ROOTS_MIXED_REPORT;
        if (out !== undefined) writeFileSync(out, JSON.stringify(report));
      }
    });
  });
}

/** git pack-objects of `revs` in `cwd`. */
function execPack(cwd: string, revs: string): Uint8Array {
  return new Uint8Array(
    execFileSync("git", ["pack-objects", "--stdout", "--revs"], {
      cwd,
      input: revs,
    }),
  );
}

export type { Engine, Harness };
export { rootsMixed };
