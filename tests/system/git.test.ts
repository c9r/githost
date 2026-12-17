// git end to end on `pnpm serve:system` (scripts/serve-system.ts): a real git client clones,
// pushes and fetches through the whole split system, with the native engine standing in for the
// Container. Agents and the repository are made by the acceptance interface, as the battery makes
// them, so this starts the system exactly as the battery does and survives changes to how serve
// wires its Workers. The fast, local check of what the battery's git half checks.
import { ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import {
  alarmsQuiet,
  countSubrequests,
  describeCount,
  summarizeCount,
} from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-git-"));
let serve: ChildProcess | undefined;
let base = "";

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

/** An administrator's POST to the acceptance interface, answering 201 with JSON. */
async function admin(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}/acceptance/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  strictEqual(res.status, 201, text);
  return JSON.parse(text);
}

async function agent(name: string): Promise<{ name: string; token: string }> {
  const token = field(await admin("agents", { name }), "token");
  ok(typeof token === "string");
  return { name, token };
}

const run = promisify(execFile);

/**
 * git, asynchronously: a git that blocked the event loop would keep this process from reading
 * serve's output.
 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "system",
      GIT_AUTHOR_EMAIL: "system@example.invalid",
      GIT_COMMITTER_NAME: "system",
      GIT_COMMITTER_EMAIL: "system@example.invalid",
    },
    timeout: 120_000,
  });
  return stdout;
}

/** What git says when it fails, or "" when it doesn't. */
/** git's stderr, where its progress and "remote:" lines go. */
async function gitStderr(cwd: string, ...args: string[]): Promise<string> {
  const { stderr } = await run("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
    },
    timeout: 120_000,
  });
  return stderr;
}

async function gitFails(cwd: string, ...args: string[]): Promise<string> {
  try {
    await git(cwd, ...args);
    return "";
  } catch (e) {
    const stderr: unknown = field(e, "stderr");
    return typeof stderr === "string" && stderr !== "" ? stderr : String(e);
  }
}

/** The repository's URL with `who`'s Basic credentials in it. */
const as = (who: { name: string; token: string }, repoUrl: string): string =>
  repoUrl.replace("://", `://${who.name}:${who.token}@`);

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_COUNT_SUBREQUESTS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
    if (process.env.SYSTEM_LOG === "1") console.error(l);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(ready, `serve exited before ready:\n${tail}`);
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
});

