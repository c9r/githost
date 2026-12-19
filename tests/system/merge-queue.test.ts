// The merge queue on `pnpm serve:system`, with its checks from githost's own CI: a built group starts
// the `on: merge_group` workflows, the pull lands once the required check passes on the group, what
// else the group started is cancelled, a pull whose group fails leaves with the reason, and one whose
// group waits for a runner past the check timeout stays until it gets one. The queue
// was once built and never checked, since nothing started CI on a group; so nothing here reports a
// check by hand.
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
/** The required check, on the pull's head and on its group; it fails in a group holding bad.txt. */
const CI = `name: CI
on: [pull_request, merge_group]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: if [ "$GITHUB_EVENT_NAME" = merge_group ]; then sleep 5; test ! -f bad.txt; fi
`;
/** Not required, and still going when its group lands. */
const SLOW = `name: Slow
on: merge_group
jobs:
  slow:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 600
`;

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-queue-"));
let serve: ChildProcess | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
let token = "";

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
      // The jobs' steps are ours.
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

void describe("the merge queue on serve:system", () => {
  void it("runs CI on each group: lands the one that passes, cancels what's left of it, drops the one that fails, keeps the one waiting for a runner", async () => {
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
    writeFileSync(join(work, ".github/workflows/ci.yml"), CI);
    writeFileSync(join(work, ".github/workflows/slow.yml"), SLOW);
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Run CI on pull requests and groups");
    await git(work, "push", "-q", url, "main");
    const protect = (timeout: number): Promise<unknown> =>
      api("PUT", `${REPO}/branches/main/protection`, {
        required_status_checks: { strict: false, contexts: ["test"] },
        enforce_admins: false,
        required_pull_request_reviews: null,
        restrictions: null,
        merge_queue: {
          check_response_timeout_minutes: timeout,
          grouping_strategy: "ALLGREEN",
          max_entries_to_build: 5,
          max_entries_to_merge: 5,
          min_entries_to_merge: 1,
          min_entries_to_merge_wait_minutes: 0,
          merge_method: "MERGE",
        },
      });
    await protect(30);

    /** A pull adding `file`, its own check passed, and in the queue; `ready` runs just before it enters. */
    const queued = async (
      file: string,
      ready?: () => Promise<unknown>,
    ): Promise<string> => {
      const branch = file.replace(".txt", "");
      await git(work, "checkout", "-q", "-B", branch, "main");
      writeFileSync(join(work, file), "x\n");
      await git(work, "add", "-A");
      await git(work, "commit", "-qm", `Add ${file}`);
      await git(work, "push", "-q", url, branch);
      const pull = await api("POST", `${REPO}/pulls`, {
        title: `Add ${file}`,
        head: branch,
        base: "main",
      });
      const path = `${REPO}/pulls/${String(field(pull, "number"))}`;
      const head = String(field(field(pull, "head"), "sha"));
      await until(`passing check on ${file}'s head`, 180, async () =>
        list(
          field(
            await api("GET", `${REPO}/commits/${head}/check-runs`),
            "check_runs",
          ),
        ).find((c) => field(c, "conclusion") === "success"),
      );
      await ready?.();
      await api("PUT", `${path}/queue`, {});
      return path;
    };
    /** The group of `path`'s entry, once it's built. */
    const groupOf = (path: string): Promise<unknown> =>
      until("group built", 60, async () => {
        const entry = field(await api("GET", path), "merge_queue_entry");
        return field(entry, "merge_group") ?? undefined;
      });
    /** The finished run of workflow `name` at `sha`. */
    const finished = (name: string, sha: string): Promise<unknown> =>
      until(`finished ${name} run on the group`, 180, async () =>
        list(
          field(
            await api("GET", `${REPO}/actions/runs?head_sha=${sha}`),
            "workflow_runs",
          ),
        ).find(
          (r) =>
            field(r, "name") === name && field(r, "status") === "completed",
        ),
      );

    const good = await queued("good.txt");
    const group = await groupOf(good);
    const sha = String(field(group, "head_sha"));
    const landed = await until("landing", 180, async () => {
      const p = await api("GET", good);
      return field(p, "merged") === true ? p : undefined;
    });
    strictEqual(field(landed, "merge_commit_sha"), sha);
    const ci = await finished("CI", sha);
    deepStrictEqual(
      ["event", "head_branch", "conclusion"].map((k) => field(ci, k)),
      [
        "merge_group",
        String(field(group, "head_ref")).replace("refs/heads/", ""),
        "success",
      ],
    );
    strictEqual(field(await finished("Slow", sha), "conclusion"), "cancelled");

    const bad = await queued("bad.txt");
    const badSha = String(field(await groupOf(bad), "head_sha"));
    const number = bad.slice(bad.lastIndexOf("/") + 1);
    const removed = await until("removal", 180, async () =>
      list(await api("GET", `${REPO}/issues/${number}/timeline`)).find(
        (e) => field(e, "event") === "removed_from_merge_queue",
      ),
    );
    strictEqual(field(removed, "reason"), "CI_FAILURE");
    const after = await api("GET", bad);
    deepStrictEqual(
      [field(after, "merged"), field(after, "merge_queue_entry")],
      [false, null],
    );
    strictEqual(
      field(await finished("Slow", badSha), "conclusion"),
      "cancelled",
    );

    // No job of geo's may run, so the group's waits for a runner, past the one minute its checks have.
    const jobs = (places: number | null): Promise<unknown> =>
      api("PUT", "/api/v3/admin/accounts/geo/places", { jobs: places });
    await protect(1);
    const held = await queued("held.txt", () => jobs(0));
    const heldSha = String(field(await groupOf(held), "head_sha"));
    await sleep(100_000);
    const waiting = await api("GET", held);
    strictEqual(
      field(
        field(field(waiting, "merge_queue_entry"), "merge_group"),
        "head_sha",
      ),
      heldSha,
      "still in the queue, with the same group, after its timeout",
    );
    await jobs(null);
    const kept = await until("landing once a runner is free", 180, async () => {
      const p = await api("GET", held);
      return field(p, "merged") === true ? p : undefined;
    });
    strictEqual(field(kept, "merge_commit_sha"), heldSha);
  });
});
