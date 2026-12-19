// Overlaps (docs/api/overlaps.md), used whole on a counting serve (`pnpm serve:system`): two agents'
// pull requests changing one file name each other in their `overlaps` checks; the second push's
// `remote:` lines and commit_files name the first; the tool answers by path; after one merges, the
// other's check stops naming it. Then, with OPEN branches open, the rows each read and write costs:
// a page of the most recent branches, whatever the number open (tests/system/rows.ts).
import { equal, match, ok } from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { type Use, readRows, summarize, table, traceNow } from "./rows.ts";
import { alarmsQuiet } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "overlaps-test";
/** Branches open while the rows are measured. */
const OPEN = 500;
/** Branches one push makes: under the 21 whose paths the engine reads in one push. */
const PER_PUSH = 20;
/** Rows a read of the branches' rows may read: the page of 100, one more to know of older ones, its own. */
const PAGE_ROWS = 103;
/** Rows one step of a check or a sweep may read on average, its queue message's own included. */
const STEP_ROWS = 160;

const tmp = mkdtempSync(join(tmpdir(), "overlaps-"));
const work = join(tmp, "work");
const run = promisify(execFile);
let base = "";
let serve: ChildProcess | undefined;
let repo = "";
let url = "";

interface Agent {
  readonly name: string;
  readonly token: string;
}
let ana: Agent = { name: "", token: "" };
let bo: Agent = { name: "", token: "" };

