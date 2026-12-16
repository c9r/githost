// A full clone the stored packs can't stream, on the whole system with the real engine (program
// notebooks/design/clone-cover.md §6). A history of many pushes, rewritten by a force push, with a
// pack holding duplicates and a pack a refused ref left stray: no clone of it streams from the
// stored packs as they are. So the engine builds one cover pack of what the refs reach, once, and
// every clone streams it, waiting with progress while it's built; the engine's live upload-pack is
// never asked. A fast-forward after it is served as the cover and the pack since; a branch forced
// away drops the cover, and the next clone has nothing of what it held.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { countSubrequests } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const REPO = OWNER + "/big";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-cover-"));
const run = promisify(execFile);
/** Pushes that each list a pack of their own: more than a clone streams (MAX_STREAM_PACKS, 8). */
const PUSHES = 12;
/** Commits in each push, each changing a file of random bytes, so the build takes a while. */
const COMMITS = 20;
const FILE_BYTES = 48 * 1024;

void describe("a full clone the stored packs don't cover", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let work = "";
  let ready = 0;
  /** Every line the serve printed, engine and Workers alike. */
  const log: string[] = [];

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: tmp,
    GIT_AUTHOR_NAME: "system",
    GIT_AUTHOR_EMAIL: "system@example.invalid",
    GIT_COMMITTER_NAME: "system",
    GIT_COMMITTER_EMAIL: "system@example.invalid",
  };

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env,
      timeout: 600_000,
      maxBuffer: 64 << 20,
    });
    return stdout.trim();
  }

  const gitUrl = (): string =>
    base.replace("://", `://x:${ada}@`) + `/${REPO}.git`;

  /** What one `git clone` did: its exit, every answer's x-githost-path, and git's stderr. */
  interface Cloned {
    readonly dir: string;
    readonly code: number;
    readonly paths: readonly string[];
    readonly stderr: string;
  }

  /** A full clone with --progress (what a person sees) and GIT_TRACE_CURL (which way it was served). */
  function clone(): Promise<Cloned> {
    const dir = mkdtempSync(join(tmp, "clone-"));
    return new Promise((resolve) => {
      const child = spawn(
        "git",
        ["clone", "--progress", "--no-checkout", gitUrl(), dir],
        {
          env: { ...env, GIT_TRACE_CURL: "1" },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        stderr += d;
      });
      child.on("exit", (code) => {
        resolve({
          dir,
          code: code ?? -1,
          paths: [...stderr.matchAll(/x-githost-path: (\w[\w-]*)/gi)].map(
            (m) => m[1] ?? "",
          ),
          stderr,
        });
      });
    });
  }

  /** git's own checks of a clone: every object connected and every pack sound. */
  async function sound(c: Cloned): Promise<void> {
    strictEqual(c.code, 0, "clone:\n" + c.stderr.slice(-3000));
    await git(c.dir, "fsck", "--full", "--strict");
    const packs = join(c.dir, ".git", "objects", "pack");
    const idx = readdirSync(packs).filter((f) => f.endsWith(".idx"));
    ok(idx.length > 0, "a pack");
    for (const f of idx) await git(c.dir, "verify-pack", join(packs, f));
  }

  /** The serve's lines about covers, for a failure's message. */
  const coverLines = (): string =>
    log
      .filter((l) => /cover|packs|repack|rewrite|reclaim|job/.test(l))
      .slice(-60)
      .join("\n");
  const covers = (): number =>
    log.filter((l) => /packs: r\d+ cover ready/.test(l)).length;
  const livePacks = (): number =>
    log.filter((l) => /upload-pack r\d+/.test(l)).length;
  const has = async (dir: string, sha: string): Promise<boolean> =>
    git(dir, "cat-file", "-e", sha).then(
      () => true,
      () => false,
    );

  let gone = "";
  let tip = "";

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    createInterface({ input: child.stderr }).on("line", (l) => log.push(l));
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        log.push(l);
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + log.slice(-40).join("\n"));
    ada = (await claimFirstAdminSession(base, CODE, OWNER)).token;
    const made = await fetch(base + "/api/v3/user/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + ada,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "big", private: false }),
    });
    ok(made.ok, `create: ${String(made.status)} ${await made.text()}`);

    work = mkdtempSync(join(tmp, "work-"));
    await git(work, "init", "-q", "-b", "main");
    await git(work, "remote", "add", "origin", gitUrl());
    const commit = async (file: string, bytes: number): Promise<string> => {
      writeFileSync(join(work, file), randomBytes(bytes));
      await git(work, "add", file);
      await git(work, "commit", "-q", "-m", "Change " + file);
      return git(work, "rev-parse", "HEAD");
    };
    // Many pushes, a pack each.
    for (let p = 0; p < PUSHES; p++) {
      for (let c = 0; c < COMMITS; c++)
        await commit(`f${String(c % 7)}.bin`, FILE_BYTES);
      await git(work, "push", "-q", "origin", "main");
    }
    // A branch, deleted and pushed again: its objects are sent twice, so a pack holds duplicates.
    await git(work, "checkout", "-q", "-b", "topic");
    await commit("topic.bin", FILE_BYTES);
    await git(work, "push", "-q", "origin", "topic");
    await git(work, "push", "-q", "origin", ":refs/heads/topic");
    await git(work, "push", "-q", "origin", "topic");
    // History rewritten: the last half of main made again with other messages, forced over it.
    await git(work, "checkout", "-q", "main");
    const half = await git(
      work,
      "rev-parse",
      `HEAD~${String((PUSHES * COMMITS) / 2)}`,
    );
    const replay = (
      await git(work, "rev-list", "--reverse", `${half}..HEAD`)
    ).split("\n");
    let parent = half;
    for (const c of replay) {
      const tree = await git(work, "rev-parse", c + "^{tree}");
      parent = await git(
        work,
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        "Rewritten " + c,
      );
    }
    await git(work, "reset", "-q", "--hard", parent);
    await git(work, "push", "-q", "-f", "origin", "main");
    // A push with one ref refused: its pack is stray until a scan, and isn't streamed.
    await git(work, "checkout", "-q", "-b", "beside");
    gone = await commit("beside.bin", FILE_BYTES);
    await git(
      work,
      "push",
      "-q",
      "--no-atomic",
      "origin",
      "beside",
      "beside:refs/archive/away",
    ).catch(() => undefined);
    await git(work, "checkout", "-q", "main");
    tip = parent;
    ready = Date.now();
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("builds one cover that three clones at once stream whole, with progress", async () => {
    const before = livePacks();
    const clones = await Promise.all([clone(), clone(), clone()]);
    for (const c of clones) {
      await sound(c);
      ok(!c.paths.includes("engine"), "streamed: " + c.paths.join(","));
      ok(
        /remote: githost: /.test(c.stderr),
        "progress while it waited:\n" + c.stderr.slice(-2000),
      );
      ok(await has(c.dir, tip), "main's tip");
      ok(await has(c.dir, gone), "the branch a refused ref came beside");
    }
    strictEqual(covers(), 1, "one cover for every clone:\n" + coverLines());
    strictEqual(
      livePacks(),
      before,
      "the engine's live upload-pack never asked",
    );
  });

  void it("serves a fast-forward after it as the cover and the pack since", async () => {
    writeFileSync(join(work, "next.bin"), randomBytes(FILE_BYTES));
    await git(work, "add", "next.bin");
    await git(work, "commit", "-q", "-m", "Next");
    const next = await git(work, "rev-parse", "HEAD");
    await git(work, "push", "-q", "origin", "main");
    const c = await clone();
    await sound(c);
    ok(await has(c.dir, next));
    deepStrictEqual(
      c.paths.filter((p) => p === "engine"),
      [],
    );
    strictEqual(covers(), 1, "no new cover:\n" + coverLines());
  });

  void it("drops the cover when a branch is forced away, and the next clone has none of it", async () => {
    await git(work, "push", "-q", "-f", "origin", "main:refs/heads/beside");
    const c = await clone();
    await sound(c);
    ok(!c.paths.includes("engine"), "streamed: " + c.paths.join(","));
    ok(!(await has(c.dir, gone)), "the commit forced away");
    strictEqual(covers(), 2, "a cover built again:\n" + coverLines());
  });

  void it("keeps every request within its route's subrequests", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
