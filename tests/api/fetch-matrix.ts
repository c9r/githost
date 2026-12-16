#!/usr/bin/env node
// The engine's fetch paths, warm and cold, with unmodified git, against git's own server on the same
// history. For the cold-engine work (program #372 and what follows it): a branch that changes how the
// engine fills, counts, builds or shares a pack runs this before review.
//
// Every case runs in protocol v0 and v2, once on a warm engine and once on a cold one (a new process on
// an empty disk before every githost request: serve-system.ts restarts it on SIGUSR2, as a deploy or a
// sleep does a Container):
// - a whole clone; a clone --depth=1, then fetch --deepen=1; a clone --filter=blob:none;
// - an incremental fetch from a client that has the first push and commits of its own;
// - a fetch by id of a commit no ref is at (what the engine judges readable);
// - a fork's clone of a branch only the fork has (its view borrows its parent's packs);
// - a wave of whole clones at once (what single-flight shares).
// Each ends with the same refs, shallow boundary and objects as git's own upload-pack gives, and says
// which way githost served each upload-pack answer (x-githost-path: stream or engine).
//
//   node tests/api/fetch-matrix.ts --serve [--only <text>] [--warm | --cold] [--wave <n>]
// plat-fetch, 2026-12-16.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type System } from "./system.ts";

