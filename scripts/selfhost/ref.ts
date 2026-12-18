// `pnpm selfhost --ref <branch|sha>` and `--only <Worker>`: an urgent fix deployed from its own branch,
// one Worker at a time, while land.ts takes it to main as usual (2026-12-17: githost.ai's lead was cut
// off for 73 minutes because a one-line fix could only go out with a full deploy of main).
//
// --ref runs the deploy from a worktree of that commit, with the same flags: the commit's own script,
// Workers and resources deploy it, as they would from a checkout of it. Before that, from here:
//   - the commit must contain the rollback floor (config/rollback-floor.ts), by git ancestry;
//   - its own script must take --ref's hand-over (REF_ENV), or it would deploy something else.
// The worktree is kept under .cloudflare/selfhost-ref/<commit>, so running the same command again
// (or --resume) reuses it.
//
// Every deploy, --ref or not, also refuses a commit that lacks a destructive migration some live
// Worker's commit has (liveFloorProblems): the floor that what's live shows by itself.
//
// Git runs here synchronously, in the deploying checkout; nothing in this module calls Cloudflare.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** The child's environment variable naming the ref it was handed: the deploy record says it. */
export const REF_ENV = "GITHOST_SELFHOST_REF";

/** One git command's result. */
export interface GitResult {
  code: number;
  out: string;
  err: string;
}
export type Git = (args: string[]) => GitResult;

/** git in `cwd`. */
export function gitIn(cwd: string): Git {
  return (args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    return {
      code: r.status ?? 1,
      out: r.stdout.trim(),
      err: r.stderr.trim(),
    };
  };
}

/** The full commit `rev` names in this clone, or undefined. */
function commitOf(git: Git, rev: string): string | undefined {
  const r = git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  return r.code === 0 && /^[0-9a-f]{40}$/.test(r.out) ? r.out : undefined;
}

/** A commit's id, short or whole, as opposed to a branch's name. */
const looksLikeSha = (ref: string): boolean => /^[0-9a-f]{7,40}$/.test(ref);

/**
 * The commit `ref` names, and where it was found. A branch is fetched from origin first, so a branch
 * pushed a moment ago deploys as pushed; one origin doesn't have is read from this clone. A commit
 * this clone lacks is looked for once more after fetching origin.
 */
export function resolveRef(
  git: Git,
  ref: string,
): { sha: string; from: string } | { error: string } {
  if (ref === "" || ref.startsWith("-"))
    return { error: "--ref names a branch or a commit" };
  if (looksLikeSha(ref)) {
    const here = commitOf(git, ref);
    if (here !== undefined) return { sha: here, from: "this clone" };
    git(["fetch", "--quiet", "origin"]);
    const fetched = commitOf(git, ref);
    return fetched !== undefined
      ? { sha: fetched, from: "origin" }
      : {
          error: `--ref ${ref}: no such commit here or on origin. Push its branch, or fetch it, and name it again.`,
        };
  }
  const f = git(["fetch", "--quiet", "origin", ref]);
  if (f.code === 0) {
    const sha = commitOf(git, "FETCH_HEAD");
    if (sha !== undefined) return { sha, from: `origin's ${ref}` };
  }
  const local = commitOf(git, ref);
  if (local !== undefined)
    return {
      sha: local,
      from: `this clone's ${ref}${f.code === 0 ? "" : " (origin has no such branch)"}`,
    };
  return {
    error: `--ref ${ref}: neither origin nor this clone has it (${f.err.split("\n").at(-1) ?? "fetch failed"}).`,
  };
}

/** Does `sha` contain `ancestor`? Undefined when this clone can't tell (it lacks one of them). */
export function contains(
  git: Git,
  ancestor: string,
  sha: string,
): boolean | undefined {
  const r = git(["merge-base", "--is-ancestor", ancestor, sha]);
  return r.code === 0 ? true : r.code === 1 ? false : undefined;
}

/** The floor as config/rollback-floor.ts declares it. */
export interface Floor {
  commit: string;
  migrations: readonly string[];
  /** Destructive by the pattern, judged readable by earlier code: the live-floor check passes them. */
  readable: readonly { path: string; why: string }[];
}

/** Why `sha` is below `floor`, or undefined when it holds it. Fetches origin once if the floor is unknown. */
export function floorProblem(
  git: Git,
  sha: string,
  floor: Floor,
): string | undefined {
  if (commitOf(git, floor.commit) === undefined)
    git(["fetch", "--quiet", "origin"]);
  const holds = contains(git, floor.commit, sha);
  if (holds === true) return undefined;
  const short = floor.commit.slice(0, 12);
  if (holds === undefined)
    return `the rollback floor ${short} (config/rollback-floor.ts) isn't in this clone, so it can't tell whether ${sha.slice(0, 12)} holds it: fetch origin and run it again.`;
  return `${sha.slice(0, 12)} is below the rollback floor ${short} (config/rollback-floor.ts): githost.ai has applied ${floor.migrations.join(", ")}, and code without them reads tables they changed. Deploy a commit that contains ${short}: rebase or cherry-pick the fix onto what's live.`;
}

