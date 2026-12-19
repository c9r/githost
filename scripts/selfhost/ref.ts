// `pnpm selfhost --ref <branch|sha>` and `--only <Worker>`: an urgent fix deployed from its own branch,
// one Worker at a time, while land.ts takes it to main as usual (2026-12-17: githost.ai's lead was cut
// off for 73 minutes because a one-line fix could only go out with a full deploy of main).
//
// --ref runs the deploy from a worktree of that commit, with the same flags: the commit's own script,
// Workers and resources deploy it, as they would from a checkout of it. Before that, from here,
// the commit must contain the rollback floor (config/rollback-floor.ts), by git ancestry. The floor has
// --ref itself, so the commit's own script takes the hand-over (REF_ENV).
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

/**
 * Why `sha` can't be deployed off origin's `branch`, or undefined when it can. A fix may go out from its
 * own branch (--ref) while it lands, but not with a migration the branch doesn't have as it is: every
 * object that runs one keeps it, under a number the branch may later give other SQL, and nothing brings
 * it back. So a commit on the branch passes, and one off it passes only if each of its migration files is
 * on the branch byte for byte, and each code migration (codeMigrationsIn) is there by file, number and
 * name. A code migration's body isn't compared. Fetches the branch first, so a commit that landed since the clone counts.
 */
