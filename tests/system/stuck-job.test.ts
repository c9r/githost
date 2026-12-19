// A CI job whose runner gets stuck, on `pnpm serve:system`, as the person whose job it is meets it:
// the real runner, behind a proxy that stops its checkout's pack mid-stream (a network that goes
// quiet), so the runner's own work makes no progress while the job still looks alive. The job ends
// failed, its step with it, with cause `machine-stuck` and its words on the check run and the job's
// page, well inside the job's own 6 hours (MECHANISMS.md §7, audit #35). Also measured: the rows a
// running job's reports cost while they change nothing (said again every 30 s): none but, at most once in
// 5 minutes, that it was heard from (§7).
//
// STUCK_SECS (default 20) is the runner's GITHOST_RUNNER_STUCK_SECS here; production's is 20 minutes.
import { match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { readRows, traceNow } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const STUCK_SECS = Number(process.env.STUCK_SECS ?? "20");
const SECRET = randomBytes(32).toString("hex");
const WORKFLOW = `name: CI
on: push
jobs:
  plain:
    runs-on: ubuntu-latest
    steps:
      - name: Add it up
        run: echo "the sum is $((40 + 2))"
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Say hello
        run: echo hello
      - uses: actions/checkout@v4
      - name: Never reached
        run: echo never
`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-stuck-"));
const run = promisify(execFile);
const children: ChildProcess[] = [];
let proxy: Server | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
let ada = { token: "", session: "" };
/** When the proxy first held a pack back. */
let stalledAt = 0;

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
const list = (v: unknown, k: string): readonly unknown[] => {
  const l = field(v, k);
  return Array.isArray(l) ? l : [];
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "ada",
      GIT_AUTHOR_EMAIL: "ada@example.invalid",
      GIT_COMMITTER_NAME: "ada",
      GIT_COMMITTER_EMAIL: "ada@example.invalid",
    },
    timeout: 120_000,
  });
}