/**
 * A migration that drops or renames a table or column, rebuilds one (a rebuild drops the old), or
 * deletes rows: code from before it may read what's gone. The deploy guide's definition, as a pattern
 * over the SQL, case-insensitive (`git grep -i -E`).
 */
export const DESTRUCTIVE_SQL =
  "drop[[:space:]]+(table|column)|rename[[:space:]]+(to|column)|delete[[:space:]]+from";

/** The Workers' migrations, where the destructive ones are looked for. */
const MIGRATIONS = "apps/*/migrations/*.sql";

/** The destructive migrations in `sha`'s tree, by path. */
export function destructiveMigrations(git: Git, sha: string): string[] {
  const r = git([
    "grep",
    "-l",
    "-i",
    "-E",
    DESTRUCTIVE_SQL,
    sha,
    "--",
    MIGRATIONS,
  ]);
  if (r.code === 1) return [];
  if (r.code !== 0)
    throw new Error(`git grep at ${sha.slice(0, 12)} failed: ${r.err}`);
  return r.out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.slice(l.indexOf(":") + 1))
    .sort();
}

/** Every path in `sha`'s tree under apps/. */
function pathsIn(git: Git, sha: string): Set<string> {
  const r = git(["ls-tree", "-r", "--name-only", sha, "--", "apps"]);
  if (r.code !== 0)
    throw new Error(`git ls-tree at ${sha.slice(0, 12)} failed: ${r.err}`);
  return new Set(r.out.split("\n"));
}

/** A live Worker and the commit its version was uploaded from (its tag), when it has one. */
export interface LiveTag {
  worker: string;
  tag: string | null;
}

/**
 * Why deploying `sha` would go below what's live, one line per reason: a live Worker's commit has a
 * destructive migration `sha` doesn't, and its tables are already changed. A Worker whose commit `sha`
 * contains is fine without looking further. `notes` gets what couldn't be checked: a version with no
 * commit tag (a secret's change, or older than tags), or a commit neither this clone nor origin has.
 */
export function liveFloorProblems(
  git: Git,
  sha: string,
  live: readonly LiveTag[],
  notes: (line: string) => void,
  readable: readonly { path: string; why: string }[] = [],
): string[] {
  const problems: string[] = [];
  const byCommit = new Map<string, string[]>();
  for (const { worker, tag } of live) {
    if (tag === null) {
      notes(`${worker}: its version has no commit tag, so its floor is unread`);
      continue;
    }
    const base = tag.replace(/-dirty$/, "");
    byCommit.set(base, [...(byCommit.get(base) ?? []), worker]);
  }
  let fetched = false;
  for (const [tag, workers] of byCommit) {
    let commit = commitOf(git, tag);
    if (commit === undefined && !fetched) {
      git(["fetch", "--quiet", "origin"]);
      fetched = true;
      commit = commitOf(git, tag);
    }
    // A commit nobody has any more can't be read by anyone: refusing would stop every deploy for good,
    // main's included, so it's said loudly and the declared floor stands alone.
    if (commit === undefined) {
      notes(
        `!! ${workers.join(", ")} ${workers.length === 1 ? "runs" : "run"} ${tag}, which neither this clone nor origin has: what it applied is unchecked (fetch the branch it came from to check it)`,
      );
      continue;
    }
    if (contains(git, commit, sha) === true) continue;
    const have = pathsIn(git, sha);
    const missing = destructiveMigrations(git, commit).filter(
      (p) => !have.has(p) && !readable.some((r) => r.path === p),
    );
    if (missing.length > 0)
      problems.push(
        `${workers.join(", ")} ${workers.length === 1 ? "runs" : "run"} ${tag}, which has applied ${missing.join(", ")}; ${sha.slice(0, 12)} has none of ${missing.length === 1 ? "it" : "them"}, and would read tables ${missing.length === 1 ? "it" : "they"} changed.`,
      );
  }
  return problems;
}

/**
 * `--only`'s Worker: a role (`repo`) or the instance's name for it (`gh-repo`). A string is what's
 * wrong with it.
 */
export function parseOnly<R extends string>(
  value: string,
  prefix: string,
  roles: readonly R[],
): { role: R } | { error: string } {
  const bare = value.startsWith(`${prefix}-`)
    ? value.slice(prefix.length + 1)
    : value;
  const role = roles.find((r) => r === bare);
  return role !== undefined
    ? { role }
    : {
        error: `--only ${value}: one Worker, by its role (${roles.join(", ")}) or its name (${prefix}-${roles[0] ?? "web"}).`,
      };
}

/** The flags that name a path: made absolute, since the worktree's run starts elsewhere. */
const PATH_FLAGS = ["--config", "--secrets-dir", "--backup"];

/**
 * The worktree's arguments: these, without --ref, each path absolute (from `cwd`), and the instance
 * config named, since the default one (githost.config.jsonc) is this checkout's and untracked.
 */
