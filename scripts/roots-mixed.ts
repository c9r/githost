// `node scripts/roots-mixed.ts [live-commit]`: the roots log's mixed versions, on the real code on
// both sides (program projects/platform/notebooks/pack-upkeep.md: mixed versions are covered by
// tests, not by a walk). For a machine with the whole toolchain (GitHub's): it builds a second tree
// at the commit live before the roots log (26fd7dd4ef unless given), and builds and runs its engine
// and its Repo with their own tests, each with this tree's cases added:
//
// 1. The live Repo starts a scan (apps/repo/test/roots-mixed-repo.ts, called from that tree's
//    reclaim.test.ts), and takes the new engine's kind of report. The job it sent is kept.
// 2. The live engine, built as it deploys (apps/engine/test/roots-mixed.ts, called from that tree's
//    engine-domain.test.ts): given the new Repo's job before this fix (`rootsKey` and `delta`) it
//    loses the commit pushed between the stored list and the job, and given the new Repo's job now
//    (`roots`) it refuses it.
// 3. This engine runs the live Repo's job from step 1, and walks the whole list.
//
// It changes nothing in this tree; the second tree is a worktree under $TMPDIR, removed at the end.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
// In full: a shallow checkout (GitHub's) fetches a commit only by its whole id.
const LIVE = process.argv[2] ?? "26fd7dd4ef11dbb24d91943634e5ad62e6c0838e";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "roots-mixed-"));
const live = join(tmp, "live");

/** Run `cmd` in `cwd`, its output passed through; → its stdout when `capture`. */
function run(
  cwd: string,
  cmd: string,
  args: string[],
  capture = false,
  env: Record<string, string> = {},
): string {
  console.log(`roots-mixed: ${cmd} ${args.join(" ")} (in ${cwd})`);
  const out = execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    env: { ...process.env, ...env },
  });
  if (capture) process.stdout.write(out);
  return capture ? out : "";
}

try {
  try {
    run(ROOT, "git", ["cat-file", "-e", `${LIVE}^{commit}`]);
  } catch {
    run(ROOT, "git", ["fetch", "--quiet", "origin", LIVE]);
  }
  run(ROOT, "git", ["worktree", "add", "--detach", live, LIVE]);
  run(live, "pnpm", ["install", "--frozen-lockfile"]);

  // 1. The live Repo.
  copyFileSync(
    join(ROOT, "apps/repo/test/roots-mixed-repo.ts"),
    join(live, "apps/repo/test/roots-mixed-repo.ts"),
  );
  appendFileSync(
    join(live, "apps/repo/test/reclaim.test.ts"),
    `
import { rootsMixedRepo } from "./roots-mixed-repo.ts";
rootsMixedRepo({
  repository,
  step,
  post,
  swap: (repoId, jobId) =>
    inRepo(repoId, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId });
      return PacksSql.selectJob(c.sql, jobId)?.state;
    }),
});
`,
  );
  const repoOut = run(
    join(live, "apps/repo"),
    "pnpm",
    ["exec", "vitest", "run", "test/reclaim.test.ts", "-t", "mixed versions"],
    true,
  );
  const line = repoOut.split("\n").find((l) => l.includes("ROOTS-MIXED-JOB "));
  if (line === undefined) throw new Error("the live Repo printed no job");
  const job = join(tmp, "old-job.json");
  writeFileSync(job, line.slice(line.indexOf("ROOTS-MIXED-JOB ") + 16));

  // 2. The live engine.
  appendFileSync(
    join(live, "apps/engine/test/engine-domain.test.ts"),
    `
import { rootsMixed } from ${JSON.stringify(join(ROOT, "apps/engine/test/roots-mixed.ts"))};
rootsMixed(
  { client: (c, head, body) => client(c, head, body ?? null), grant, git, mf: () => mf, tmp },
  "live",
);
`,
  );
  run(join(live, "apps/engine"), "node", [
    "--test",
    "test/engine-domain.test.ts",
  ]);

  // 3. This engine, with the live Repo's job.
  run(
    join(ROOT, "apps/engine"),
    "node",
    ["--test", "test/engine-domain.test.ts"],
    false,
    { ROOTS_MIXED_OLD_JOB: job },
  );
  console.log("roots-mixed: every case passed");
} finally {
  try {
    execFileSync("git", ["worktree", "remove", "--force", live], { cwd: ROOT });
  } catch {
    // never made
  }
  rmSync(tmp, { recursive: true, force: true });
}