async function api(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${base}/api/v3${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${ada.token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

async function until<T>(
  what: string,
  seconds: number,
  read: () => Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    ok(Date.now() < end, `no ${what} in ${String(seconds)} s`);
    await sleep(500);
  }
}

/** Lines of a child's output, with a promise for the first that matches. */
function lines(
  child: ChildProcess,
  tag: string,
): (re: RegExp) => Promise<string> {
  const waiting: Array<[RegExp, (l: string) => void]> = [];
  const seen = (l: string) => {
    if (process.env.SYSTEM_LOG === "1" || l.startsWith("runner:"))
      console.error(`[${tag}] ${l}`);
    for (const w of waiting.splice(0)) {
      if (w[0].test(l)) w[1](l);
      else waiting.push(w);
    }
  };
  if (child.stdout !== null)
    createInterface({ input: child.stdout }).on("line", seen);
  if (child.stderr !== null)
    createInterface({ input: child.stderr }).on("line", seen);
  return (re) => new Promise((resolve) => waiting.push([re, resolve]));
}

/** githost's origin for the runner, through which every upload-pack answer stops after its first bytes. */
function stallingProxy(target: number): Promise<number> {
  const server = createServer((req, res) => {
    const up = request(
      {
        host: "127.0.0.1",
        port: target,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (u) => {
        res.writeHead(u.statusCode ?? 502, u.headers);
        if (!(req.url ?? "").endsWith("/git-upload-pack"))
          return void u.pipe(res);
        let first = true;
        u.on("data", (d: Buffer) => {
          if (!first) return;
          first = false;
          stalledAt ||= Date.now();
          res.write(d.subarray(0, Math.min(d.length, 12)));
        });
      },
    );
    up.on("error", (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    req.pipe(up);
  });
  proxy = server;
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      resolve(typeof a === "object" && a !== null ? a.port : 0);
    }),
  );
}

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  await run("cargo", ["build", "-q", "-p", "githost-job-runner"], {
    cwd: ROOT,
    timeout: 900_000,
  });
  const target = process.env.CARGO_TARGET_DIR ?? join(ROOT, "target");
  const runnerPort = await servePort("");
  const proxyPort = await stallingProxy(port);
  const runner = spawn(
    join(target, "debug/githost-job-runner"),
    [
      "--listen",
      `127.0.0.1:${String(runnerPort)}`,
      "--data",
      join(tmp, "runner"),
      "--gateway",
      `http://127.0.0.1:${String(proxyPort)}`,
    ],
    {
      env: {
        ...process.env,
        GITHOST_RUNNER_SECRET: SECRET,
        GITHOST_RUNNER_STUCK_SECS: String(STUCK_SECS),
        // Its sandbox where the machine has one (bubblewrap on Linux); a Mac's refuses a nested one.
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(runner);
  const runnerSays = lines(runner, "runner");
  await runnerSays(/runner listening on/);

  const idp = await claimIdp(base, ["ada"]);
  closeIdp = idp.close;
  const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_CLAIM: CODE,
      RUNNER_URL: `http://127.0.0.1:${String(runnerPort)}`,
      RUNNER_SECRET: SECRET,
      GITHOST_COUNT_SUBREQUESTS: "1",
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(serve);
  const serveSays = lines(serve, "serve");
  const up = await Promise.race([
    serveSays(/ready/).then(() => true),
    new Promise<boolean>((r) => serve.on("exit", () => r(false))),
  ]);
  ok(up, "serve exited before it was ready");
  ada = await claimFirstAdminSession(base, CODE, "ada");
});

after(async () => {
  for (const child of children.reverse())
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
  proxy?.close();
  await closeIdp?.();
  rmSync(tmp, { recursive: true, force: true });
});

void describe("a CI job whose runner gets stuck, on serve:system", () => {
  void it("ends failed with its cause, saying so where its person looks, and its reports said again write nothing", async (t) => {
    const made = await api("/user/repos", { name: "stuck", private: true });
    const url = String(field(made, "clone_url")).replace(
      "://",
      `://ada:${encodeURIComponent(ada.token)}@`,
    );
    const work = join(tmp, "stuck");
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    await git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, ".github/workflows/ci.yml"), WORKFLOW);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "Stuck");
    await git(work, "push", "-q", url, "main");

    const actions = "/repos/ada/stuck/actions";
    const jobOf = async (name = "build"): Promise<unknown> => {
      for (const r of list(await api(`${actions}/runs`), "workflow_runs"))
        for (const j of list(
          await api(`${actions}/runs/${String(field(r, "id"))}/jobs`),
          "jobs",
        ))
          if (field(j, "name") === name) return j;
      return undefined;
    };
    // The job beside it, with nothing held back, runs to its end, and its log says what it did.
    const plain = await until("the plain job's end", 120, async () => {
      const j = await jobOf("plain");
      return field(j, "status") === "completed" ? j : undefined;
    });
    strictEqual(field(plain, "conclusion"), "success");
    const log = await fetch(
      `${base}/api/v3${actions}/jobs/${String(field(plain, "id"))}/logs`,
      { headers: { authorization: `Bearer ${ada.token}` } },
    );
    match(await log.text(), /the sum is 42/);
    t.diagnostic("the job beside it: success, its log read back");

    // Its checkout is held back: the runner's own work stops there, while its reports go on.
    await until("held-back checkout", 120, async () =>
      stalledAt > 0 ? true : undefined,
    );
    const job = await until("running job", 30, async () => {
      const j = await jobOf();
      return field(j, "status") === "in_progress" ? j : undefined;
    });
    const id = String(field(job, "id"));

    // A quiet stretch, within 5 minutes of its last word: the runner says its last report again every
    // 30 s, and githost writes no row for it.
    const quietFrom = await traceNow(base);
    const quietSecs = Math.max(0, Math.min(STUCK_SECS - 10, 40));
    await sleep(quietSecs * 1000);
    const quiet = (await readRows(base, quietFrom)).filter(
      (u) => u.method === "POST" && /\/ci\/running\/\d+$/.test(u.path ?? ""),
    );
    const quietWritten = quiet.reduce((n, u) => n + u.written, 0);
    t.diagnostic(
      `quiet ${String(quietSecs)} s: ${String(quiet.length)} reports said again, ${String(quietWritten)} rows written, ${String(quiet.reduce((n, u) => n + u.read, 0))} read`,
    );
    for (const u of quiet.slice(0, 1))
      for (const q of u.top)
        t.diagnostic(
          `  ${String(q.read)} read, ${String(q.statements)} times: ${q.sql}`,
        );
    strictEqual(
      quietWritten,
      0,
      "a report that changes nothing writes nothing",
    );

    const ended = await until("job's end", STUCK_SECS + 120, async () => {
      const j = await jobOf();
      return field(j, "status") === "completed" ? j : undefined;
    });
    const took = (Date.now() - stalledAt) / 1000;
    t.diagnostic(
      `stalled to ended: ${took.toFixed(1)} s (runner's threshold ${String(STUCK_SECS)} s)`,
    );
    strictEqual(field(ended, "conclusion"), "failure");
    strictEqual(field(ended, "cause"), "machine-stuck");
    const steps = list(ended, "steps");
    const checkout = steps.find(
      (s) =>
        field(s, "name") !== "Say hello" &&
        field(s, "conclusion") === "failure",
    );
    ok(
      checkout !== undefined,
      `its step failed with it: ${JSON.stringify(steps)}`,
    );
    ok(
      took < STUCK_SECS + 60,
      `ended near its threshold, not at the job's timeout: ${took.toFixed(1)} s`,
    );

    // The check run's words, as `gh` and the checks API read them.
    const check = await api(`/repos/ada/stuck/check-runs/${id}`);
    const output = field(check, "output");
    strictEqual(field(output, "title"), "The runner got stuck");
    match(
      String(field(output, "summary")),
      /made no progress for \d+ seconds during step \d+ \(/,
    );

    // And the job's page, read with the session alone.
    const page = await fetch(`${base}/ada/stuck/actions/jobs/${id}`, {
      headers: { cookie: `githost_session=${ada.session}` },
    });
    strictEqual(page.status, 200);
    const html = await page.text();
    match(html, /The runner got stuck\./);
    match(html, /made no progress for \d+ seconds during step \d+/);
    t.diagnostic(
      `page says: ${(/The runner got stuck\.[^<]*<\/strong>\s*([^<]*)/.exec(html)?.[1] ?? "").trim()}`,
    );
  });
});