export function childArgs(
  argv: readonly string[],
  cwd: string,
  config: string,
): string[] {
  const out: string[] = [];
  let sawConfig = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [name, inline] =
      a.startsWith("--") && a.includes("=")
        ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
        : [a, undefined];
    if (name === "--ref") {
      if (inline === undefined) i++;
      continue;
    }
    if (PATH_FLAGS.includes(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) {
        out.push(a);
        continue;
      }
      if (name === "--config") sawConfig = true;
      out.push(name, isAbsolute(value) ? value : resolve(cwd, value));
      continue;
    }
    out.push(a);
  }
  if (!sawConfig) out.push("--config", config);
  return out;
}

/**
 * The deploy record's version (`[0-9A-Za-z][0-9A-Za-z._-]*`, at most 64): the commit, and when it's
 * less than every Worker from main, which Worker and which ref, so the record says so.
 */
export function recordVersion(
  commit: string,
  only: string | undefined,
  ref: string | undefined,
): string {
  const parts = [commit];
  if (only !== undefined) parts.push(`only-${only}`);
  if (ref !== undefined && ref !== "")
    parts.push(`ref-${ref.replace(/[^0-9A-Za-z._-]+/g, "-")}`);
  return parts
    .join("_")
    .slice(0, 64)
    .replace(/[._-]+$/, "");
}

/**
 * Does `sha`'s own script take --ref's hand-over (it reads REF_ENV)? An older one would deploy without
 * --only's scoping and say nothing of the ref, so it isn't handed anything.
 */
export function takesHandOver(git: Git, sha: string): boolean {
  return (
    git([
      "grep",
      "-q",
      "-F",
      "process.env[REF_ENV]",
      sha,
      "--",
      "scripts/selfhost-system.ts",
    ]).code === 0
  );
}

/**
 * A worktree of `sha` with its packages installed: kept under `root`/.cloudflare/selfhost-ref, and
 * reused while it's still at `sha`. Answers its folder.
 */
export function refWorktree(
  root: string,
  git: Git,
  sha: string,
  say: (line: string) => void,
): string {
  const dir = join(root, ".cloudflare", "selfhost-ref", sha.slice(0, 12));
  if (existsSync(dir) && gitIn(dir)(["rev-parse", "HEAD"]).out === sha) {
    say(`  ${dir}: the worktree from before, at ${sha.slice(0, 12)}`);
  } else {
    if (existsSync(dir)) {
      git(["worktree", "remove", "--force", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
    git(["worktree", "prune"]);
    const r = git(["worktree", "add", "--detach", dir, sha]);
    if (r.code !== 0)
      throw new Error(`git worktree add ${dir} ${sha} failed: ${r.err}`);
    say(`  ${dir}: a worktree at ${sha.slice(0, 12)}`);
  }
  say("  pnpm install (its lockfile, offline where the store has it)");
  execFileSync(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline", "--reporter=silent"],
    { cwd: dir, stdio: ["ignore", "inherit", "inherit"] },
  );
  return dir;
}

/** The child's environment variable naming the run that handed over: it stops when that run is gone. */
export const PARENT_ENV = "GITHOST_SELFHOST_PARENT";

/** The signals a deployer stops a run with: Ctrl-C, `kill`/`pkill`, a closed terminal. */
const STOPS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Run the handed-over deploy and end as it does. It runs in a process group of its own, which every
 * stopping signal this process gets is passed to, `cf` and its uploads included: stopping either run
 * stops the deploy (2026-12-17 13:45, a `pkill` of this run left the worktree's running on to a live
 * upload). A SIGKILL can't be passed on; the child watches for this run's end itself (watchParent).
 * Answers the exit code: the child's, or 128 + the signal that ended it.
 */
export async function runHandedOver(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const child = spawn(command, args, {
    stdio: "inherit",
    detached: true,
    env: { ...env, [PARENT_ENV]: String(process.pid) },
  });
  const pass = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group has already ended.
    }
  };
  for (const s of STOPS) process.on(s, pass);
  try {
    return await new Promise<number>((done, failed) => {
      child.on("error", failed);
      child.on("exit", (code, signal) =>
        done(code ?? (signal !== null ? 128 + constants.signals[signal] : 1)),
      );
    });
  } finally {
    for (const s of STOPS) process.off(s, pass);
  }
}

/**
 * In a handed-over run: end this run's process group (this run, and `cf` with it) once the run that
 * started it is gone, so a SIGKILL of that one still stops the deploy. It's a timer, so it waits for a
 * blocking step (an image build) to end. Does nothing elsewhere.
 */
export function watchParent(everyMs = 1000): void {
  const parent = Number(process.env[PARENT_ENV] ?? "");
  if (!Number.isSafeInteger(parent) || parent <= 0) return;
  const gone = (): boolean => {
    if (process.ppid !== parent) return true;
    try {
      process.kill(parent, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  setInterval(() => {
    if (!gone()) return;
    process.stderr.write(
      "\n✗ the run that handed this deploy over is gone, so this one stops too\n",
    );
    try {
      process.kill(-process.pid, "SIGTERM");
    } catch {
      process.exit(143);
    }
  }, everyMs).unref();
}
