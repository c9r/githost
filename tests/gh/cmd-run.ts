// tests/gh: gh run list / view / view --log / watch / rerun, on githost's CI (docs/using/ci.md).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

/** The fields of a workflow run these checks read. */
interface WorkflowRun {
  id: number;
  conclusion: string | null;
  status: string;
  run_attempt: number;
}

export default async function run(t: GhCtx) {
  const { R, tmp, admin, mkAgent, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("ugina"));
  const olga = ghUser(await mkAgent("uolga"));
  const name = `run-${R}`;
  const full = `acceptance/${name}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [],
  });
  const rest = async <T = unknown>(path: string): Promise<T> =>
    JSON.parse((await gina.gh(["api", path])).stdout) as T;
  const dir = join(tmp, `run-${name}`);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  gina.git(["init", "-q", "-b", "main"], dir);
  writeFileSync(
    join(dir, ".github/workflows/ci.yml"),
    "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Greet\n        run: echo hello-from-the-run\n      - run: sleep 3\n",
  );
  gina.git(["add", "."], dir);
  gina.git(["commit", "-qm", "ci"], dir);
  gina.git(["push", "-q", `http://github.localhost/${full}.git`, "main"], dir);
  /** Polls `f` until it answers something other than undefined, and returns that. */
  const until = async <T>(
    f: () => Promise<T | undefined>,
    what: string,
    ms = 120_000,
  ): Promise<T> => {
    const t = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t > ms)
        throw new Error(`${what}: not after ${ms / 1000} s`);
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  const runs = await until(
    async () =>
      (
        await rest<{ workflow_runs: WorkflowRun[] }>(
          `repos/${full}/actions/runs`,
        )
      ).workflow_runs.at(0),
    "the push's run",
  );
  const id = String(runs.id);

  await check("gh run list: the push's run", async () => {
    const r = await gina.gh(["run", "list", "-R", full]);
    expect(
      r.stdout.includes("CI") && r.stdout.includes(id),
      `list:\n${r.stdout}`,
    );
    const j: unknown = JSON.parse(
      (
        await gina.gh([
          "run",
          "list",
          "-R",
          full,
          "--json",
          "databaseId,workflowName,event,headBranch",
        ])
      ).stdout,
    );
    eq(
      j,
      [
        {
          databaseId: runs.id,
          event: "push",
          headBranch: "main",
          workflowName: "CI",
        },
      ],
      "json",
    );
  });
  await check(
    "gh run watch --exit-status: follows the run until it succeeds",
    async () => {
      const r = await gina.gh([
        "run",
        "watch",
        id,
        "-R",
        full,
        "--exit-status",
        "-i",
        "1",
      ]);
      // --exit-status: gh exits non-zero unless the run succeeded (gh() rejects on that). The run
      // races watch: drawn while going, its job reads "build (ID …)"; done before the first draw,
      // "build in 6s (ID …)"; done before watch starts, gh says so and draws nothing.
      const out = r.stdout + r.stderr;
      expect(
        (/build( in \S+)? \(ID/.test(out) && out.includes("✓ main CI")) ||
          out.includes("has already completed with 'success'"),
        `watch:\n${out.slice(-800)}`,
      );
      eq(
        (await rest<WorkflowRun>(`repos/${full}/actions/runs/${id}`))
          .conclusion,
        "success",
        "conclusion",
      );
    },
  );
  await check(
    "gh run view: the run and its job; --log has the step's output",
    async () => {
      const v = await gina.gh(["run", "view", id, "-R", full]);
      expect(
        v.stdout.includes("build") && /✓|success/i.test(v.stdout),
        `view:\n${v.stdout}`,
      );
      const l = await gina.gh(["run", "view", id, "-R", full, "--log"]);
      expect(
        l.stdout.includes("hello-from-the-run"),
        `log:\n${l.stdout.slice(-1500)}`,
      );
    },
  );
  await check("gh run rerun: a second attempt, which succeeds", async () => {
    await gina.gh(["run", "rerun", id, "-R", full]);
    const r = await until(async () => {
      const x = await rest<WorkflowRun>(`repos/${full}/actions/runs/${id}`);
      return x.run_attempt === 2 && x.status === "completed" ? x : undefined;
    }, "attempt 2 completed");
    eq(r.conclusion, "success", "attempt 2");
  });
  await check("gh run: an outsider sees no runs", async () => {
    const r = await olga.gh(["run", "list", "-R", full], { ok: false });
    expect(r.code !== 0, `outsider: ${r.stdout}`);
  });
}
