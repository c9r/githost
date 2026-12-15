// A pull request's merge on `pnpm serve:system`, as whoever merges it counts on: the base moves,
// the `on: push` workflow runs at the merge commit, and the repository's webhook is sent the push.
// The whole path is real: the engine's merge, the Repo's event, the Runner's dispatch and job, and
// the delivery queue. The hook's host doesn't resolve (a hook can't be at a loopback address), so
// what was sent is read from the hook's own delivery log.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { claimFirstAdmin, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const REPO = "/api/v3/repos/geo/atlas";
const WORKFLOW = `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo merged
`;

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-merge-"));
let serve: ChildProcess | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
let token = "";
/** The hook's delivery log, and the commit the pull merged as: the first test's, read by the next. */
let deliveries = "";
let mergedAt = "";

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** A request as the administrator: its JSON, or undefined without a body. */
async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
  return text === "" ? undefined : JSON.parse(text);
}

/** `read`'s first answer that isn't undefined, asked each half second for `seconds`. */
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

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run("git", args, {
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
    timeout: 120_000,
  });
}

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const code = randomBytes(16).toString("hex");
  const idp = await claimIdp(base, ["ines"]);
  closeIdp = idp.close;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: "t",
      ADMIN_CLAIM: code,
      // The job's one step is ours: an echo.
      GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      ...idp.env,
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
  token = await claimFirstAdmin(base, code, "ines");
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  await closeIdp?.();
  rmSync(tmp, { recursive: true, force: true });
});

