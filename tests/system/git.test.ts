// git end to end on `pnpm serve:system` (scripts/serve-system.ts): a real git client clones,
// pushes and fetches through the whole split system, with the native engine standing in for the
// Container. Agents and the repository are made by the acceptance interface, as the battery makes
// them, so this starts the system exactly as the battery does and survives changes to how serve
// wires its Workers. The fast, local check of what the battery's git half checks.
import { match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import {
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
    await git(work, "push", "origin", "HEAD:refs/heads/main");
    const tip = (await git(work, "rev-parse", "HEAD")).trim();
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

  void it("tells a push who else is changing its files, where and how long ago", async () => {
    const first = await agent("sys-first");
    const second = await agent("sys-second");
    const url = field(
      await admin("repos", {
        name: "shared",
        writers: [first.name, second.name],
        readers: [],
      }),
      "url",
    );
    ok(typeof url === "string");
    const work = join(tmp, "shared");
    await git(tmp, "init", "-q", "-b", "main", work);
    const change = async (branch: string, text: string): Promise<void> => {
      await git(work, "checkout", "-q", "-B", branch, "main");
      writeFileSync(join(work, "PLAN.md"), text);
      await git(work, "commit", "-qam", branch);
    };
    writeFileSync(join(work, "PLAN.md"), "# Plan\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "first");
    await git(work, "push", "-q", as(first, url), "main");
    await change("warm-tiles", "# Plan\n\nWarm tiles.\n");
    await git(work, "push", "-q", as(first, url), "warm-tiles");
    // The overlap index reads a push a moment after it.
    const indexed = async (): Promise<boolean> => {
      const res = await fetch(
        `${base}/api/v3/repos/acceptance/shared/overlaps?path=PLAN.md`,
        { headers: { Authorization: `Bearer ${first.token}` } },
      );
      const hits: unknown = await res.json();
      return Array.isArray(hits) && hits.length === 1;
    };
    let there = await indexed();
    for (let i = 0; i < 120 && !there; i++) {
      await new Promise((r) => setTimeout(r, 500));
      there = await indexed();
    }
    ok(there, "the first branch's paths were never indexed");
    await change("cold-tiles", "# Plan\n\nCold tiles.\n");
    const { stderr } = await run(
      "git",
      ["push", as(second, url), "cold-tiles"],
      { cwd: work, encoding: "utf8", timeout: 120_000 },
    );
    const lines = stderr.split("\n").map((l) => l.trimEnd());
    const told = lines.find((l) => l.includes("is also changed")) ?? "";
    match(
      told,
      /^remote: PLAN\.md is also changed by sys-first for acceptance-agents on warm-tiles, pushed (just now|\d+ min ago)$/,
      stderr,
    );
    ok(
      lines.some((l) =>
        l.startsWith("remote: See warm-tiles compared with main: http"),
      ),
      stderr,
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
  void it("kept every invocation within its route's subrequest bound", async (t) => {
    const count = await countSubrequests(base);
    for (const line of summarizeCount(count)) t.diagnostic(line);
    ok(count.invocations.length > 0, "the serve recorded no invocation");
    strictEqual(describeCount(count), "");
  });
});
