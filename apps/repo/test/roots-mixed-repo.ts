// The roots log's mixed versions, on the Repo live before it (program projects/platform/notebooks/
// pack-upkeep.md: mixed versions are covered by tests, not by a walk). scripts/roots-mixed.ts copies
// this file into that tree's test folder and calls it from its own reclaim.test.ts, with its own
// helpers, so the code that runs is the live Repo's. It isn't run against this tree's Repo, whose
// jobs carry `roots` (reclaim.test.ts covers those).
//
// The live Repo starts a scan as it does on githost.ai: the job is printed on a line of its own
// (ROOTS-MIXED-JOB), for apps/engine/test/roots-mixed.ts to run on the new engine. Then the new
// engine's report, which says what it was given (`roots`), is posted to it: the live Repo must
// take it and swap it as it takes a report without.
import type { JobRequest, PackJobReport } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";

/** What the cases use of the live Repo's reclaim.test.ts: its own helpers, as they are there. */
interface Harness {
  readonly repository: (
    repoId: number,
    n: number,
    started: JobRequest[],
  ) => Promise<string[]>;
  readonly step: (repoId: number) => Promise<void>;
  readonly post: (
    repoId: number,
    jobId: string,
    body: PackJobReport,
  ) => Promise<Response>;
  /** packs/swap for `jobId`, and the job's state after. */
  readonly swap: (repoId: number, jobId: string) => Promise<string | undefined>;
}

function rootsMixedRepo(h: Harness): void {
  describe("the roots log's mixed versions: the live Repo beside the new engine", () => {
    it("sends a scan the new engine takes, and swaps a report that says what the engine was given", async () => {
      const started: JobRequest[] = [];
      const [pick] = await h.repository(9701, 1, started);
      if (pick === undefined) throw new Error("one pack");
      await h.step(9701);
      const [req] = started;
      if (req?.job.kind !== "scan") throw new Error("no scan");
      console.log("ROOTS-MIXED-JOB " + JSON.stringify(req.job));
      const job: Record<string, unknown> = { ...req.job };
      expect(typeof job.rootsKey).toBe("string");
      expect("roots" in job || "delta" in job).toBe(false);
      // As the new engine reports a job sent `rootsKey`: the object read, no count, its digest.
      const report = {
        repo: "r9701",
        job_id: req.job_id,
        kind: "scan",
        roots: { key: job.rootsKey, count: null, digest: "0".repeat(64) },
        result: {
          ok: true,
          kind: "scan",
          value: {
            packs: [
              {
                key: pick,
                bytes: 1000,
                live: 1000,
                unreachable: 0,
                duplicates: 0,
              },
            ],
            reachable: 1,
            missing: 0,
          },
        },
      } as PackJobReport;
      expect((await h.post(9701, req.job_id, report)).status).toBe(200);
      expect(await h.swap(9701, req.job_id)).toBe("swapped");
    });
  });
}

export type { Harness };
export { rootsMixedRepo };
