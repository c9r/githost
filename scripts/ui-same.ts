#!/usr/bin/env node
// `pnpm ui:same <base> [--only id,id] [--keep]`: prove a change moves no pixels, on every page.
//
// The gate's baselines cover nine pages; a refactor (a component factored out of page styles, a
// stylesheet split) has to show it changes nothing on all of them. This shoots every page and
// state in scripts/ui-pages.ts (focus shots aside), light and dark, 1440 and 390, at <base>
// (a commit: main, a merge-base, a SHA) and then at the working tree, and compares them pixel for
// pixel with the gate's own capture, normalization and comparison (tests/ui/run.ts --every-page,
// tests/ui/shoot.ts). Nothing is committed: the base's shots live in .ui-same/ and go when it
// passes (--keep keeps them).
//
// How: the base's tree is checked out in place (detached), served and seeded at the gate's
// SEED_NOW, and shot with *this* tree's harness (copied to .ui-same/harness first, so a base from
// before --every-page existed works); then this tree is checked out again and checked against
// those shots. Committed changes only: it refuses to start with uncommitted changes to tracked
// files, and always returns to the branch it started on.
//
// Exit 0: every page view the same (each failure prints its diff, actual and base PNGs). Long:
// ~2 × 100 pages × 4 views; run it under a time bound (program's projects/web/tools/bounded.sh).
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
/** A flag's value; an empty one ("") reads as not given. */
const opt = (k: string): string | undefined => {
  const i = args.indexOf(k);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === "" ? undefined : v;
};
const base =
  args.find(
    (a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1] === "--only"),
  ) ?? "";
if (base === "") {
  console.error("usage: pnpm ui:same <base-commit> [--only id,id] [--keep]");
  process.exit(2);
}
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};
const say = (s: string) => console.log(`[ui-same] ${s}`);

if (git("status", "--porcelain", "--untracked-files=no") !== "") {
  console.error(
    "ui-same: commit or stash your changes first (it checks the base out in place, then comes back)",
  );
  process.exit(2);
}
const baseSha = git("rev-parse", "--short=8", `${base}^{commit}`);
const headSha = git("rev-parse", "--short=8", "HEAD");
const branch = git("symbolic-ref", "-q", "--short", "HEAD");
const back = branch !== "" ? branch : git("rev-parse", "HEAD");
const work = join(root, ".ui-same");
const harness = join(work, "harness"),
  shots = join(work, `base-${baseSha}`);
rmSync(harness, { recursive: true, force: true });
mkdirSync(harness, { recursive: true });
// The harness: run.ts and what it imports, at this tree's version. Under the checkout, so its
// packages (playwright-core, pngjs, pixelmatch) resolve from the checkout's node_modules.
for (const f of [
  "tests/ui",
  "tests/api/fake-runner.ts",
  "tests/port.ts",
  "scripts/ui-pages.ts",
  "scripts/seed-ci.ts",
])
  cpSync(join(root, f), join(harness, f), { recursive: true });

const onlyIds = opt("--only");
const only = onlyIds !== undefined ? ["--only", onlyIds] : [];
const run = (
  runner: string,
  extra: string[],
  env: Record<string, string> = {},
) =>
  spawnSync(
    process.execPath,
    [
      runner,
      "--serve",
      "--every-page",
      "--baselines",
      shots,
      ...only,
      "--visual-only",
      ...extra,
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        UI_ROOT: root,
        UI_DIFF_DIR: join(work, "diff"),
        ...env,
      },
    },
  ).status; // null when a signal stopped it

let status: number | null = 1;
let returned = false;
const goBack = () => {
  if (!returned) {
    git("checkout", "-q", back);
    returned = true;
  }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.once(sig, () => {
    try {
      goBack();
    } finally {
      process.exit(130);
    }
  });
try {
  say(`shooting the base, ${baseSha}, into ${shots}`);
  rmSync(shots, { recursive: true, force: true });
  git("checkout", "-q", "--detach", baseSha);
  const shot = run(join(harness, "tests/ui/run.ts"), [
    "--update",
    "--no-selftest",
  ]);
  goBack();
  if (shot !== 0) throw new Error(`shooting ${baseSha} failed (exit ${shot})`);
  say(`checking ${headSha} (${back}) against it`);
  rmSync(join(work, "diff"), { recursive: true, force: true });
  status = run(join(root, "tests/ui/run.ts"), ["--no-selftest"]);
  say(
    status === null
      ? "interrupted: no verdict"
      : status === 0
        ? `same: every page view at ${headSha} matches ${baseSha} pixel for pixel`
        : `DIFFERENT: ${headSha} moves pixels against ${baseSha} (above; images in ${join(work, "diff")})`,
  );
} catch (e) {
  console.error(`ui-same: ${(e as Error).message}`);
} finally {
  goBack();
  if (status === 0 && !args.includes("--keep"))
    rmSync(shots, { recursive: true, force: true });
  rmSync(harness, { recursive: true, force: true });
}
process.exit(status ?? 1);
