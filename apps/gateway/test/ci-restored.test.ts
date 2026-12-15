// A restore starts no CI run (the export leaves out ci_dispatches: repo/export.ts), so the runs it
// brings back queued or in progress end cancelled at once, saying why (CiStore.restored), instead
// of waiting for the watchdog to call them failures. Completed runs are untouched.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { assert, expect, it } from "vitest";
import { CiStore } from "../src/ci/store";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

it("runs in flight at the export end cancelled by the restore; their jobs say why; concurrency places go", async () => {
  await runInDurableObject(
    await constructed(repoStub(env, "acceptance/ci-restored")),
    async (_: Repo, state) => {
      const s = new CiStore(state.storage, env, "acceptance/ci-restored");
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO ci_workflows (path, name, created_at, updated_at) VALUES ('.github/workflows/ci.yml', 'CI', 0, 0)",
      );
      const suite = (sha: string) =>
        sql
          .exec<{ id: number }>(
            "INSERT INTO ci_suites (head_sha, head_branch, creator, created_at, updated_at) VALUES (?, 'main', 'github-actions', 0, 0) RETURNING id",
            sha,
          )
          .one().id;
      const run = (status: string, conclusion: string | null) =>
        sql
          .exec<{ id: number }>(
            `INSERT INTO ci_runs (workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor, status, conclusion, suite_id, created_at, updated_at, run_started_at, last_seen)
           VALUES (1, 1, 1, ?, '{}', 'push', 'a', 'refs/heads/main', 'x', 'x', ?, ?, ?, 0, 0, 0, 0) RETURNING id`,
            crypto.randomUUID(),
            status,
            conclusion,
            suite("a"),
          )
          .one().id;
      const jobRow = (
        runId: number,
        name: string,
        status: string,
        conclusion: string | null,
      ) =>
        sql
          .exec<{ id: number }>(
            `INSERT INTO ci_checks (kind, run_id, attempt, job_key, needs, suite_id, head_sha, head_branch, name, status, conclusion, steps, started_at, created_at, updated_at, creator)
           VALUES ('job', ?, 1, ?, '[]', 1, 'a', 'refs/heads/main', ?, ?, ?, '[]', 0, 0, 0, 'github-actions') RETURNING id`,
            runId,
            name,
            name,
            status,
            conclusion,
          )
          .one().id;

      const queued = run("queued", null); // no runner took it: no job yet
      const going = run("in_progress", null);
      const done1 = jobRow(going, "build", "completed", "success");
      const live1 = jobRow(going, "test", "in_progress", null);
      const live2 = jobRow(going, "lint", "queued", null);
      const finished = run("completed", "success");
      jobRow(finished, "build", "completed", "success");
      sql.exec(
        "INSERT INTO ci_concurrency (kind, id, run_id, grp, label, state, at) VALUES ('run', ?, ?, 'deploy', 'deploy', 'running', 0)",
        going,
        going,
      );

      expect(s.restored(Date.now())).toBe(2);

      const runOf = (id: number) =>
        sql
          .exec<{ status: string; conclusion: string | null }>(
            "SELECT status, conclusion FROM ci_runs WHERE id = ?",
            id,
          )
          .one();
      expect(runOf(queued)).toEqual({
        status: "completed",
        conclusion: "cancelled",
      });
      expect(runOf(going)).toEqual({
        status: "completed",
        conclusion: "cancelled",
      });
      expect(runOf(finished)).toEqual({
        status: "completed",
        conclusion: "success",
      });

      const jobOf = (id: number) =>
        sql
          .exec<{
            status: string;
            conclusion: string | null;
            output: string | null;
          }>(
            "SELECT status, conclusion, output FROM ci_checks WHERE id = ?",
            id,
          )
          .one();
      expect(jobOf(done1)).toMatchObject({
        status: "completed",
        conclusion: "success",
      });
      for (const j of [live1, live2]) {
        const r = jobOf(j);
        expect([r.status, r.conclusion]).toEqual(["completed", "cancelled"]);
        expect((JSON.parse(r.output!) as { title: string }).title).toBe(
          "Cancelled by a restore",
        );
      }
      // The run no runner took gets a "(runner)" job saying why, as a refused dispatch does.
      const stand = sql
        .exec<{ name: string; conclusion: string; output: string }>(
          "SELECT name, conclusion, output FROM ci_checks WHERE run_id = ?",
          queued,
        )
        .toArray();
      expect(stand.map((x) => [x.name, x.conclusion])).toEqual([
        ["(runner)", "cancelled"],
      ]);
      const [runner] = stand;
      assert(runner !== undefined, "no (runner) job");
      expect(
        (JSON.parse(runner.output) as { summary: string }).summary,
      ).toMatch(/A restore doesn't start runs: re-run it/);

      // The concurrency group the run held is free again.
      expect(
        sql
          .exec("SELECT 1 FROM ci_concurrency WHERE run_id = ?", going)
          .toArray(),
      ).toEqual([]);
      // Nothing left in flight: a second call finds nothing.
      expect(s.restored(Date.now())).toBe(0);
    },
  );
});