const argv = process.argv.slice(2);
if (!argv.includes("--serve")) {
  console.error(
    "usage: [PORT=<port>] node tests/api/fetch-matrix.ts --serve [--only <text>] [--warm | --cold] [--wave <n>]",
  );
  process.exit(2);
}
const after = (flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};
const only = after("--only");
const WAVE = Number(after("--wave") ?? "6");
const temps: readonly ("warm" | "cold")[] = argv.includes("--warm")
  ? ["warm"]
  : argv.includes("--cold")
    ? ["cold"]
    : ["warm", "cold"];
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = await servePort();
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-fetch-matrix-"),
);

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
function sh(
  args: readonly string[],
  cwd: string,
  extra: Record<string, string> = {},
): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: 1 << 26,
        timeout: 600_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
          // One time for every commit, so a client's own commits are the same on both sides.
          GIT_AUTHOR_DATE: "1800000000 +0000",
          GIT_COMMITTER_DATE: "1800000000 +0000",
          ...extra,
        },
      },
      (err, stdout, stderr) => {
        const code =
          err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await sh(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** What a client ends up with: its refs, its shallow boundary and every object it holds. */
async function holds(dir: string): Promise<string> {
  const refs = await git(
    dir,
    "for-each-ref",
    "--format=%(objectname) %(refname)",
  );
  const objects = await git(
    dir,
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname) %(objecttype)",
  );
  let shallow = "";
  for (const at of [join(dir, ".git", "shallow"), join(dir, "shallow")]) {
    try {
      shallow = readFileSync(at, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .sort()
        .join(",");
    } catch {
      // not shallow
    }
  }
  return `refs:\n${refs}\nshallow: ${shallow}\nobjects:\n${objects}`;
}

/** Where two holdings part, briefly. */
/**
 * githost's holdings against git's: the same refs and shallow boundary, and every object git sent. More
 * objects than git sent passes, said in the answer, when each is reachable from a ref of `src` (the
 * stream path sends stored packs whole, so a clone of one branch gets the others' objects too); an
 * object no ref reaches is a failure, since it may be one that was never meant to be read.
 */
async function compare(
  ours: string,
  theirs: string,
  src: string,
): Promise<string> {
  if (ours === theirs) return "";
  const [refsA = "", objA = ""] = ours.split("\nobjects:\n");
  const [refsB = "", objB = ""] = theirs.split("\nobjects:\n");
  if (refsA !== refsB) throw new Error(differ(ours, theirs));
  const a = new Set(objA.split("\n"));
  const b = new Set(objB.split("\n"));
  const missing = [...b].filter((l) => !a.has(l));
  if (missing.length > 0) throw new Error(differ(ours, theirs));
  const extra = [...a]
    .filter((l) => !b.has(l))
    .map((l) => l.split(" ")[0] ?? "");
  const reachable = new Set(
    (await git(src, "rev-list", "--objects", "--all"))
      .split("\n")
      .map((l) => l.split(" ")[0] ?? ""),
  );
  const stray = extra.filter((o) => !reachable.has(o));
  if (stray.length > 0)
    throw new Error(
      `sent ${String(stray.length)} objects no ref reaches: ${stray.slice(0, 8).join(" ")}`,
    );
  return `sent ${String(extra.length)} objects more than git's own server, all reachable from the repository's refs`;
}

function differ(ours: string, theirs: string): string {
  const a = new Set(ours.split("\n"));
  const b = new Set(theirs.split("\n"));
  const onlyOurs = [...a].filter((l) => !b.has(l));
  const onlyTheirs = [...b].filter((l) => !a.has(l));
  return `only githost (${String(onlyOurs.length)}): ${onlyOurs.slice(0, 8).join(" | ")}\nonly git (${String(onlyTheirs.length)}): ${onlyTheirs.slice(0, 8).join(" | ")}`;
}

/** Each upload-pack answer's x-githost-path, from GIT_TRACE_CURL. */
const TRACE = { GIT_TRACE_CURL: "1", GIT_TRACE_CURL_NO_DATA: "1" };
const servedBy = (stderr: string): string[] =>
  [...stderr.matchAll(/x-githost-path: (\w[\w-]*)/gi)].map((m) => m[1] ?? "?");

const put = (dir: string, p: string, s: string): void => {
  mkdirSync(dirname(join(dir, p)), { recursive: true });
  writeFileSync(join(dir, p), s);
};

/**
 * One side of a case: githost's or git's own server. `run` is git against that side's URL; githost's
 * makes the engine cold first when the case is cold, and keeps which way each answer was served.
 */
interface Side {
  readonly url: string;
  readonly name: "githost" | "git";
  readonly run: (cwd: string, ...args: string[]) => Promise<void>;
}

let failures = 0;
const results: string[] = [];

async function main(): Promise<void> {
  const system: System = await startSystem({ tmp, port: PORT, token: TOKEN });
  const R = `m${Date.now().toString(36)}`;
  try {
    const alice = await system.person(`alice-${R}`);
    const bob = await system.person(`bob-${R}`);
    const name = await system.repo(alice, `matrix-${R}`);
    const url = system.remote(name, alice);

    // ---- the history, pushed in three pushes so there are several stored packs ----
    const src = join(tmp, "src");
    await git(tmp, "init", "-q", "-b", "main", src);
    const early = join(tmp, "early.git");
    let n = 0;
    const commit = async (files: number): Promise<void> => {
      for (let f = 0; f < files; f++) {
        n++;
        put(src, `top-${String(n % 5)}.txt`, `top ${String(n)}\n`);
        put(
          src,
          `a/b/c/z-${String(n % 3)}.txt`,
          `line ${String(n)}\n`.repeat(20 + n),
        );
        put(src, `d/big.txt`, `${"x".repeat(4000)} ${String(n)}\n`.repeat(4));
        await git(src, "add", "-A");
        await git(src, "commit", "-qm", `c${String(n)}`);
      }
    };
    await commit(4);
    await git(src, "tag", "-a", "v1", "-m", "v1");
    await git(src, "push", "-q", url, "main", "v1");
    await git(tmp, "clone", "-q", "--bare", src, early);
    await commit(3);
    await git(src, "checkout", "-qb", "side", "HEAD~2");
    put(src, "side.txt", "side\n");
    await git(src, "add", "-A");
    await git(src, "commit", "-qm", "side");
    await git(src, "checkout", "-q", "main");
    await git(src, "tag", "light");
    await git(src, "push", "-q", url, "main", "side", "light");
    await commit(3);
    await git(src, "tag", "-a", "v2", "-m", "v2");
    await git(src, "push", "-q", url, "main", "v2");
    // git's own upload-pack over file://: filters, and any id, allowed.
    await git(src, "config", "uploadpack.allowFilter", "true");
    await git(src, "config", "uploadpack.allowAnySHA1InWant", "true");
    const notTip = await git(src, "rev-parse", "main~1");

    // ---- the fork: bob's, with a branch of its own ----
    await system.grant(name, alice, bob.login, "pull");
    const forked = await fetch(`${system.base}/api/v3/repos/${name}/forks`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bob.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: `fork-${R}` }),
    });
    const forkText = await forked.text();
    if (forked.status !== 202)
      throw new Error(`fork: ${String(forked.status)} ${forkText}`);
    const forkName = `${bob.login}/fork-${R}`;
    const forkUrl = system.remote(forkName, bob);
    const forkSrc = join(tmp, "fork-src");
    await git(tmp, "clone", "-q", src, forkSrc);
    put(forkSrc, "fork.txt", "only the fork\n");
    await git(forkSrc, "add", "-A");
    await git(forkSrc, "commit", "-qm", "fork");
    await git(forkSrc, "checkout", "-qb", "fork-only");
    await git(forkSrc, "push", "-q", forkUrl, "fork-only");
    await git(forkSrc, "checkout", "-q", "main");
    await git(forkSrc, "config", "uploadpack.allowFilter", "true");

    // ---- a repository whose main was force-pushed back: its stored packs hold a commit nothing
    // reaches, so a clone can't be the packs as they are, and the engine builds it ----
    // Each wave gets a fresh one, so no cover is stored yet and every clone in it reaches the engine
    // at once (what single-flight shares).
    let rewrites = 0;
    const rewritten = async (): Promise<string> => {
      const n = String(rewrites++);
      const made = await system.repo(alice, `rewritten-${n}-${R}`);
      const at = system.remote(made, alice);
      const work = join(tmp, `rewrite-${n}`);
      await git(tmp, "clone", "-q", src, work);
      await git(work, "push", "-q", at, "main");
      put(work, "dropped.txt", "a commit force-pushed away\n");
      await git(work, "add", "-A");
      await git(work, "commit", "-qm", "dropped");
      await git(work, "push", "-q", at, "main");
      await git(work, "reset", "-q", "--hard", "HEAD~1");
      await git(work, "push", "-q", "--force", at, "main");
      return at;
    };
    const rwUrl = await rewritten();
    // git's own side: main alone, as the rewritten repository has it.
    const rwSrc = join(tmp, "rewritten-src");
    await git(tmp, "clone", "-q", src, rwSrc);
    await git(rwSrc, "remote", "remove", "origin");
    await git(rwSrc, "tag", "-d", "v1", "v2", "light");
    await git(rwSrc, "reflog", "expire", "--expire=now", "--all");
    await git(rwSrc, "gc", "-q", "--prune=now");
    await git(rwSrc, "config", "uploadpack.allowFilter", "true");

    type Which = "repo" | "fork" | "rewritten";
    const where: Record<Which, { url: string; src: string }> = {
      repo: { url, src },
      fork: { url: forkUrl, src: forkSrc },
      rewritten: { url: rwUrl, src: rwSrc },
    };
    type Case = (s: Side, dir: string, v: string) => Promise<void>;
    const cases: [string, Case, Which][] = [
      [
        "clone --single-branch of main, no tags",
        async (s, d) =>
          s.run(
            tmp,
            "clone",
            "-q",
            "--no-checkout",
            "--no-tags",
            "--single-branch",
            "-b",
            "main",
            s.url,
            d,
          ),
        "repo",
      ],
      [
        "clone after a force-push left a commit nothing reaches",
        async (s, d) => s.run(tmp, "clone", "-q", "--no-checkout", s.url, d),
        "rewritten",
      ],
      [
        "clone",
        async (s, d) => s.run(tmp, "clone", "-q", "--no-checkout", s.url, d),
        "repo",
      ],
      [
        "clone --depth=1, then fetch --deepen=1",
        async (s, d) => {
          await s.run(
            tmp,
            "clone",
            "-q",
            "--no-checkout",
            "--depth=1",
            s.url,
            d,
          );
          await s.run(d, "fetch", "-q", "--deepen=1", "origin");
        },
        "repo",
      ],
      [
        "clone --filter=blob:none",
        async (s, d) =>
          s.run(
            tmp,
            "clone",
            "-q",
            "--no-checkout",
            "--filter=blob:none",
            s.url,
            d,
          ),
        "repo",
      ],
      [
        "fetch with haves and local commits",
        async (s, d) => {
          await git(tmp, "clone", "-q", "--no-checkout", early, d);
          await git(d, "commit", "-q", "--allow-empty", "-m", "a local commit");
          await git(d, "commit", "-q", "--allow-empty", "-m", "another");
          await s.run(
            d,
            "fetch",
            "-q",
            "--tags",
            s.url,
            "+refs/heads/*:refs/remotes/them/*",
          );
        },
        "repo",
      ],
      [
        "fetch by id of a commit no ref is at",
        async (s, d) => {
          await git(tmp, "init", "-q", d);
          await s.run(d, "fetch", "-q", "--no-tags", s.url, notTip);
        },
        "repo",
      ],
      [
        "a fork's clone of a branch only the fork has",
        async (s, d) =>
          s.run(
            tmp,
            "clone",
            "-q",
            "--no-checkout",
            "--no-tags",
            "--single-branch",
            "-b",
            "fork-only",
            s.url,
            d,
          ),
        "fork",
      ],
    ];

    for (const temp of temps)
      for (const v of ["0", "2"]) {
        const sides = (which: Which, served: string[]): [Side, Side] => {
          const ours: Side = {
            url: where[which].url,
            name: "githost",
            run: async (cwd, ...args) => {
              if (temp === "cold") await system.coldEngine();
              const r = await sh(
                ["-c", `protocol.version=${v}`, ...args],
                cwd,
                TRACE,
              );
              served.push(...servedBy(r.stderr));
              if (r.code !== 0)
                throw new Error(
                  `githost: git ${args.join(" ")}: ${r.stderr
                    .split("\n")
                    .filter(
                      (l) => !l.includes("== Info") && !/^\d\d:\d\d/.test(l),
                    )
                    .slice(-6)
                    .join("\n")}`,
                );
            },
          };
          const theirs: Side = {
            url: `file://${where[which].src}`,
            name: "git",
            run: async (cwd, ...args) => {
              await git(cwd, "-c", `protocol.version=${v}`, ...args);
            },
          };
          return [ours, theirs];
        };
        for (const [what, run, which] of cases) {
          const label = `${temp} v${v} ${what}`;
          if (only !== undefined && !label.includes(only)) continue;
          await check(label, async (served) => {
            const [ours, theirs] = sides(which, served);
            const slug = label.replace(/[^a-z0-9]+/gi, "-");
            const a = join(tmp, `ours-${slug}`);
            const b = join(tmp, `git-${slug}`);
            await run(theirs, b, v);
            await run(ours, a, v);
            const [ha, hb] = [await holds(a), await holds(b)];
            const note = await compare(ha, hb, where[which].src);
            await git(a, "fsck", "--connectivity-only", "--no-dangling");
            return note;
          });
        }
        for (const which of ["repo", "rewritten"] as const) {
          const wave = `${temp} v${v} a wave of ${String(WAVE)} whole clones at once${which === "rewritten" ? ", of a repository just force-pushed (no cover yet)" : ""}`;
          if (only === undefined || wave.includes(only))
            await check(wave, async (served) => {
              const slug = wave.replace(/[^a-z0-9]+/gi, "-");
              const b = join(tmp, `git-${slug}`);
              await git(
                tmp,
                "-c",
                `protocol.version=${v}`,
                "clone",
                "-q",
                "--no-checkout",
                `file://${where[which].src}`,
                b,
              );
              const want = await holds(b);
              const at =
                which === "rewritten" ? await rewritten() : where[which].url;
              if (temp === "cold") await system.coldEngine();
              const dirs = Array.from({ length: WAVE }, (_, i) =>
                join(tmp, `ours-${slug}-${String(i)}`),
              );
              const ran = await Promise.all(
                dirs.map((d) =>
                  sh(
                    [
                      "-c",
                      `protocol.version=${v}`,
                      "clone",
                      "-q",
                      "--no-checkout",
                      at,
                      d,
                    ],
                    tmp,
                    TRACE,
                  ),
                ),
              );
              for (const [i, r] of ran.entries()) {
                served.push(...servedBy(r.stderr));
                if (r.code !== 0)
                  throw new Error(
                    `clone ${String(i)}: ${r.stderr.slice(-600)}`,
                  );
                const got = await holds(dirs[i] ?? "");
                if (got !== want)
                  throw new Error(`clone ${String(i)}: ${differ(got, want)}`);
              }
            });
        }
      }
  } finally {
    await system.stop();
  }
}

async function check(
  name: string,
  fn: (served: string[]) => Promise<string | void>,
): Promise<void> {
  const t = Date.now();
  const served: string[] = [];
  try {
    const note = await fn(served);
    const said = note === undefined || note === "" ? "" : `; ${note}`;
    const line = `PASS ${name} (${String(Date.now() - t)} ms; served by ${served.length > 0 ? served.join(", ") : "nothing"}${said})`;
    results.push(line);
    console.log(line);
  } catch (e) {
    failures++;
    const line = `FAIL ${name} (served by ${served.length > 0 ? served.join(", ") : "nothing"}): ${e instanceof Error ? e.message : String(e)}`;
    results.push(line);
    console.log(line);
  }
}

await main();
console.log(
  `\n${String(results.length - failures)} passed, ${String(failures)} failed (logs in ${tmp})`,
);
process.exit(failures === 0 ? 0 : 1);