void describe("git on serve:system", () => {
  let writer = { name: "", token: "" };
  let reader = { name: "", token: "" };
  let outsider = { name: "", token: "" };
  let repo = "";

  void it("clones an empty repository, pushes to it, and clones what it pushed", async () => {
    writer = await agent("sys-writer");
    reader = await agent("sys-reader");
    outsider = await agent("sys-outsider");
    const made = field(
      await admin("repos", {
        name: "tools",
        writers: [writer.name],
        readers: [reader.name],
      }),
      "url",
    );
    ok(typeof made === "string");
    repo = made;

    const work = join(tmp, "work");
    await git(tmp, "clone", as(writer, repo), work);
    writeFileSync(join(work, "README.md"), "# tools\n");
    await git(work, "add", "README.md");
    await git(work, "commit", "-m", "first");
    await git(work, "push", "origin", "HEAD:refs/heads/main");
    const pushed = (await git(work, "rev-parse", "HEAD")).trim();

    const copy = join(tmp, "copy");
    await alarmsQuiet(base);
    await git(tmp, "clone", as(reader, repo), copy);
    strictEqual((await git(copy, "rev-parse", "HEAD")).trim(), pushed);
    await git(copy, "fsck", "--strict");
  });

  void it("fetches a second push incrementally", async () => {
    const work = join(tmp, "work");
    for (const n of [1, 2]) {
      mkdirSync(join(work, "src"), { recursive: true });
      writeFileSync(join(work, "src", `f${String(n)}.txt`), `${String(n)}\n`);
      await git(work, "add", ".");
      await git(work, "commit", "-m", `change ${String(n)}`);
    }
    await alarmsQuiet(base);
    await git(work, "push", "origin", "HEAD:refs/heads/main");
    const tip = (await git(work, "rev-parse", "HEAD")).trim();
    await alarmsQuiet(base);
    const copy = join(tmp, "copy");
    await git(copy, "fetch", "origin");
    strictEqual((await git(copy, "rev-parse", "origin/main")).trim(), tip);
  });

  void it("logs each update with the agent that made it", async () => {
    const res = await fetch(`${base}/acceptance/repos/tools/log`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const text = await res.text();
    strictEqual(res.status, 200, text);
    const log: unknown = JSON.parse(text);
    ok(Array.isArray(log));
    strictEqual(log.length, 2, text);
    for (const u of log) {
      strictEqual(field(u, "agent"), writer.name, text);
      strictEqual(field(u, "ref"), "refs/heads/main", text);
    }
  });

  void it("takes pushes from shallow clones, whose history it has", async () => {
    const url = as(writer, repo);
    const shallow = join(tmp, "shallow");
    await git(tmp, "clone", "--depth", "1", url, shallow);
    const below = (await git(shallow, "rev-parse", "HEAD")).trim();
    strictEqual(
      (await git(shallow, "rev-list", "--count", "HEAD")).trim(),
      "1",
    );
    writeFileSync(join(shallow, "src", "f1.txt"), "from a shallow clone\n");
    await git(shallow, "commit", "-am", "shallow change");
    await git(shallow, "push", "origin", "HEAD:refs/heads/shallow-1");
    // The branch it was cloned at is gone from the list, so git sends the boundary commit too.
    const stale = join(tmp, "stale");
    await git(tmp, "clone", "--depth", "1", "-b", "shallow-1", url, stale);
    await git(shallow, "commit", "--allow-empty", "-m", "another");
    await git(shallow, "push", "origin", "HEAD:refs/heads/shallow-1");
    writeFileSync(join(stale, "stale.txt"), "behind\n");
    await git(stale, "add", ".");
    await git(stale, "commit", "-m", "from behind");
    await git(stale, "push", "origin", "HEAD:refs/heads/shallow-2");
    // Both are whole here, down to the first commit.
    const full = join(tmp, "full");
    await git(tmp, "clone", url, full);
    await git(full, "fsck", "--strict", "--connectivity-only");
    for (const branch of ["shallow-1", "shallow-2"])
      await git(full, "merge-base", "--is-ancestor", below, `origin/${branch}`);
    // A repository without the history below refuses, and says what to do.
    const empty = field(
      await admin("repos", { name: "hollow", writers: [writer.name] }),
      "url",
    );
    ok(typeof empty === "string");
    const refused = await gitFails(
      shallow,
      "push",
      as(writer, empty),
      "HEAD:refs/heads/main",
    );
    ok(refused.includes("git fetch --unshallow"), refused);
  });

  void it("tells a side-band client where an engine-built pack's time went, in v2 and v0", async () => {
    // A shallow clone is the engine's to build (planClone streams only whole ones).
    for (const version of ["2", "0"]) {
      const dir = join(tmp, `told-v${version}`);
      const stderr = await gitStderr(
        tmp,
        "-c",
        `protocol.version=${version}`,
        "clone",
        "--progress",
        "--depth",
        "1",
        as(reader, repo),
        dir,
      );
      ok(stderr.includes("remote: githost engine "), stderr);
      ok(stderr.includes("first pack byte"), stderr);
      await git(dir, "fsck", "--strict", "--connectivity-only");
    }
  });

  void it("refuses a reader's push and a wrong token", async () => {
    const copy = join(tmp, "copy");
    writeFileSync(join(copy, "x.txt"), "x\n");
    await git(copy, "add", "x.txt");
    await git(copy, "commit", "-m", "not allowed");
    ok((await gitFails(copy, "push", "origin", "HEAD:refs/heads/main")) !== "");
    ok(
      (await gitFails(
        tmp,
        "clone",
        as({ name: writer.name, token: "wrong" }, repo),
        join(tmp, "nope"),
      )) !== "",
    );
  });

  void it("refuses an outsider's clone", async () => {
    ok(
      (await gitFails(
        tmp,
        "clone",
        as(outsider, repo),
        join(tmp, "outsider"),
      )) !== "",
    );
  });
  void it("streams a clone that waited for its cover, told it waits, in v2 and v0", async () => {
    // A clone waits only for a rest beside a base (git-fetch.ts): the first full clone asks for the
    // base, and once it's built, each push moves the refs past it, so the next clone waits for the
    // rest, hears it waits on band 2, then streams the cover (git-routes.ts waitLines). The base is
    // built in the background, so the clone is tried after a push until one waits.
    const work = join(tmp, "work");
    const url = as(reader, repo);
    for (const version of ["2", "0"]) {
      let waited = "";
      for (let n = 0; n < 30 && waited === ""; n++) {
        writeFileSync(
          join(work, `wait-${version}-${String(n)}.txt`),
          `${String(n)}\n`,
        );
        await git(work, "add", ".");
        await git(work, "commit", "-m", `wait ${version} ${String(n)}`);
        await git(work, "push", "origin", "HEAD:refs/heads/main");
        // Two clones at once, one quiet: the one with --progress says whether they waited (on the
        // same cover job), and the quiet one waited on keepalives alone (git-sideband.test.ts).
        const dir = join(tmp, `waited-v${version}-${String(n)}`);
        const quiet = join(tmp, `waited-q-v${version}-${String(n)}`);
        const [stderr] = await Promise.all([
          gitStderr(
            tmp,
            "-c",
            `protocol.version=${version}`,
            "clone",
            "--progress",
            url,
            dir,
          ),
          git(
            tmp,
            "-c",
            `protocol.version=${version}`,
            "clone",
            "-q",
            url,
            quiet,
          ),
        ]);
        const tip = (await git(work, "rev-parse", "HEAD")).trim();
        for (const d of [dir, quiet]) {
          await git(d, "fsck", "--strict");
          strictEqual((await git(d, "rev-parse", "HEAD")).trim(), tip);
        }
        if (stderr.includes("building one pack for this repository's clones"))
          waited = dir;
        else await new Promise((r) => setTimeout(r, 1_000));
      }
      ok(waited !== "", `no clone waited for its cover in v${version}`);
    }
  });

  void it("streams the cover just built beside a branch pushed since from an older main, strict", async () => {
    // The last clone waited for a rest. A branch cut from main two pushes back, pushed since, bottoms
    // on a tip main has moved past: the cover holds it (the ref log proves main was there), so the
    // next clone streams the cover and the branch's pack, waiting for no new one, and git takes
    // the whole as strictly as any pack (cover-ops.ts streamSince).
    const work = join(tmp, "work");
    await git(work, "checkout", "-q", "-b", "from-older", "HEAD~2");
    writeFileSync(join(work, "from-older.txt"), "older\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "from an older main");
    await git(work, "push", "origin", "HEAD:refs/heads/from-older");
    const tip = (await git(work, "rev-parse", "HEAD")).trim();
    await git(work, "checkout", "-q", "-");
    const dir = join(tmp, "from-older");
    const stderr = await gitStderr(
      tmp,
      "clone",
      "--progress",
      as(reader, repo),
      dir,
    );
    ok(
      !stderr.includes("building one pack for this repository's clones"),
      `the clone waited for a new cover:\n${stderr}`,
    );
    await git(dir, "fsck", "--strict");
    strictEqual((await git(dir, "rev-parse", "origin/from-older")).trim(), tip);
  });

  void it("kept every invocation within its route's subrequest bound", async (t) => {
    const count = await countSubrequests(base);
    for (const line of summarizeCount(count)) t.diagnostic(line);
    ok(count.invocations.length > 0, "the serve recorded no invocation");
    strictEqual(describeCount(count), "");
  });
});