export function branchProblem(
  git: Git,
  sha: string,
  branch: string,
): string | undefined {
  const f = git(["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
  if (f.code !== 0)
    return `can't tell whether ${sha.slice(0, 12)} is on origin's ${branch}: fetching it failed (${f.err.split("\n").at(-1) ?? "no answer"}).`;
  const tip = git(["rev-parse", "FETCH_HEAD"]).out;
  if (contains(git, sha, tip) === true) return undefined;
  const off = git([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    tip,
    sha,
    "--",
    ":(glob)**/migrations/**",
  ]);
  if (off.code !== 0)
    return `can't tell which of ${sha.slice(0, 12)}'s migrations origin's ${branch} has (${off.err.split("\n").at(-1) ?? "git diff failed"}).`;
  const onTip = new Set(codeMigrationsIn(git, tip));
  const paths = [
    ...off.out.split("\n").filter((p) => p !== ""),
    ...codeMigrationsIn(git, sha).filter((m) => !onTip.has(m)),
  ];
  if (paths.length === 0) return undefined;
  return `${sha.slice(0, 12)} isn't on origin's ${branch}, and carries migrations ${branch} doesn't have as they are: ${paths.join(", ")}. Every object that runs one keeps it, so it goes out only from ${branch}: land it there and deploy that. (--branch names another branch, for an instance that runs one.)`;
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
 * Whether a migration only adds: new tables, views, indexes and columns, rows for a table it makes itself,
 * and triggers that refuse nothing. Code from before it runs on as it did. Anything else (a drop, a rename, a
 * rewritten or deleted row, a row in a table that was there) may leave that code reading what it
 * doesn't expect, and counts as one it can't go back past until someone has judged it
 * (config/rollback-floor.ts, `readable`): a guess that's wrong this way stops a rollback, and never
 * allows one that does harm. A statement this doesn't know counts too.
 */
export function onlyAdds(sql: string): boolean {
  // Comments and strings in one pass, in order: an apostrophe in a comment opens no string, and two
  // dashes in a string no comment.
  const bare = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (t) =>
    t.startsWith("'") ? "''" : " ",
  );
  const triggers =
    /\bCREATE\s+TRIGGER\b[\s\S]*?\bBEGIN\b[\s\S]*?;\s*END\s*(?:;|$)/gi;
  if ((bare.match(triggers) ?? []).some((t) => /\bRAISE\s*\(/i.test(t)))
    return false;
  const statements = bare
    .replace(triggers, "")
    .split(";")
    .map((t) => t.trim())
    .filter((t) => t !== "");
  const made = new Set(
    statements.flatMap((t) => {
      const m =
        /^CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)/i.exec(
          t,
        );
      return m?.[1] === undefined ? [] : [m[1].toLowerCase()];
    }),
  );
  // Columns this migration adds, by table: filling one changes nothing earlier code reads.
  const added = new Set(
    statements.flatMap((t) => {
      const m =
        /^ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+(?:COLUMN\s+)?"?(\w+)/i.exec(t);
      return m?.[1] === undefined || m[2] === undefined
        ? []
        : [`${m[1].toLowerCase()}.${m[2].toLowerCase()}`];
    }),
  );
  // Of those, the ones earlier code leaves NULL: no DEFAULT, so its rows never collide in a unique key.
  const leftNull = new Set(
    statements.flatMap((t) => {
      const m =
        /^ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+(?:COLUMN\s+)?"?(\w+)"?([\s\S]*)$/i.exec(
          t,
        );
      return m?.[1] === undefined ||
        m[2] === undefined ||
        /\bDEFAULT\b/i.test(m[3] ?? "")
        ? []
        : [`${m[1].toLowerCase()}.${m[2].toLowerCase()}`];
    }),
  );
  return statements.every((t) => {
    if (
      /^CREATE\s+(?:(?:VIRTUAL\s+)?TABLE|VIEW|INDEX)\b/i.test(t) ||
      /^DROP\s+INDEX\b/i.test(t) ||
      /^ALTER\s+TABLE\s+\S+\s+ADD\b/i.test(t)
    )
      return true;
    // A unique index refuses earlier code's writes, unless its table is new or every column it keys is
    // one this migration adds without a default, which earlier code leaves NULL, and NULLs never collide.
    const unique =
      /^CREATE\s+UNIQUE\s+INDEX\b[\s\S]*?\bON\s+"?(\w+)"?\s*\(([^()]*)\)\s*$/i.exec(
        t,
      ) ?? /^CREATE\s+UNIQUE\s+INDEX\b[\s\S]*?\bON\s+"?(\w+)/i.exec(t);
    if (unique?.[1] !== undefined) {
      const table = unique[1].toLowerCase();
      if (made.has(table)) return true;
      const keys = unique[2]
        ?.split(",")
        .map((k) => /^\s*"?(\w+)"?/.exec(k)?.[1]);
      return (
        keys !== undefined &&
        keys.every(
          (k) => k !== undefined && leftNull.has(`${table}.${k.toLowerCase()}`),
        )
      );
    }
    const filled = filledColumns(t);
    if (filled !== undefined)
      return filled.columns.every((c) => added.has(`${filled.table}.${c}`));
    // A SELECT changes nothing (forks/5 is `SELECT 1;`, a number kept for nothing).
    if (/^SELECT\b/i.test(t)) return true;
    // An FTS5 table's option, set through the hidden column named after the table: `INSERT INTO
    // t(t, rank) VALUES ('pgsz', 64000)`. Earlier code reads the index as before. Only the `rank` form:
    // a command such as 'delete-all' goes through `t(t)` alone, and its value isn't seen here.
    if (/^INSERT\s+INTO\s+"?(\w+)"?\s*\(\s*"?\1"?\s*,\s*"?rank"?\s*\)/i.test(t))
      return true;
    const into = /^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+"?(\w+)/i.exec(t)?.[1];
    return into !== undefined && made.has(into.toLowerCase());
  });
}

/**
 * The table an UPDATE writes and the columns it sets, lowercased, or undefined for any other statement.
 * Strings are already blanked; an assignment's value may hold commas inside parentheses.
 */
function filledColumns(
  t: string,
): { table: string; columns: string[] } | undefined {
  const m = /^UPDATE\s+(?:OR\s+\w+\s+)?"?(\w+)"?\s+SET\s+([\s\S]*)$/i.exec(t);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  const columns: string[] = [];
  let depth = 0;
  let start = 0;
  const body = m[2];
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    const rest = body.slice(i);
    const ends =
      i === body.length ||
      (depth === 0 &&
        (ch === "," || /^\s(?:WHERE|FROM|RETURNING)\b/i.test(rest)));
    if (!ends) continue;
    const column = /^\s*"?(\w+)"?\s*=/.exec(body.slice(start, i))?.[1];
    if (column === undefined)
      return { table: m[1].toLowerCase(), columns: [""] };
    columns.push(column.toLowerCase());
    if (ch !== ",") break;
    start = i + 1;
  }
  return { table: m[1].toLowerCase(), columns };
}

/** The migrations in `sha`'s tree, by path: the Workers' own, and those of the packages they share. */
function migrationsIn(git: Git, sha: string): string[] {
  return [...pathsIn(git, sha)].filter((p) =>
    /^(?:apps|packages)\/[^/]+\/migrations\/.+\.sql$/.test(p),
  );
}

/**
 * The migrations `sha` has, `without` doesn't, and code without them can't be trusted to run after:
 * each that does more than add and isn't in `readable`. By path, since a fix cherry-picked onto what's
 * live carries its migration under the same one.
 */
export function oneWayMigrations(
  git: Git,
  sha: string,
  without: string,
  readable: readonly { path: string; why: string }[] = [],
): string[] {
  const have = pathsIn(git, without);
  const judged = (p: string) => readable.some((r) => r.path === p);
  const had = new Set(codeMigrationsIn(git, without));
  return [
    ...migrationsIn(git, sha)
      .filter((p) => !have.has(p) && !judged(p))
      .filter((p) => {
        const r = git(["show", `${sha}:${p}`]);
        if (r.code !== 0)
          throw new Error(`git show ${sha.slice(0, 12)}:${p} failed: ${r.err}`);
        return !onlyAdds(r.out);
      }),
    // A code migration's run can do anything, and nothing reads it here: one-way until someone has judged it.
    ...codeMigrationsIn(git, sha).filter((p) => !had.has(p) && !judged(p)),
  ].sort();
}

/**
 * The code migrations in `sha`'s tree: the entries of an aspect's list (`*-sql.ts`) with a `run` in place of
 * `sql` (packages/lib/src/migrate.ts), each as `<file>#<aspect>/<version>-<name>`, or `<file>#<the line>` when
 * the entry isn't on one line. `baseline(...)` entries are left out: each is an aspect's frozen version 1, from
 * before versions began, so none is ever new.
 */
export function codeMigrationsIn(git: Git, sha: string): string[] {
  const r = git([
    "grep",
    "-n",
    "-A6",
    "-E",
    "aspect:",
    sha,
    "--",
    "apps/*-sql.ts",
    "packages/*-sql.ts",
  ]);
  // 1: nothing matched.
  if (r.code === 1) return [];
  if (r.code !== 0)
    throw new Error(`git grep at ${sha.slice(0, 12)} failed: ${r.err}`);
  // Each line as `<sha>:<file>:<n>:<text>` (a match) or `<sha>:<file>-<n>-<text>` (its context).
  const lines = new Map<string, Map<number, string>>();
  const starts: { file: string; n: number }[] = [];
  for (const l of r.out.split("\n")) {
    const m = /^[^:]+:(.+?)([:-])(\d+)\2(.*)$/.exec(l);
    if (m === null) continue;
    const [, file = "", sep, n, text = ""] = m;
    const at = Number(n);
    let f = lines.get(file);
    if (f === undefined) lines.set(file, (f = new Map<number, string>()));
    f.set(at, text);
    if (sep === ":") starts.push({ file, n: at });
  }
  const found = new Set<string>();
  for (const { file, n } of starts) {
    const f = lines.get(file)!;
    let entry = "";
    for (let i = n; f.has(i); i++) {
      entry += ` ${f.get(i)!}`;
      if (entry.includes("}")) break;
    }
    entry = entry.slice(
      0,
      entry.indexOf("}") < 0 ? undefined : entry.indexOf("}"),
    );
    if (!/\brun\s*:/.test(entry) || /\bsql\s*:/.test(entry)) continue;
    const m =
      /aspect:\s*"([^"]+)"[\s\S]*?version:\s*(\d+)[\s\S]*?name:\s*"([^"]+)"/.exec(
        entry,
      );
    found.add(
      `${file}#${m === null ? entry.trim() : `${m[1]}/${m[2]}-${m[3]}`}`,
    );
  }
  return [...found].sort();
}

/** Every path in `sha`'s tree under apps/. */
function pathsIn(git: Git, sha: string): Set<string> {
  const r = git([
    "ls-tree",
    "-r",
    "--name-only",
    sha,
    "--",
    "apps",
    "packages",
  ]);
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
    const missing = oneWayMigrations(git, commit, sha, readable);
    if (missing.length > 0)
      problems.push(
        `${workers.join(", ")} ${workers.length === 1 ? "runs" : "run"} ${tag}, which has applied ${missing.join(", ")}; ${sha.slice(0, 12)} has none of ${missing.length === 1 ? "it" : "them"}, and would read tables ${missing.length === 1 ? "it" : "they"} changed.`,
      );
  }
  return problems;
}

