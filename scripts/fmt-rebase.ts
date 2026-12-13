// Rebase the current branch over the reformat (the oxfmt commit named in .git-blame-ignore-revs),
// by reformatting its commits rather than merging them by hand. In the branch's checkout, with a
// clean working tree, one command (the branch may predate this file, so it's taken from main):
//
//   git fetch && git show origin/main:scripts/fmt-rebase.ts > "${TMPDIR:-/tmp}/fmt-rebase.ts" && node "${TMPDIR:-/tmp}/fmt-rebase.ts"
//
// 1. A plain rebase onto the reformat's parent: conflicts there are real ones, with no formatting
//    in them. If it stops, resolve, `git rebase --continue`, and run the command again.
// 2. Each of the branch's commits is replayed onto the reformat: the files it changes are taken as
//    it left them, formatted with the repository's oxfmt and settings (`pnpm fmt`'s files), and
//    committed with its message and author. The reformat is the same formatting of the same
//    parent, so this replay can't conflict. (Merge commits are dropped: rebase without them.)
// 3. Then `git rebase origin/main`, for whatever main has gained since, is an ordinary rebase.
//
// A branch that already contains the reformat has nothing to do here.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

// The checkout it's run in, not this file's: it may run from a copy outside the checkout.
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const ok = (...args: string[]): boolean => {
  try {
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** What `pnpm fmt` formats: TypeScript (the .mjs only until the last of it is converted). */
const FORMATTED = /\.(?:ts|tsx|mjs)$/;

/** The reformat: the commit .git-blame-ignore-revs names with the oxfmt reason, on origin/main. */
function reformat(): string {
  const text = git("show", "origin/main:.git-blame-ignore-revs");
  const sha = /^# oxfmt[^\n]*\n([0-9a-f]{40})$/m.exec(text)?.[1];
  if (sha === undefined)
    throw new Error(
      "no oxfmt commit in origin/main's .git-blame-ignore-revs: run git fetch",
    );
  return sha;
}

function main(): void {
  if (git("status", "--porcelain") !== "")
    throw new Error("the working tree isn't clean: commit or stash first");
  const branch = git("symbolic-ref", "--short", "HEAD");
  const fmt = reformat();
  if (ok("merge-base", "--is-ancestor", fmt, "HEAD")) {
    console.log(
      `${branch} already contains the reformat ${fmt.slice(0, 8)}: rebase it as usual.`,
    );
    return;
  }
  const before = `${fmt}^`;
  // 1. Onto the reformat's parent. A stop here is a real conflict.
  if (!ok("merge-base", "--is-ancestor", before, "HEAD")) {
    console.log(
      `rebasing ${branch} onto the reformat's parent ${git("rev-parse", "--short", before)}`,
    );
    try {
      execFileSync("git", ["rebase", before], { cwd: root, stdio: "inherit" });
    } catch {
      console.error(
        "\nthe rebase stopped on a real conflict: resolve it, `git rebase --continue`, then run this again",
      );
      process.exit(1);
    }
  }
  // 2. Replay each commit onto the reformat, formatted.
  const commits = git("rev-list", "--reverse", "--no-merges", `${before}..HEAD`)
    .split("\n")
    .filter(Boolean);
  const oxfmt = join(root, "node_modules/.bin/oxfmt");
  // A branch from before oxfmt was added has none installed: install the reformat's dependencies
  // (scripts skipped: nothing needs building to format).
  if (!existsSync(oxfmt))
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: root,
      stdio: "inherit",
    });
  execFileSync("git", ["checkout", "-q", "--detach", fmt], {
    cwd: root,
    stdio: "inherit",
  });
  for (const c of commits) {
    const changed = git(
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      "--no-renames",
      `${c}^`,
      c,
    )
      .split("\n")
      .filter(Boolean);
    const format: string[] = [];
    const kept: string[] = [];
    for (const line of changed) {
      const [status, path] = line.split("\t") as [string, string];
      if (status === "D") {
        rmSync(join(root, path), { force: true });
        git("rm", "-q", "--cached", "--ignore-unmatch", "--", path);
        continue;
      }
      git("checkout", c, "--", path);
      kept.push(path);
      if (FORMATTED.test(path)) format.push(path);
    }
    // Twice: oxfmt 0.82 settles some long signatures only on its second pass (the reformat had
    // two passes too), and a commit must come out as `pnpm fmt:check` wants it.
    for (let pass = 0; pass < 2 && format.length > 0; pass++)
      execFileSync(oxfmt, format, { cwd: root, stdio: "inherit" });
    if (kept.length > 0) git("add", "--", ...kept);
    // -C keeps the message, author and date; --allow-empty: a commit that only reformatted.
    execFileSync(
      "git",
      ["commit", "-q", "--allow-empty", "--no-verify", "-C", c],
      { cwd: root, stdio: "inherit" },
    );
  }
  git("checkout", "-q", "-B", branch);
  console.log(
    `${branch}: ${commits.length} commit(s) replayed onto the reformat ${fmt.slice(0, 8)}.`,
  );
  console.log(
    "Next: git rebase origin/main (an ordinary rebase), and push under a new branch name.",
  );
}

main();
