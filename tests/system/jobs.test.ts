// A run's jobs on `pnpm serve:system`, planned, started, reported and ended by the real planner (in the
// engine), the real Repo and the real runner. Each has tests of its own that play the other two, so what's
// here is what only shows with all three: outputs that make a later matrix, a secret that reaches the
// job naming it, a group from a run's own id, a re-run of what failed, a cancel, and a machine githost
// doesn't have.
import { deepEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
const AGENT = "jobs-admin";
const REPO = "jobs";
const SECRET = "a-secret-of-27-characters-x";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-jobs-"));
const run = promisify(execFile);
let serve: ChildProcess | undefined;
let base = "";
let repo = "";
let token = "";
const work = join(tmp, "work");
const log: string[] = [];

const FLOW = `name: Flow
on: {push: {branches: [main]}}
jobs:
  list:
    runs-on: ubuntu-latest
    outputs: {ns: "\${{ steps.l.outputs.ns }}"}
    steps:
      - uses: actions/checkout@v4
      - id: l
        run: echo 'ns=["a","b"]' >> "$GITHUB_OUTPUT"
      - run: echo "origin=$(git remote get-url origin)"; git fetch -q origin && echo fetched
      - run: echo "run=$GITHUB_RUN_ID server=$GITHUB_SERVER_URL"
      - run: 'curl -sS -o /dev/null -w "api=%{http_code}" -H "authorization: Bearer \${{ github.token }}" "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY"'
  each:
    needs: list
    runs-on: ubuntu-latest
    strategy: {matrix: {n: "\${{ fromJSON(needs.list.outputs.ns) }}"}}
    steps: [{run: "echo n=\${{ matrix.n }} of \${{ strategy.job-total }} after \${{ needs.list.result }}"}]
  secret:
    runs-on: ubuntu-latest
    steps:
      - {run: 'echo "length=\${#S} shown=$S"', env: {S: "\${{ secrets.SHARED }}"}}
  flaky:
    needs: list
    runs-on: ubuntu-latest
    steps: [{run: "echo attempt=\${{ github.run_attempt }}; exit \${{ github.run_attempt == 1 && 3 || 0 }}"}]
  then: {needs: flaky, runs-on: ubuntu-latest, steps: [{run: echo then}]}
  always:
    needs: [each, flaky]
    if: always()
    runs-on: ubuntu-latest
    steps: [{run: "echo flaky=\${{ needs.flaky.result }}"}]
`;
const OWN_GROUP = `name: Own group
on: push
concurrency: {group: "\${{ github.head_ref || github.run_id }}", cancel-in-progress: true}
jobs: {j: {runs-on: ubuntu-latest, steps: [{run: sleep 5}]}}
`;
const MACHINES = `name: Machines
on: {push: {branches: [main]}}
jobs:
  on:
    strategy: {matrix: {os: [macos-latest, ubuntu-latest]}}
    runs-on: "\${{ matrix.os }}"
    steps: [{run: uname}]
`;
const LONG = `name: Long
on: workflow_dispatch
jobs:
  long:
    runs-on: ubuntu-latest
    steps:
      - run: echo began; sleep 300
      - run: echo not-this
      - {if: always(), run: echo cleaned-up}
  next: {needs: long, runs-on: ubuntu-latest, steps: [{run: echo no}]}
`;
/** What a job does to its own repository with its GITHUB_TOKEN: git from its shallow clone, gh, an action. */
const WRITES = `name: Writes
on: workflow_dispatch
permissions: {contents: write, issues: write, pull-requests: read}
jobs:
  write:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          echo "built $GITHUB_RUN_NUMBER" >> built.txt
          git add built.txt && git commit -qm "Built by a job" && git push
      - uses: actions/github-script@v7
        with:
          script: |
            const i = await github.rest.issues.create({ ...context.repo, title: "From an action" });
            core.info("made issue " + i.data.number);
      - {run: 'gh api "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/issues/2" --jq .title', env: {GH_TOKEN: "\${{ github.token }}"}}
      - {run: 'echo "one=$(gh api "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/pulls/1" --jq .title)"', env: {GH_TOKEN: "\${{ github.token }}"}}
      - {run: 'echo "all=$(gh api "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/pulls" --jq length)"', env: {GH_TOKEN: "\${{ github.token }}"}}
`;

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
const list = (v: unknown, k: string): readonly unknown[] => {
  const l = field(v, k);
  return Array.isArray(l) ? l : [];
};

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<string> {
  const res = await fetch(`${base}/api/v3/repos/${repo}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
  return text;
}

async function git(...args: string[]): Promise<void> {
  await run("git", args, {
    cwd: work,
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
}

interface Run {
  readonly id: string;
  readonly conclusion: unknown;
  /** Each job's conclusion by its name. */
  readonly jobs: Readonly<Record<string, unknown>>;
  readonly log: (job: string) => Promise<string>;
}

const runsOf = async (name: string): Promise<readonly unknown[]> =>
  list(JSON.parse(await call("GET", "/actions/runs")), "workflow_runs").filter(
    (r) => field(r, "name") === name,
  );

/** `name`'s runs once there are `count` and all have ended at `attempt`. */
async function ended(
  name: string,
  count = 1,
  attempt = 1,
): Promise<readonly Run[]> {
  const end = Date.now() + 120_000;
  let runs: readonly unknown[] = [];
  for (;;) {
    runs = await runsOf(name);
    if (
      runs.length === count &&
      runs.every(
        (r) =>
          field(r, "status") === "completed" &&
          field(r, "run_attempt") === attempt,
      )
    )
      break;
    ok(
      Date.now() < end,
      `${name}: ${JSON.stringify(runs.map((r) => [field(r, "status"), field(r, "run_attempt")]))}\n${log.slice(-60).join("\n")}`,
    );
    await sleep(500);
  }
  return Promise.all(
    runs.map(async (r) => {
      const id = String(field(r, "id"));
      const jobs = list(
        JSON.parse(await call("GET", `/actions/runs/${id}/jobs`)),
        "jobs",
      );
      return {
        id,
        conclusion: field(r, "conclusion"),
        jobs: Object.fromEntries(
          jobs.map((j) => [String(field(j, "name")), field(j, "conclusion")]),
        ),
        log: async (job: string) => {
          const of = jobs.find((j) => field(j, "name") === job);
          ok(of !== undefined, `no job ${job}`);
          return call("GET", `/actions/jobs/${String(field(of, "id"))}/logs`);
        },
      };
    }),
  );
}

/** `value` as GitHub's clients send a secret: sealed to the repository's public key. */
async function seal(value: string, key: string): Promise<string> {
  const from = join(ROOT, "apps/repo/package.json");
  const nacl = createRequire(from)("tweetnacl") as {
    box: {
      (
        m: Uint8Array,
        nonce: Uint8Array,
        to: Uint8Array,
        secret: Uint8Array,
      ): Uint8Array;
      keyPair: () => { publicKey: Uint8Array; secretKey: Uint8Array };
    };
  };
  const { blake2b } = (await import(
    pathToFileURL(join(from, "../node_modules/@noble/hashes/blake2.js")).href
  )) as {
    blake2b: (m: Uint8Array, o: { readonly dkLen: number }) => Uint8Array;
  };
  const to = new Uint8Array(Buffer.from(key, "base64"));
  const own = nacl.box.keyPair();
  const nonce = blake2b(new Uint8Array([...own.publicKey, ...to]), {
    dkLen: 24,
  });
  const boxed = nacl.box(
    new TextEncoder().encode(value),
    nonce,
    to,
    own.secretKey,
  );
  return Buffer.concat([own.publicKey, boxed]).toString("base64");
}

void describe("a run's jobs on serve:system", () => {
  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
        // Where bubblewrap works, a job's network is its own and empty: these jobs call githost.
        GITHOST_RUNNER_NETWORK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    const up = await new Promise<boolean>((resolve) => {
      const seen = (l: string) => {
        log.push(l);
        if (l.includes("runner listening on")) resolve(true);
      };
      createInterface({ input: child.stdout }).on("line", seen);
      createInterface({ input: child.stderr }).on("line", seen);
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(
      up,
      `serve exited before its runner listened:\n${log.slice(-40).join("\n")}`,
    );
    const make = async (what: string, body: unknown): Promise<unknown> => {
      const res = await fetch(`${base}/acceptance/${what}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      strictEqual(res.status, 201, text);
      return JSON.parse(text);
    };
    token = String(field(await make("agents", { name: AGENT }), "token"));
    const url = String(
      field(
        await make("repos", { name: REPO, writers: [AGENT], admins: [AGENT] }),
        "url",
      ),
    );
    repo = new URL(url).pathname.slice(1).replace(/\.git$/, "");
    const key: unknown = JSON.parse(
      await call("GET", "/actions/secrets/public-key"),
    );
    await call("PUT", "/actions/secrets/SHARED", {
      encrypted_value: await seal(SECRET, String(field(key, "key"))),
      key_id: field(key, "key_id"),
    });
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    for (const [file, text] of Object.entries({
      "flow.yml": FLOW,
      "own-group.yml": OWN_GROUP,
      "machines.yml": MACHINES,
      "long.yml": LONG,
      "writes.yml": WRITES,
    }))
      writeFileSync(join(work, ".github/workflows", file), text);
    await git("init", "-q", "-b", "main");
    await git("add", ".");
    await git("commit", "-qm", "Workflows");
    await git("switch", "-q", "-c", "side");
    await git("commit", "-q", "--allow-empty", "-m", "On the side");
    await git("switch", "-q", "main");
    await git(
      "remote",
      "add",
      "origin",
      url.replace("://", `://${AGENT}:${token}@`),
    );
    // Two branches in one push: two runs that know each other only by what their groups say.
    await git("push", "-q", "origin", "main", "side");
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

  void it("go in order, each with what it needs, and what failed runs again alone", async () => {
    const [first] = await ended("Flow");
    ok(first !== undefined);
    deepEqual(
      { ...first.jobs },
      {
        list: "success",
        "each (a)": "success",
        "each (b)": "success",
        secret: "success",
        flaky: "failure",
        then: "skipped",
        always: "success",
      },
    );
    strictEqual(first.conclusion, "failure");
    const l = await first.log("list");
    match(l, new RegExp(`run=${first.id} server=${base}\\b`));
    match(l, new RegExp(`origin=${base}/${repo}\\b`));
    match(l, /Z fetched/);
    match(l, /api=200/);
    match(await first.log("each (b)"), /n=b of 2 after success/);
    const s = await first.log("secret");
    match(s, /length=27 shown=\*\*\*/);
    ok(!s.includes(SECRET), "the log holds the secret");
    match(await first.log("always"), /flaky=failure/);

    await call("POST", `/actions/runs/${first.id}/rerun-failed-jobs`);
    const [again] = await ended("Flow", 1, 2);
    ok(again !== undefined);
    strictEqual(again.conclusion, "success");
    deepEqual(
      [again.jobs["flaky"], again.jobs["then"]],
      ["success", "success"],
    );
    match(await again.log("flaky"), /attempt=2/);
  });

  void it("keep to their own run's group where it's named by the run's id", async () => {
    const runs = await ended("Own group", 2);
    deepEqual(
      runs.map((r) => r.conclusion),
      ["success", "success"],
    );
  });

  void it("fail where githost has no such machine, and the rest of the matrix runs", async () => {
    const [r] = await ended("Machines");
    ok(r !== undefined);
    deepEqual(
      { ...r.jobs },
      {
        "on (macos-latest)": "failure",
        "on (ubuntu-latest)": "success",
      },
    );
  });

  void it("stop when their run is canceled, after the steps that ask to run anyway", async () => {
    await call("POST", "/actions/workflows/long.yml/dispatches", {
      ref: "main",
    });
    const end = Date.now() + 60_000;
    let id = "";
    while (id === "") {
      const [r] = await runsOf("Long");
      const going = field(r, "status") === "in_progress";
      if (going) id = String(field(r, "id"));
      ok(Date.now() < end, "the long run never began");
      await sleep(500);
    }
    await sleep(3000);
    await call("POST", `/actions/runs/${id}/cancel`);
    const [r] = await ended("Long");
    ok(r !== undefined);
    strictEqual(r.conclusion, "cancelled");
    strictEqual(r.jobs["long"], "cancelled");
    const l = await r.log("long");
    match(l, /Z cleaned-up/);
    ok(!/Z not-this/.test(l), l);
  });

  void it("push, and call the API, as their own token lets them", async () => {
    await call("POST", "/pulls", {
      title: "From the side",
      head: "side",
      base: "main",
    });
    await call("POST", "/actions/workflows/writes.yml/dispatches", {
      ref: "main",
    });
    const [r] = await ended("Writes");
    ok(r !== undefined);
    const l = await r.log("write");
    strictEqual(r.conclusion, "success", l);
    match(l, /made issue 2/);
    match(l, /Z From an action/);
    match(l, /Z one=From the side/);
    match(l, /Z all=1/);
    const commits: unknown = JSON.parse(
      await call("GET", "/commits?per_page=1"),
    );
    const tip: unknown = Array.isArray(commits) ? commits[0] : undefined;
    strictEqual(field(field(tip, "commit"), "message"), "Built by a job");
    // As on GitHub, what a job pushes starts nothing.
    await sleep(3000);
    strictEqual((await runsOf("Own group")).length, 2);
  });
});