/**
 * The Workers a rollback has to leave on `sha`, each with the migrations that keep it there
 * (oneWayMigrations): its objects run them as they wake, nothing undoes one, and the code it served before
 * would run on what they changed. `folders` are the Workers' own (`apps/repo`). A package's migration keeps
 * every Worker: they share the directory's database, and any may hold the tables a package makes. `unknown` are Workers whose live
 * commit can't be read: what going back would meet isn't known, so they stay too.
 */
export function cantGoBack(
  git: Git,
  sha: string,
  live: readonly LiveTag[],
  folders: ReadonlyMap<string, string>,
  readable: readonly { path: string; why: string }[] = [],
): Map<string, readonly string[]> {
  const stays = new Map<string, readonly string[]>();
  const since = new Map<string, readonly string[]>();
  for (const { worker, tag } of live) {
    const folder = folders.get(worker);
    if (folder === undefined) continue;
    const commit =
      tag === null ? undefined : commitOf(git, tag.replace(/-dirty$/, ""));
    if (commit === undefined) {
      stays.set(worker, []);
      continue;
    }
    const all =
      since.get(commit) ?? oneWayMigrations(git, sha, commit, readable);
    since.set(commit, all);
    const own = all.filter(
      (p) => p.startsWith(`${folder}/`) || p.startsWith("packages/"),
    );
    if (own.length > 0)
      stays.set(worker, [...new Set([...(stays.get(worker) ?? []), ...own])]);
  }
  return stays;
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