void describe("merging a pull request on serve:system", () => {
  void it("runs the base's on: push workflow at the merge commit, and sends its push webhook", async () => {
    await api("POST", "/api/v3/admin/organizations", {
      login: "geo",
      profile_name: "Geo",
    });
    const made = await api("POST", "/api/v3/orgs/geo/repos", { name: "atlas" });
    const url = String(field(made, "clone_url")).replace(
      "://",
      `://ines:${token}@`,
    );
    const work = join(tmp, "atlas");
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    await git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, ".github/workflows/ci.yml"), WORKFLOW);
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Run CI on push");
    await git(work, "push", "-q", url, "main");
    await git(work, "checkout", "-q", "-b", "fix");
    writeFileSync(join(work, "fix.txt"), "fixed\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Fix it");
    await git(work, "push", "-q", url, "fix");

    const hook = await api("POST", `${REPO}/hooks`, {
      name: "web",
      config: { url: "https://hooks.invalid/push", content_type: "json" },
      events: ["*"],
    });
    deliveries = `${REPO}/hooks/${String(field(hook, "id"))}/deliveries`;
    const pull = await api("POST", `${REPO}/pulls`, {
      title: "Fix it",
      head: "fix",
      base: "main",
    });
    const merged = await api(
      "PUT",
      `${REPO}/pulls/${String(field(pull, "number"))}/merge`,
      { merge_method: "merge" },
    );
    const sha = field(merged, "sha");
    ok(typeof sha === "string");
    mergedAt = sha;

    const delivery = await until("push delivery", 60, async () =>
      list(await api("GET", deliveries)).find(
        (d) => field(d, "event") === "push",
      ),
    );
    const sent = field(
      field(
        await api("GET", `${deliveries}/${String(field(delivery, "id"))}`),
        "request",
      ),
      "payload",
    );
    strictEqual(field(sent, "ref"), "refs/heads/main");
    ok(JSON.stringify(sent).includes(sha), "the push is to the merge commit");

    const done = await until(
      "finished run at the merge commit",
      120,
      async () =>
        list(
          field(
            await api("GET", `${REPO}/actions/runs?head_sha=${sha}`),
            "workflow_runs",
          ),
        ).find((r) => field(r, "status") === "completed"),
    );
    deepStrictEqual(
      ["event", "head_branch", "head_sha", "conclusion"].map((k) =>
        field(done, k),
      ),
      ["push", "main", sha, "success"],
    );
  });

  // What a receiver written for GitHub reads of each event. The field by field comparison with
  // GitHub's own examples is by hand (docs/api/v3.md says what differs).
  void it("sends every event as GitHub's payload: who, what, and the repository", async () => {
    const issue = await api("POST", `${REPO}/issues`, { title: "Broken" });
    const n = String(field(issue, "number"));
    await api("POST", `${REPO}/issues/${n}/comments`, { body: "Me too" });
    const release = await api("POST", `${REPO}/releases`, {
      tag_name: "v1",
      name: "One",
    });
    // Gone before its deliveries are sent, or not: they say what it was either way.
    await api("DELETE", `${REPO}/releases/${String(field(release, "id"))}`);

    const want: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
      push: {
        "head_commit.id": mergedAt,
        "head_commit.added.0": "fix.txt",
        "repository.master_branch": "main",
        "pusher.name": "ines",
      },
      "pull_request.opened": {
        "pull_request.state": "open",
        "pull_request.merged": false,
        "pull_request.head.label": "geo:fix",
        "pull_request.base.repo.full_name": "geo/atlas",
        "pull_request.user.login": "ines",
      },
      "pull_request.closed": {
        "pull_request.merged": true,
        "pull_request.merge_commit_sha": mergedAt,
        "pull_request.merged_by.login": "ines",
      },
      "workflow_run.requested": {
        "workflow_run.head_sha": mergedAt,
        "workflow_run.status": "queued",
        "workflow_run.conclusion": null,
        "workflow.path": ".github/workflows/ci.yml",
      },
      "workflow_run.completed": {
        "workflow_run.head_sha": mergedAt,
        "workflow_run.conclusion": "success",
        "workflow_run.head_commit.id": mergedAt,
        "workflow_run.head_repository.full_name": "geo/atlas",
        "workflow.path": ".github/workflows/ci.yml",
      },
      "workflow_job.queued": {
        "workflow_job.name": "test",
        "workflow_job.status": "queued",
        "workflow_job.conclusion": null,
        "workflow_job.completed_at": null,
      },
      "workflow_job.completed": {
        "workflow_job.name": "test",
        "workflow_job.conclusion": "success",
      },
      "check_suite.completed": { "check_suite.head_sha": mergedAt },
      "check_run.created": {
        "check_run.name": "test",
        "check_run.status": "queued",
        "check_run.conclusion": null,
      },
      "check_run.completed": {
        "check_run.name": "test",
        "check_run.check_suite.head_sha": mergedAt,
      },
      "issues.opened": { "issue.title": "Broken", "issue.user.login": "ines" },
      "issue_comment.created": {
        "comment.body": "Me too",
        "comment.user.login": "ines",
        "issue.title": "Broken",
      },
      "release.published": {
        "release.tag_name": "v1",
        "release.name": "One",
        "release.author.login": "ines",
      },
      "release.deleted": { "release.tag_name": "v1" },
    };
    const nameOf = (d: unknown): string =>
      [field(d, "event"), field(d, "action")]
        .filter((x) => typeof x === "string")
        .join(".");
    const sent = await until("delivery of every event", 120, async () => {
      const all = list(await api("GET", `${deliveries}?per_page=100`));
      const found = new Map(all.map((d) => [nameOf(d), d]));
      return Object.keys(want).every((k) => found.has(k)) ? all : undefined;
    });
    for (const [name, fields] of Object.entries(want)) {
      const bodies: unknown[] = [];
      for (const d of sent.filter((x) => nameOf(x) === name)) {
        const whole = await api(
          "GET",
          `${deliveries}/${String(field(d, "id"))}`,
        );
        bodies.push(field(field(whole, "request"), "payload"));
      }
      const read = (body: unknown, path: string): unknown =>
        path.split(".").reduce(field, body);
      // A release's tag is a push too: the one that has these is the merge's.
      const body = bodies.find((b) =>
        Object.entries(fields).every(([path, v]) => read(b, path) === v),
      );
      ok(
        body !== undefined,
        `${name}: none has ${JSON.stringify(fields)}:\n${JSON.stringify(bodies).slice(0, 3000)}`,
      );
      strictEqual(read(body, "repository.full_name"), "geo/atlas", name);
      strictEqual(read(body, "organization.login"), "geo", name);
      ok(typeof read(body, "repository.owner.id") === "number", name);
    }
  });
});
