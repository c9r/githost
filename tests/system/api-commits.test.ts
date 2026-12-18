// Commits made without a push, cloned with real git: the contents API's, MCP's commit_files, and a
// push among them. Each is stored as a pack of its own, and a full clone streams the stored packs
// back to back only when no two share an object; content the repository already has (the same bytes
// at another path, a file put back as it was) makes a pack that shares some. git refuses a pack that
// holds an object twice ("appears twice in the pack"), so a wrong count here is a repository nobody
// can clone.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
const REPO = "acceptance/api-commits";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-api-"));
const run = promisify(execFile);
let serve: ChildProcess | undefined;
let base = "";
let token = "";

const field = (v: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>(
    (at, k) =>
      typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined,
    v,
  );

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

async function call(
  method: string,
  path: string,
  bearer: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

/** The contents API's write of one file, over what's there now. */
async function put(path: string, content: string): Promise<void> {
  const at = `/api/v3/repos/${REPO}/contents/${path}`;
  const now = await fetch(base + at, {
    headers: { Authorization: "Bearer " + token },
  });
  const sha = now.ok ? field(await now.json(), "sha") : undefined;
  await call("PUT", at, token, {
    message: "write " + path,
    content: Buffer.from(content).toString("base64"),
    ...(typeof sha === "string" ? { sha } : {}),
  });
}

/** MCP's commit_files, writing one file over the tip. */
async function commitFiles(path: string, content: string): Promise<void> {
  const answer = await call("POST", "/mcp", token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "commit_files",
      arguments: {
        repo: REPO,
        branch: "main",
        message: "mcp: write " + path,
        expect: await tip(),
        edits: [{ path, content }],
      },
    },
  });
  ok(
    field(answer, "result") !== undefined &&
      field(answer, "result", "isError") !== true,
    JSON.stringify(answer),
  );
}

const url = (): string =>
  base.replace("://", `://api-writer:${token}@`) + "/" + REPO;

const tip = async (): Promise<string> =>
  (await git(tmp, "ls-remote", url(), "refs/heads/main")).split("\t")[0] ?? "";

let clones = 0;
/** A fresh clone, whole and shallow, each checked by fsck and at the branch's tip. */
async function clonesWhole(): Promise<string> {
  const at = await tip();
  const whole = join(tmp, "clone-" + String(++clones));
  await git(tmp, "clone", url(), whole);
  await git(whole, "fsck", "--full", "--strict");
  strictEqual((await git(whole, "rev-parse", "HEAD")).trim(), at);
  const shallow = whole + "-shallow";
  await git(tmp, "clone", "--depth", "1", url(), shallow);
  await git(shallow, "fsck", "--full", "--strict");
  strictEqual((await git(shallow, "rev-parse", "HEAD")).trim(), at);
  return whole;
}

void describe("commits without a push, cloned", () => {
  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: TOKEN },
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
        if (process.env.SYSTEM_LOG === "1") console.error(l);
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(ready, "serve exited before ready:\n" + tail);
    token = String(
      field(
        await call("POST", "/acceptance/agents", TOKEN, { name: "api-writer" }),
        "token",
      ),
    );
    await call("POST", "/acceptance/repos", TOKEN, {
      name: "api-commits",
      writers: ["api-writer"],
      readers: [],
    });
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

  void it("clones after the contents API writes content the repository has", async () => {
    await put("a.txt", "the same content\n");
    await put("b.txt", "the same content\n");
    await clonesWhole();
  });

  void it("clones after the contents API puts a file back as it was", async () => {
    await put("a.txt", "changed\n");
    await put("a.txt", "the same content\n");
    await clonesWhole();
  });

  void it("clones after MCP's commit_files writes content the repository has", async () => {
    await commitFiles("notes/one.md", "# one\n");
    await commitFiles("notes/two.md", "# one\n");
    await clonesWhole();
  });

  void it("clones after a push and a commit that puts back what it changed", async () => {
    const work = await clonesWhole();
    writeFileSync(join(work, "a.txt"), "from a push\n");
    await git(work, "commit", "-am", "pushed");
    await git(work, "push", "origin", "HEAD:refs/heads/main");
    await put("a.txt", "the same content\n");
    await clonesWhole();
  });

  void it("counts a pull request's commits, files and lines, when it opens and after a push", async () => {
    const work = await clonesWhole();
    await git(work, "switch", "-c", "topic");
    const change = async (path: string, text: string): Promise<void> => {
      writeFileSync(join(work, path), text);
      await git(work, "add", path);
      await git(work, "commit", "-m", "change " + path);
    };
    await change("one.txt", "1\n2\n");
    await change("two.txt", "1\n");
    await git(work, "push", "origin", "topic");
    const pulls = `/api/v3/repos/${REPO}/pulls`;
    const opened = await call("POST", pulls, token, {
      title: "Two files",
      head: "topic",
      base: "main",
    });
    const at = pulls + "/" + String(field(opened, "number"));
    const sizeOf = (p: unknown): unknown[] =>
      ["commits", "changed_files", "additions", "deletions"].map((k) =>
        field(p, k),
      );
    /** The pull's size once head `sha` is counted; until then every read says null, never 0. */
    const counted = async (sha: string): Promise<unknown[]> => {
      for (let i = 0; i < 120; i++) {
        const p = await call("GET", at, token);
        const size = sizeOf(p);
        if (field(p, "head", "sha") === sha && !size.includes(null))
          return size;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error("the pull request's size was never counted");
    };
    const head = async (): Promise<string> =>
      (await git(work, "rev-parse", "HEAD")).trim();
    deepStrictEqual(await counted(await head()), [2, 2, 3, 0]);
    await change("one.txt", "1\n");
    await git(work, "push", "origin", "topic");
    deepStrictEqual(await counted(await head()), [3, 2, 2, 0]);
  });

  void it("makes a branch over REST, and moves an open pull request onto it", async () => {
    const repo = `/api/v3/repos/${REPO}`;
    await call("POST", repo + "/git/refs", token, {
      ref: "refs/heads/release",
      sha: await tip(),
    });
    const work = await clonesWhole();
    await git(work, "switch", "-c", "late");
    writeFileSync(join(work, "late.txt"), "late\n");
    await git(work, "add", "late.txt");
    await git(work, "commit", "-m", "late");
    await git(work, "push", "origin", "late");
    const opened = await call("POST", repo + "/pulls", token, {
      title: "For the release",
      head: "late",
      base: "main",
    });
    const number = String(field(opened, "number"));
    const at = `${repo}/pulls/${number}`;
    const moved = await call("PATCH", at, token, { base: "release" });
    strictEqual(field(moved, "base", "ref"), "release");
    strictEqual(field(await call("GET", at, token), "base", "ref"), "release");
    const timeline = JSON.stringify(
      await call("GET", `${repo}/issues/${number}/timeline`, token),
    );
    ok(timeline.includes("base_ref_changed"), timeline);
  });
});
