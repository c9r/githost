// CI end to end on `pnpm serve:system`, with the real runner (crates/runner) against the real
// /api/runner routes: every workflow a push starts ends in a run its reader can see, and one that
// can't run says why. The runner's own tests play githost with a fake, and the Repo's play the
// runner, so this is where the two disagreeing about the wire shows.
import { match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
const WAIT_MS = 120_000;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-ci-"));
const run = promisify(execFile);

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
const list = (v: unknown, k: string): unknown[] => {
  const l = field(v, k);
  return Array.isArray(l) ? l : [];
};

interface Served {
  readonly base: string;
  readonly log: string[];
  readonly stop: () => Promise<void>;
}

/** serve:system, ready and its runner listening; jobs run unisolated only when `unisolated`. */
async function serve(unisolated: boolean): Promise<Served> {
  const port = await servePort("");
  const child: ChildProcess = spawn(
    process.execPath,
    ["scripts/serve-system.ts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_RUNNER_ALLOW_UNISOLATED: unisolated ? "1" : "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const log: string[] = [];
  const up = await new Promise<boolean>((resolve) => {
    const seen = (l: string) => {
      log.push(l);
      if (process.env.SYSTEM_LOG === "1") console.error(l);
      if (l.includes("runner listening on")) resolve(true);
    };
    if (child.stdout !== null)
      createInterface({ input: child.stdout }).on("line", seen);
    if (child.stderr !== null)
      createInterface({ input: child.stderr }).on("line", seen);
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(
    up,
    `serve exited before its runner listened:\n${log.slice(-40).join("\n")}`,
  );
  return {
    base: `http://127.0.0.1:${String(port)}`,
    log,
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    },
  };
}

interface Ended {
  readonly conclusion: unknown;
  readonly jobs: readonly {
    readonly name: unknown;
    readonly conclusion: unknown;
    readonly why: string;
  }[];
}

/** Push `files` with `message`, wait for `count` runs to complete, and read each by its path. */
async function pushed(
  served: Served,
  name: string,
  files: Readonly<Record<string, string>>,
  message: string,
  count: number,
): Promise<Map<string, Ended>> {
  const admin = async (path: string, body: unknown): Promise<unknown> => {
    const res = await fetch(`${served.base}/acceptance/${path}`, {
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
  };
  const writer = `${name}-writer`;
  const token = String(field(await admin("agents", { name: writer }), "token"));
  const url = String(
    field(await admin("repos", { name, writers: [writer] }), "url"),
  );
  const full = new URL(url).pathname.slice(1).replace(/\.git$/, "");
  const work = join(tmp, name);
  const git = async (cwd: string, ...args: string[]) =>
    run("git", args, {
      cwd,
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
      timeout: WAIT_MS,
    });
  await git(tmp, "clone", url.replace("://", `://${writer}:${token}@`), work);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  for (const [file, text] of Object.entries(files))
    writeFileSync(join(work, ".github/workflows", file), text);
  await git(work, "add", ".");
  await git(work, "commit", "-m", message);
  await git(work, "push", "origin", "HEAD:refs/heads/main");

  const get = async (path: string): Promise<string> => {
    const res = await fetch(`${served.base}/api/v3/repos/${full}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    strictEqual(res.status, 200, `${path}: ${text}`);
    return text;
  };
  const deadline = Date.now() + WAIT_MS;
  let runs: unknown[] = [];
  for (;;) {
    runs = list(JSON.parse(await get("/actions/runs")), "workflow_runs");
    if (
      runs.length === count &&
      runs.every((r) => field(r, "status") === "completed")
    )
      break;
    ok(
      Date.now() < deadline,
      `runs not completed: ${JSON.stringify(runs.map((r) => [field(r, "path"), field(r, "status")]))}\n` +
        served.log.filter((l) => l.includes("[runner]")).join("\n"),
    );
    await new Promise((r) => setTimeout(r, 500));
  }
  const out = new Map<string, Ended>();
  for (const r of runs) {
    const jobs = list(
      JSON.parse(await get(`/actions/runs/${String(field(r, "id"))}/jobs`)),
      "jobs",
    );
    out.set(String(field(r, "path")).replace(/^\.github\/workflows\//, ""), {
      conclusion: field(r, "conclusion"),
      jobs: await Promise.all(
        jobs.map(async (j) => ({
          name: field(j, "name"),
          conclusion: field(j, "conclusion"),
          why: await get(`/check-runs/${String(field(j, "id"))}/annotations`),
        })),
      ),
    });
  }
  return out;
}

const OK =
  "name: OK\non: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
const wide = (id: string) =>
  `  ${id}:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        n: [${Array.from({ length: 150 }, (_, i) => String(i)).join(", ")}]\n    steps:\n      - run: echo ok\n`;

void describe("CI on serve:system, the real runner", () => {
  const serving: Served[] = [];
  const started = async (unisolated: boolean): Promise<Served> => {
    const served = await serve(unisolated);
    serving.push(served);
    return served;
  };
  after(async () => {
    for (const s of serving) await s.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("ends every workflow of a push in a run, and one that can't run says why", async () => {
    const served = await started(true);
    const runs = await pushed(
      served,
      "ci-all",
      {
        "ok.yml": OK,
        "matrix.yml":
          "name: Matrix\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        os: [linux, mac]\n        v: [1]\n    steps:\n      - run: echo ok\n  after:\n    needs: build\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
        "broken.yml":
          "name: Broken\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ github.ref\n",
        // 300 jobs: past a run's 256, which githost refuses at registration.
        "wide.yml": `name: Wide\non: push\njobs:\n${wide("a")}${wide("b")}`,
      },
      "A subject past 255 characters: " + "x".repeat(300),
      4,
    );
    strictEqual(runs.get("ok.yml")?.conclusion, "success");
    const matrix = runs.get("matrix.yml");
    strictEqual(matrix?.conclusion, "success");
    strictEqual(
      matrix.jobs
        .map((j) => String(j.name))
        .sort()
        .join("; "),
      "after; build (linux, 1); build (mac, 1)",
    );
    const broken = runs.get("broken.yml");
    strictEqual(broken?.conclusion, "failure");
    strictEqual(broken.jobs.length, 1);
    match(broken.jobs[0]?.why ?? "", /Invalid workflow file/);
    const tooWide = runs.get("wide.yml");
    strictEqual(tooWide?.conclusion, "failure");
    match(tooWide.jobs[0]?.why ?? "", /1 to 256/);
  });

  void it("fails a push's run, saying why, when the runner has no sandbox", async (t) => {
    const served = await started(false);
    if (!served.log.some((l) => l.includes("this runner refuses jobs"))) {
      t.skip("this machine's runner has a sandbox");
      return;
    }
    const runs = await pushed(served, "ci-bare", { "ok.yml": OK }, "ci", 1);
    const only = runs.get("ok.yml");
    strictEqual(only?.conclusion, "failure");
    match(only.jobs[0]?.why ?? "", /no working sandbox/);
  });
});