function field(v: unknown, ...keys: readonly (string | number)[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

async function post(
  path: string,
  token: string,
  body: unknown,
  method = "POST",
): Promise<unknown> {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

async function get(path: string, who: Agent): Promise<unknown> {
  const res = await fetch(base + path, {
    headers: { Authorization: `Bearer ${who.token}` },
  });
  const text = await res.text();
  ok(res.ok, `GET ${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

/** One MCP tool call's whole result; a refusal fails the test. */
async function tool(who: Agent, name: string, args: unknown): Promise<unknown> {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + who.token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer: unknown = await res.json();
  ok(
    field(answer, "result", "isError") !== true &&
      field(answer, "result") !== undefined,
    `${name}: ${JSON.stringify(answer)}`,
  );
  return field(answer, "result");
}

/** git's two outputs together: a push's `remote:` lines are on stderr. */
async function git(...args: string[]): Promise<string> {
  const { stdout, stderr } = await run("git", args, {
    cwd: work,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "overlaps",
      GIT_AUTHOR_EMAIL: "overlaps@example.invalid",
      GIT_COMMITTER_NAME: "overlaps",
      GIT_COMMITTER_EMAIL: "overlaps@example.invalid",
    },
  });
  return stdout + stderr;
}

const remote = (who: Agent): string =>
  url.replace("://", `://${who.name}:${who.token}@`);

/** Commit `file` on `branch` (from `from` when given) and push it as `who`: what git printed. */
async function change(
  who: Agent,
  branch: string,
  file: string,
  from?: string,
): Promise<string> {
  await git(
    "checkout",
    "-q",
    ...(from === undefined ? [branch] : ["-B", branch, from]),
  );
  writeFileSync(join(work, file), `${branch} ${String(Math.random())}\n`);
  await git("add", ".");
  await git("commit", "-q", "-m", `${branch}: ${file}`);
  return git("push", remote(who), `HEAD:refs/heads/${branch}`);
}

/** `head`'s `overlaps` check run, once its title satisfies `want`. */
async function checkOf(
  head: string,
  want: (title: string) => boolean,
): Promise<{ title: string; conclusion: unknown }> {
  const end = Date.now() + 60_000;
  let last = "";
  while (Date.now() < end) {
    const got = await get(
      `/api/v3/repos/${repo}/commits/${head}/check-runs?check_name=overlaps`,
      ana,
    );
    const title = field(got, "check_runs", 0, "output", "title");
    last = JSON.stringify(got);
    if (typeof title === "string" && want(title))
      return { title, conclusion: field(got, "check_runs", 0, "conclusion") };
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the overlaps check at ${head} in 60 s: ${last}`);
}

/** The queue's work done: alarmsQuiet gives up after 10 s, so again until it found quiet. */
async function settled(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const at = Date.now();
    await alarmsQuiet(base);
    if (Date.now() - at < 9_000) return;
  }
  throw new Error("alarms still running after 300 s");
}

/** The uses of `act`, its queued work included. */
async function rowsOf(act: () => Promise<unknown>): Promise<Use[]> {
  await settled();
  const since = await traceNow(base);
  await act();
  await settled();
  return readRows(base, since);
}

/** Whether a statement, as the meter cuts its text, is on the branches' rows: a read names their columns first. */
const onBranches = (sql: string): boolean =>
  sql.includes("overlap_branches") ||
  sql.includes("head_oid AS headOid, paths, wide");

/** A use's rows in the branches' rows alone, from its costliest statements. */
function inBranches(uses: readonly Use[]): { read: number; written: number } {
  let read = 0;
  let written = 0;
  for (const u of uses)
    for (const s of u.top)
      if (onBranches(s.sql)) {
        read += s.read;
        written += s.written;
      }
  return { read, written };
}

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

  const agent = async (name: string): Promise<Agent> => ({
    name,
    token: String(
      field(await post("/acceptance/agents", TOKEN, { name }), "token"),
    ),
  });
  ana = await agent("overlaps-ana");
  bo = await agent("overlaps-bo");
  url = String(
    field(
      await post("/acceptance/repos", TOKEN, {
        name: "overlaps",
        writers: [ana.name, bo.name],
      }),
      "url",
    ),
  );
  repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
  await run("git", ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "geo.ts"), "export const geo = 1;\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "first");
  await git("push", "-q", remote(ana), "main");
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

void describe("overlaps, used", () => {
  const open = async (who: Agent, head: string): Promise<number> =>
    Number(
      field(
        await post(`/api/v3/repos/${repo}/pulls`, who.token, {
          title: `Work on ${head}`,
          head,
          base: "main",
        }),
        "number",
      ),
    );

  void it("two pull requests on one file name each other, at push, in the tool and in their checks, until one merges", async () => {
    const quiet = await change(ana, "ana/geo", "geo.ts", "main");
    ok(!quiet.includes("also changing"), `the first push: ${quiet}`);
    const anaHead = (await git("rev-parse", "HEAD")).trim();
    const one = await open(ana, "ana/geo");
    await checkOf(anaHead, (t) => t.startsWith("No other"));

    const told = await change(bo, "bo/geo", "geo.ts", "main");
    console.log(`bo's push:\n${told}`);
    match(
      told,
      new RegExp(
        `remote: also changing these files: ana/geo \\(#${String(one)}\\), by \\S+, pushed [^:]+: geo\\.ts`,
      ),
    );
    const boHead = (await git("rev-parse", "HEAD")).trim();
    const two = await open(bo, "bo/geo");
    const names = (n: number) => (t: string) => t.includes(`#${String(n)} `);
    const first = await checkOf(anaHead, names(two));
    const second = await checkOf(boHead, names(one));
    console.log(
      `#${String(one)}: ${first.title}\n#${String(two)}: ${second.title}`,
    );
    equal(first.conclusion, "neutral");
    equal(second.conclusion, "neutral");

    const asked = await tool(bo, "overlaps", { repo, path: "geo.ts" });
    const rows = field(asked, "structuredContent", "overlaps");
    ok(Array.isArray(rows));
    equal(
      rows
        // An acceptance agent's login names its owner: acceptance-agents/<name>.
        .map(
          (r) =>
            `${String(field(r, "pull"))} ${String(field(r, "agent")).replace(/^.*\//, "")}`,
        )
        .sort((a, b) => a.localeCompare(b))
        .join(", "),
      `${String(one)} ${ana.name}, ${String(two)} ${bo.name}`,
    );

    const committed = await tool(bo, "commit_files", {
      repo,
      branch: "bo/by-tool",
      from: "main",
      message: "By the tool",
      edits: [
        {
          path: "geo.ts",
          content: "by the tool\n",
          base: (await git("rev-parse", "main:geo.ts")).trim(),
        },
      ],
    });
    const said = String(field(committed, "content", 0, "text"));
    console.log(`commit_files: ${said}`);
    match(said, /also changing these files: ana\/geo/);

    await post(
      `/api/v3/repos/${repo}/pulls/${String(one)}/merge`,
      ana.token,
      { merge_method: "merge" },
      "PUT",
    );
    const alone = await checkOf(boHead, (t) => !names(one)(t));
    console.log(`#${String(two)} after #${String(one)} merged: ${alone.title}`);
    equal(alone.conclusion, "neutral");
  });

  void it(`with ${String(OPEN)} branches open, each read is one page of their rows and a push writes its own`, async () => {
    await git("fetch", "-q", remote(ana), "main");
    const tip = (await git("rev-parse", "FETCH_HEAD")).trim();
    const name = (i: number): string => `fill/${String(i).padStart(4, "0")}`;
    const tree = (await git("rev-parse", `${tip}^{tree}`)).trim();
    const blob = (await git("rev-parse", `${tip}:geo.ts`)).trim();
    for (let i = 0; i < OPEN; i += PER_PUSH) {
      const refs: string[] = [];
      for (let k = i; k < Math.min(OPEN, i + PER_PUSH); k++) {
        // Each branch adds one file of its own; every tenth changes one that they share.
        const file = k % 10 === 0 ? "hot.ts" : `f${String(k)}.ts`;
        await git("read-tree", tree);
        await git(
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${blob},${file}`,
        );
        const made = (await git("write-tree")).trim();
        const commit = (
          await git("commit-tree", made, "-p", tip, "-m", `fill ${String(k)}`)
        ).trim();
        refs.push(`${commit}:refs/heads/${name(k)}`);
      }
      await git("push", "-q", remote(ana), ...refs);
    }
    await git("reset", "-q", "--hard", tip);

    const uses: [string, Use[]][] = [];
    const take = async (what: string, act: () => Promise<unknown>) => {
      const got = await rowsOf(act);
      uses.push([what, got]);
      return got;
    };
    const made = await take("a new branch pushed", () =>
      change(bo, "bo/hot", "hot.ts", tip),
    );
    const pushed = await take("a push to it", () =>
      change(bo, "bo/hot", "hot.ts"),
    );
    const byPath = await take("the tool, by path", () =>
      tool(bo, "overlaps", { repo, path: "hot.ts" }),
    );
    const byRef = await take("the tool, by ref", () =>
      tool(bo, "overlaps", { repo, ref: "bo/hot" }),
    );
    const opened = await take("a pull request opened, and its check", () =>
      open(bo, "bo/hot"),
    );
    // main takes in what the last branch changes, as a squash would: the sweep gets to it last, and
    // then nothing is left of it to overlap.
    const last = OPEN - 1;
    const lastFile = `f${String(last)}.ts`;
    const naming = async (): Promise<number> => {
      const got = await tool(bo, "overlaps", { repo, path: lastFile });
      const rows = field(got, "structuredContent", "overlaps");
      return Array.isArray(rows) ? rows.length : -1;
    };
    equal(await naming(), 1);
    const swept = await take("a push to main, and the sweep", async () => {
      await git("read-tree", tree);
      await git(
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},${lastFile}`,
      );
      const made = (await git("write-tree")).trim();
      const landed = (
        await git("commit-tree", made, "-p", tip, "-m", "landed")
      ).trim();
      await git("push", "-q", remote(ana), `${landed}:refs/heads/main`);
      const end = Date.now() + 120_000;
      while ((await naming()) !== 0) {
        ok(Date.now() < end, "the sweep reached the last branch in 120 s");
        await new Promise((r) => setTimeout(r, 1_000));
      }
    });
    for (const [what, got] of uses) {
      const b = inBranches(got);
      console.log(
        `\n== ${what}: overlap_branches statements among the costliest read ${String(b.read)}, wrote ${String(b.written)}\n${table(summarize(got))}`,
      );
      for (const u of got)
        for (const s of u.top)
          if (onBranches(s.sql))
            console.log(
              `   ${u.kind} ${u.path ?? ""}: ${String(s.read)} R ${String(s.written)} W  ${s.sql}`,
            );
    }
    for (const got of [byPath, byRef]) {
      const reads = got.filter((u) => u.path?.startsWith("/overlaps") === true);
      equal(reads.length, 1);
      const b = inBranches(reads);
      ok(b.read > 0 && b.read <= PAGE_ROWS, `read ${String(b.read)}`);
      equal(b.written, 0);
    }
    for (const got of [made, pushed]) {
      const commits = got.filter((u) => u.kind === "fetch");
      const b = inBranches(commits);
      ok(b.read <= 2 * PAGE_ROWS, `a push read ${String(b.read)}`);
    }
    const part = (got: readonly Use[], type: string) =>
      got.flatMap((u) => u.parts[`message ${type}`] ?? []);
    // One check in pages of 100, one sweep in pages of 25: no step reads more with more open.
    const checks = part(opened, "overlaps/check");
    const sweeps = part(swept, "overlaps/sweep");
    console.log(
      `check steps ${JSON.stringify(checks)}\nsweep steps ${JSON.stringify(sweeps)}`,
    );
    ok(checks.length > 0 && sweeps.length > 0);
    // An alarm that ran several steps reports them together, so each is held to its steps' mean.
    for (const p of [...checks, ...sweeps])
      ok(
        p.runs > 0 && p.read <= p.runs * STEP_ROWS,
        `${String(p.runs)} steps read ${String(p.read)}`,
      );
  });
});
