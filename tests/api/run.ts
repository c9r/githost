#!/usr/bin/env node
// End-to-end tests of the JSON API (docs/API.md) with real git clients.
//   [PORT=<port>] node tests/api/run.ts --serve   (starts the host on PORT, or a free port)
//   PORT=8790 ACCEPTANCE_TOKEN=t node tests/api/run.ts   (against a host already running)
//   ... --shard core,ci | --skip core,ci   (only those parts | all but those; the setup and, with
//   --serve, the final checks always run).
//   Parts, in run order: see PARTS. Without --shard or --skip, every part, in order.
// Node built-ins only. Exit status 0 iff every check passes.
import { collabAuditCheck, record } from "./audit.ts";
import { collabAudit } from "./collab-audit.ts";
import { doAuditCheck } from "./do-audit.ts";
import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  createWriteStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { startFakeRunner } from "./fake-runner.ts";
import { witnessedChecks } from "./witnessed.ts";
import { ciChecks } from "./ci.ts";
import { collab } from "./collab.ts";
import { pullsEngine } from "./pulls-engine.ts";
import { v3Checks } from "./v3.ts";
import { acceptanceChecks } from "./acceptance.ts";
import { agentsChecks } from "./agents.ts";
import { tokenChecks } from "./tokens.ts";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { servePort } from "../port.ts";
import { protection } from "./protection.ts";
import { mergeQueue } from "./queue.ts";
import { pendingReviews } from "./pending.ts";
import { bypassTeams } from "./bypass-teams.ts";
import { overlap } from "./overlap.ts";
import {
  auditCheck,
  budgetChecks,
  CEILINGS,
  installRecorder,
  PLANS_EXTRA,
} from "./budget.ts";
import { unthrottle } from "./unthrottle.ts";
import {
  must,
  type Call,
  type CallOpts,
  type Helpers,
  type Ok,
  type Principal,
  type Resp,
} from "./types.ts";
import { defaultOrder } from "./order.ts";
import type { AddressInfo } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import { oldGateway } from "../../scripts/old-gateway.ts";

// The API shapes this file reads (only the fields it reads), named where `ok<…>` / `call<…>` take them.
interface Pull {
  number: number;
  title: string;
  review_state: string;
  revision: number;
  head: { sha: string };
  user: { login: string };
  merged: boolean;
  merge_commit_sha: string;
  merged_by?: { login: string };
  mergeable: boolean;
  mergeable_state: string;
  conflicts: string[];
}
interface PullsPage {
  pulls: { id: number; source: string; repo: string }[];
  cursor: string | null;
}
interface SearchRepo {
  full_name: string;
  name: string;
  owner: { login: string };
  html_url: string;
  url: string;
}
/** A search hit of any kind (code, repository, commit, issue): the fields the checks read. */
interface SearchItem {
  name: string;
  path: string;
  full_name: string;
  default_branch: string;
  private: boolean;
  pushed_at: string | null;
  number: number;
  state: string;
  title: string;
  body: string | null;
  comments: number;
  sha: string;
  commit: { message: string; author: { email: string } };
  parents: unknown[];
  repository: SearchRepo;
  user: { login: string };
  labels: { name: string }[];
  pull_request?: { merged_at: string | null } | undefined;
  path_only?: true;
  text_matches_omitted?: number;
  text_matches: {
    fragment: string;
    matches: { indices: [number, number] }[];
  }[];
}
interface Search {
  total_count: number;
  incomplete_results: boolean;
  path_only_files?: number;
  items: SearchItem[];
  errors?: { code: string; message: string }[];
  queued: string[];
  indexed?: string;
}
/** What a poll reads while the thing isn't there yet: an error body, or no JSON at all. */
type Polled<T> = Partial<T> | null;
interface IndexStatus {
  indexed: string;
  segments: number;
  documents: number;
  stats: { subrequests: number };
}
/** A token as GET /api/v3/user/tokens lists it: never with its secret (`token`), which only the mint returns. */
interface Tok {
  id: number;
  expires_at: string | null;
  last_used_at: string | null;
  token?: string | undefined;
}
/** A token as POST /api/v3/user/tokens mints it: with its secret. */
interface Minted extends Tok {
  token: string;
}
interface RepoRow {
  name: string;
  openReviews: number;
  refs: number;
  defaultBranch: string;
  lastPush?: { agent: string };
}
interface Ev {
  type: string;
  action: string;
  id: number;
  repo: string;
  body: string;
  agent: string;
  number: number;
  ref: string;
  merged: boolean;
  merge_method: string;
}
interface Feed {
  events: Ev[];
  cursor: string;
}
interface Blocker {
  rule: string;
  hint: string;
}
/** A webhook's push payload: the fields the delivery check reads. */
interface PushPayload {
  ref: string;
  created: boolean;
  sender: { login: string };
  repository: { full_name: string; html_url: string };
}
interface MergeBody {
  merged: boolean;
  merge_method: string;
  sha: string;
  conflicts?: string[];
  merge_blockers?: Blocker[];
}
interface LogRow {
  ref: string;
  reason: string;
  pull_request: number;
  agent: string;
  old: string;
  new: string;
}
interface Ref {
  name: string;
  oid: string;
  viewerCanPush: boolean;
}
interface Perms {
  permissions: Record<string, boolean>;
}
interface Made {
  url: string;
  full_name: string;
}
interface Account {
  name: string;
  token: string;
}
interface Delivery {
  event: string;
  status_code: number;
  id: number;
  guid: string;
  redelivery: boolean;
}
interface Hit {
  headers: IncomingHttpHeaders;
  body: string;
  status: number;
}
interface Thread {
  id: number;
  reason: string;
  unread: boolean;
  subject: { type: string };
  repository: { full_name: string };
}
interface Review {
  state: string;
}

/** The environment's `name`, or `fallback` when it's unset or empty. */
function envOr(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}
// --serve: PORT if given (and free), else a free port; without --serve, the host already at PORT.
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(envOr("PORT", "8790"));
const TOKEN = envOr("ACCEPTANCE_TOKEN", "api-test-token");
const BASE = `http://127.0.0.1:${PORT}`;
// Platform's subrequest audit records every request this run makes (tests/api/budget.ts).
installRecorder(BASE);
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-api-"));
// Printed first, so a run killed outright (SIGKILL, which no handler sees) can be cleaned up by path.
console.log(`scratch: ${tmp}`);
// Whatever ends the run (success, a failure that throws, or TERM/INT/HUP from whoever stopped it),
// the server's process group is stopped and the scratch directory goes with it: a stopped run
// mustn't leave a server or its state behind.
let serverPid: number | null = null;
process.on("exit", () => {
  if (serverPid !== null)
    try {
      process.kill(-serverPid, "SIGTERM");
    } catch {}
  rmSync(tmp, { recursive: true, force: true });
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () => process.exit(code));
let failures = 0;

// --shard a,b: run only these parts of main() (scripts/gate.ts runs test:api as parallel shards,
// each on its own host). Each part makes its own principals and repositories, using the setup's
// (alice, bob, rita, olga, hana and repository R) at most, except where NEEDS says it reads what an
// earlier part left: a shard with such a part must have what it needs too (they run in PARTS order).
// The final checks (serve leaves no state; the subrequest audit of every request this run made) end
// every shard. Without --shard every part runs, in this order, as one run.
const PARTS = [
  "core",
  "accounts",
  "code",
  "ci",
  "v3",
  "acceptance",
  "budget",
  "agents",
  "tokens",
  "collab",
  "graphql",
  "releases",
  "forks",
  "limits",
  "plans",
  "engine-size",
  "search",
  "delegation",
  "provenance",
  "archive",
  "conversation",
  "retire",
  "record",
  "conversations",
  "files",
  "paths",
  "scoped",
  "mcp",
  "plugin",
  "roles",
  "messages",
  "oauth",
  "hooks",
  "settle",
  "fetch",
  "own-hosts",
];
const NEEDS: Record<string, string[]> = {
  v3: ["core"], // its repository events check lists R's events, which core's review flow makes
  search: ["accounts"], // rita reads 60+ repositories (accounts' scale check) when search caps at 50
};
// --skip a,b: every part but these (so a part added later lands in the shard that runs "the rest").
const argOf = (k: string): string | undefined =>
  process.argv.find((a, i, all) => all[i - 1] === k) ??
  process.argv.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
const listOf = (k: string): string[] =>
  (argOf(k) ?? "").split(",").filter(Boolean);
const skip = listOf("--skip");
const shard =
  (argOf("--shard") ?? "") !== ""
    ? new Set(listOf("--shard"))
    : skip.length > 0
      ? new Set(PARTS.filter((p) => !skip.includes(p)))
      : null;
if (shard !== null) {
  const unknown = [...listOf("--shard"), ...skip].filter(
    (p) => !PARTS.includes(p),
  );
  if (unknown.length > 0) {
    console.error(
      `error: unknown part ${unknown.join(", ")} (parts: ${PARTS.join(", ")})`,
    );
    process.exit(2);
  }
  const missing = [...shard].flatMap((p) =>
    (NEEDS[p] ?? []).filter((n) => !shard.has(n)).map((n) => `${p} needs ${n}`),
  );
  if (missing.length > 0) {
    console.error(
      `error: --shard ${[...shard].join(",")}: ${missing.join("; ")}`,
    );
    process.exit(2);
  }
}
// Starts part `name` if it's wanted (and reports how long the previous one took, for balancing shards).
let partName: string | null = null;
let partT0 = 0;
function part(name: string | null): boolean {
  if (partName !== null)
    console.log(`INFO part ${partName}: ${Date.now() - partT0} ms`);
  partName = name !== null && (shard === null || shard.has(name)) ? name : null;
  partT0 = Date.now();
  return partName !== null;
}

const check: Helpers["check"] = async (name, fn) => {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
};
const expect: Helpers["expect"] = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq: Helpers["eq"] = (a, b, what) =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );

const sh: Helpers["sh"] = (cmd, args, cwd) => {
  return new Promise((resolve) =>
    execFile(
      cmd,
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code:
            err !== null ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
};
const git: Helpers["git"] = async (cwd, ...args) => {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/**
 * v3 git/trees as the Worker wrote it before the engine did (gateway treeAt up to d84ed77): the
 * engine's walk (a stack of trees, every entry counted, stop at 100,000 and say truncated), sorted
 * by path bytes when recursive, mapped with URLs under `api` and JSON.stringify'd. Each tree's
 * entries come from `git ls-tree -z -l`, so this is git's reading, not the engine's.
 */
async function oldTreeBody(
  cwd: string,
  rev: string,
  recursive: boolean,
  api: string,
  cap = 100_000,
) {
  const root = await git(cwd, "rev-parse", `${rev}^{tree}`);
  const out: {
    path: string;
    mode: string;
    type: string;
    oid: string;
    size: number | null;
  }[] = [];
  let truncated = false;
  const stack: [string, string][] = [["", root]];
  walk: while (stack.length > 0) {
    const [dir, tid] = stack.pop()!;
    const r = await new Promise<string>((res, rej) =>
      execFile(
        "git",
        ["ls-tree", "-z", "-l", tid],
        { cwd, maxBuffer: 1 << 28 },
        (e, so) => (e !== null ? rej(e) : res(so)),
      ),
    );
    for (const line of r.split("\0").filter(Boolean)) {
      const [meta, name] = [
        line.slice(0, line.indexOf("\t")),
        line.slice(line.indexOf("\t") + 1),
      ];
      const [mode, type, oid, size] = meta.split(/ +/) as [
        string,
        string,
        string,
        string,
      ];
      const path = dir !== "" ? `${dir}/${name}` : name;
      if (recursive && type === "tree") stack.push([path, oid]);
      out.push({
        path,
        mode,
        type,
        oid,
        size: size === "-" ? null : Number(size),
      });
      if (out.length >= cap) {
        truncated = true;
        break walk;
      }
    }
  }
  if (recursive)
    out.sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    );
  return JSON.stringify({
    sha: root,
    url: `${api}/git/trees/${root}`,
    tree: out.map((e) => ({
      path: e.path,
      mode: e.mode,
      type: e.type,
      sha: e.oid,
      ...(e.type === "blob"
        ? { size: e.size ?? 0, url: `${api}/git/blobs/${e.oid}` }
        : e.type === "tree"
          ? { url: `${api}/git/trees/${e.oid}` }
          : {}),
    })),
    truncated,
  });
}

const call: Call = async <T>(
  method: string,
  path: string,
  { auth = `Bearer ${TOKEN}`, body, raw, headers = {} }: CallOpts = {},
): Promise<Resp<T>> => {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(auth !== null && auth !== "" ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body:
      raw !== undefined
        ? raw
        : body !== undefined
          ? JSON.stringify(body)
          : null,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const sent = new Headers(headers);
  record(
    method,
    path,
    res.headers,
    res.status,
    sent.has("if-none-match") || sent.has("if-modified-since"),
  ); // collab's subrequest audit (tests/api/audit.ts)
  // The body is the shape the caller names (T): an API test's statement of what it reads.
  return { status: res.status, json: json as T, text, headers: res.headers };
};
const ok: Ok = async <T>(
  method: string,
  path: string,
  opts?: CallOpts,
): Promise<T> => {
  const r = await call<T>(method, path, opts);
  if (r.status >= 300)
    throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
  return r.json;
};
// Cross-repository views (/api/events, /api/repos, /api/pulls) read the index, which queues
// feed after the write returns: poll until it has caught up (MODEL.md §5; lag is reported).
const lags: Record<string, number[]> = {};
const until: Helpers["until"] = async (f, okf, what = "index", ms = 15_000) => {
  const t = Date.now();
  for (;;) {
    const v = await f();
    if (okf(v)) {
      (lags[what] ??= []).push(Date.now() - t);
      return v;
    }
    if (Date.now() - t > ms)
      throw new Error(
        `${what}: not caught up after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 300)}`,
      );
    await new Promise((r) => setTimeout(r, 25));
  }
};
const basic: Helpers["basic"] = (a) => `Basic ${btoa(`${a.name}:${a.token}`)}`;
const bearer: Helpers["bearer"] = (a) => `Bearer ${a.token}`;
const remote: Helpers["remote"] = (repo, a) =>
  `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${repo}.git`;

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  // The fake runner leaves most dispatches without a completed run, so one repository passes 20 in
  // flight; CI's limit on that is apps/gateway/test/ci-inflight.test.ts's to check, not this run's.
  const child = spawn(process.execPath, oldGateway(), {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      HOOK_BACKOFF: "1,1,1,1,1",
      // Notifications without settling: these tests read them right after acting (slots: apps/gateway/test/slots.test.ts).
      GITHOST_NOTIFY_SETTLE: "0",
      GITHOST_AUDIT: "1",
      // Webhook receivers at r<port>.receiver.test (scripts/serve.ts testReceivers).
      GITHOST_TEST_RECEIVERS: "1",
      // The connector's tests serve their client document and redirect on loopback (tests/api/oauth.ts).
      OAUTH_CIMD_ALLOW_LOOPBACK: "1",
      CI_MAX_INFLIGHT_DISPATCHES: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serverPid = child.pid!;
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    // The scratch directory goes when the run ends, so the log's tail travels in the error.
    child.on("exit", (c) =>
      log.end(() =>
        reject(
          new Error(
            `serve exited ${c}:\n${readFileSync(join(tmp, "serve.log"), "utf8").split("\n").slice(-40).join("\n")}`,
          ),
        ),
      ),
    );
  });
  return child;
}

async function main() {
  // CI: a fake runner at RUNNER_URL (serve passes it to the gateway); ci.ts plays its side.
  const runner = await startFakeRunner();
  process.env.RUNNER_URL = runner.url;
  process.env.INTERNAL_SECRET = runner.secret;
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `api${Date.now().toString(36)}`;
  // Every principal the parts make is lifted past the rate limits (tests/api/unthrottle.ts): the
  // parts write in bulk through these few accounts. The defaults are tests/api/limits.ts's.
  const mk: Helpers["mk"] = async (name, kind = "agent", admin = false) => {
    const p = await ok<Principal>("POST", "/api/principals", {
      body: { name: `${name}-${R}`, kind, admin },
    });
    await unthrottle(call, p.name);
    return p;
  };
  const alice = await mk("alice"); // writer, unscoped
  const bob = await mk("bob"); // writer scoped to refs/heads/bob/**
  const rita = await mk("rita"); // reader
  const olga = await mk("olga"); // outsider
  const hana = await mk("hana", "user", true); // admin human
  await ok("POST", "/api/repos", {
    body: {
      name: R,
      writers: [alice.name, { name: bob.name, refs: ["refs/heads/bob/**"] }],
      readers: [rita.name],
      protected: ["main"],
    },
  });
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  const c1 = await git(work, "rev-parse", "HEAD");

  // ---- part "core": the review flow on repository R (its checks build on each other) ----
  if (part("core")) {
    await check("protected branch refuses a direct push", async () => {
      const r = await sh("git", ["push", remote(R, alice), "main"], work);
      expect(
        r.code !== 0 && /protected/.test(r.stderr),
        `expected refusal, got ${r.code} ${r.stderr}`,
      );
    });
    if (server !== null && process.env.GITHOST_DEV_CLOCK !== "1")
      await check(
        "the dev hooks (demo clock, R2 listing) are off unless serve was asked for them",
        async () => {
          const r = await call("PUT", "/api/dev/clock", {
            body: { at: "2020-01-01T00:00:00Z" },
          });
          expect(r.status === 404, `PUT /api/dev/clock: ${r.status} ${r.text}`);
          const l = await call("GET", "/api/dev/r2?prefix=ci/");
          expect(l.status === 404, `GET /api/dev/r2: ${l.status} ${l.text}`);
        },
      );
    let rid: number;
    await check(
      "push to refs/for/main opens a pull request, says so, and creates no ref clients see",
      async () => {
        const pushed = await sh(
          "git",
          ["push", "-o", "title=Add a", remote(R, alice), "HEAD:refs/for/main"],
          work,
        );
        eq(pushed.code, 0, `push: ${pushed.stderr}`);
        const pulls = await ok<Pull[]>("GET", `/api/repos/${R}/pulls`, {
          auth: bearer(rita),
        });
        eq(pulls.length, 1, "pulls");
        const pull = must(pulls[0], "the pull request");
        rid = pull.number;
        eq(
          [pull.title, pull.review_state, pull.head.sha, pull.user.login],
          ["Add a", "open", c1, alice.name],
          "pull request",
        );
        const refs = await ok<Ref[]>("GET", `/api/repos/${R}/refs`, {
          auth: basic(alice),
        });
        eq(
          refs.map((r) => r.name),
          [],
          "refs",
        );
        expect(
          new RegExp(
            `remote: Opened pull request #${rid} \\(refs/for/main\\): \\S+/pull/${rid}\\s`,
          ).test(pushed.stderr),
          `push output: ${pushed.stderr}`,
        );
        const ls = await git(work, "ls-remote", remote(R, alice));
        expect(
          ls.includes(`refs/pull/${rid}/head`) && !ls.includes("refs/reviews/"),
          `ls-remote: ${ls}`,
        );
        // The ref log as the API shows it: the pull request's head under its client name.
        const l = must(
          (
            await ok<LogRow[]>("GET", `/api/repos/${R}/log?limit=1`, {
              auth: bearer(rita),
            })
          )[0],
          "log row",
        );
        eq(
          [l.ref, l.reason, l.pull_request],
          [`refs/pull/${rid}/head`, "pull_request", rid],
          "log row",
        );
        const again = await sh(
          "git",
          ["push", "-o", "title=Add a", remote(R, alice), "HEAD:refs/for/main"],
          work,
        );
        expect(
          again.code === 0 &&
            new RegExp(`remote: Updated pull request #${rid} `).test(
              again.stderr,
            ),
          `re-push: ${again.stderr}`,
        );
      },
    );
    await check(
      "/api/pulls names the pull request index; the removed /api/reviews and /api/repos/:repo/reviews answer 404",
      async () => {
        const page = await until(
          () =>
            ok<PullsPage>("GET", `/api/pulls?state=open&repo=${R}`, {
              auth: bearer(rita),
            }),
          (p) => p.pulls.length === 1,
        );
        const listed = must(page.pulls[0], "pulls page row");
        eq(
          [listed.id, listed.source, "reviews" in page],
          [rid, `refs/pull/${rid}/head`, false],
          "pulls page",
        );
        expect(
          !(
            await call("GET", `/api/pulls?repo=${R}`, { auth: bearer(rita) })
          ).headers.has("deprecation"),
          "/api/pulls is not deprecated",
        );
        // Removed in v0.3.0 (CHANGELOG): gone, not deprecated, for readers and writers alike. Asked with
        // fetch, not call(): these aren't routes, so collab's subrequest audit (audit.ts) shouldn't count them.
        const gone: [string, string, unknown?][] = [
          ["GET", `/api/reviews?state=open&repo=${R}`],
          ["GET", `/api/repos/${R}/reviews`],
          ["GET", `/api/repos/${R}/reviews?state=open`],
          ["GET", `/api/repos/${R}/reviews/${rid}`],
          ["GET", `/api/repos/${R}/reviews/999999`],
          ["POST", `/api/repos/${R}/reviews`, { head: c1, target: "main" }],
          ["PATCH", `/api/repos/${R}/reviews/${rid}`, { title: "x" }],
          ["POST", `/api/repos/${R}/reviews/${rid}/comments`, { body: "x" }],
          [
            "POST",
            `/api/repos/${R}/reviews/${rid}/verdicts`,
            { verdict: "approve" },
          ],
          ["POST", `/api/repos/${R}/reviews/${rid}/merge`, {}],
        ];
        for (const [method, path, body] of gone)
          for (const who of [rita, alice]) {
            const r = await fetch(BASE + path, {
              method,
              headers: {
                authorization: bearer(who),
                ...(body !== undefined
                  ? { "content-type": "application/json" }
                  : {}),
              },
              body: body !== undefined ? JSON.stringify(body) : null,
            });
            const text = await r.text();
            expect(
              r.status === 404 && !r.headers.has("deprecation"),
              `${method} ${path} as ${who.name}: ${r.status} ${r.headers.get("deprecation")} ${text.slice(0, 200)}`,
            );
          }
      },
    );
    await check(
      "a push carries at most 20 refs/for refs: 20 open 20 pull requests in a fixed number of subrequests; 21 are refused whole",
      async () => {
        const F = `${R}-rf`;
        await ok("POST", "/api/repos", {
          body: { name: F, writers: [alice.name], readers: [rita.name] },
        });
        const w = join(tmp, "refs-for-many");
        await git(tmp, "init", "-q", "-b", "main", w);
        writeFileSync(join(w, "f.txt"), "0\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "base");
        await git(w, "push", "-q", remote(F, alice), "main");
        const specs: string[] = [];
        for (let i = 1; i <= 21; i++) {
          writeFileSync(join(w, "f.txt"), `${i}\n`);
          await git(w, "commit", "-qam", `rf change ${i}`);
          specs.push(
            `${await git(w, "rev-parse", "HEAD")}:refs/for/main%topic=rf${i}`,
          );
        }
        const pulls = () =>
          ok<{ title: string }[]>(
            "GET",
            `/api/repos/${F}/pulls?state=all&per_page=100`,
            { auth: bearer(rita) },
          );
        const over = await sh("git", ["push", remote(F, alice), ...specs], w);
        expect(
          over.code !== 0 &&
            /this host accepts at most 20 refs\/for refs in one push/.test(
              over.stderr,
            ),
          `21 refs/for refs: ${over.stderr}`,
        );
        eq((await pulls()).length, 0, "nothing opened by the refused push");
        // GIT_CURL_VERBOSE shows the receive-pack response's headers: its subrequest count.
        const r = await sh(
          "env",
          [
            "GIT_CURL_VERBOSE=1",
            "git",
            "push",
            remote(F, alice),
            ...specs.slice(0, 20),
          ],
          w,
        );
        eq(r.code, 0, `20 refs/for refs: ${r.stderr.slice(-400)}`);
        const counts = [
          ...r.stderr.matchAll(/x-githost-subrequests: (\d+)/gi),
        ].map((m) => Number(m[1]));
        const n = counts.at(-1);
        expect(
          n! > 0 && n! <= 12,
          `receive-pack with 20 refs/for refs: ${n} subrequests (${counts.join(",")})`,
        );
        const got = await pulls();
        eq(got.length, 20, "20 pull requests");
        eq(
          got.map((x) => x.title).sort(),
          Array.from({ length: 20 }, (_, i) => `rf change ${i + 1}`).sort(),
          "titles from the commit subjects",
        );
      },
    );
    await check(
      "author cannot approve; reader cannot; scoped writer cannot judge main",
      async () => {
        // GitHub's answers: the author's own review is unprocessable (422); the others aren't permitted.
        for (const [a, want] of [
          [alice, 422],
          [rita, 403],
          [bob, 403],
        ] as const) {
          const r = await call("POST", `/api/repos/${R}/pulls/${rid}/reviews`, {
            auth: bearer(a),
            body: { event: "APPROVE" },
          });
          eq(r.status, want, `${a.name} approves: ${r.text.slice(0, 200)}`);
        }
        const rc = await call("POST", `/api/repos/${R}/pulls/${rid}/reviews`, {
          auth: bearer(bob),
          body: { event: "REQUEST_CHANGES", body: "no" },
        });
        eq(rc.status, 403, "scoped writer requests changes");
        eq(
          (
            await ok<Review[]>("GET", `/api/repos/${R}/pulls/${rid}/reviews`, {
              auth: bearer(rita),
            })
          ).length,
          0,
          "no review recorded",
        );
      },
    );
    await check("reader comments; feed shows it to the author", async () => {
      await ok("POST", `/api/repos/${R}/pulls/${rid}/comments`, {
        auth: bearer(rita),
        body: {
          body: "please add b",
          path: "a.txt",
          line: 2,
          side: "RIGHT",
          commit_id: c1,
        },
      });
      const f = await until(
        () =>
          ok<Feed>("GET", `/api/events?types=pull_request_review_comment`, {
            auth: bearer(alice),
          }),
        (f) => f.events.some((x) => x.repo === R),
      );
      const e = f.events.find((x) => x.repo === R);
      expect(
        e !== undefined &&
          e.body === "please add b" &&
          e.agent === rita.name &&
          e.number === rid,
        `event ${JSON.stringify(f)}`,
      );
    });
    let sess: string;
    await check("human signs in with a session cookie", async () => {
      const s = await ok<{ session: string }>("POST", "/api/session", {
        auth: null,
        body: { name: hana.name, token: hana.token },
      });
      sess = s.session;
      expect(
        /githost_session=/.test(
          (
            await call("POST", "/api/session", {
              auth: null,
              body: { name: hana.name, token: hana.token },
            })
          ).headers.get("set-cookie")!,
        ),
        "cookie",
      );
      eq(
        (
          await ok<{ kind: string }>("GET", "/api/me", {
            auth: null,
            headers: { cookie: `githost_session=${sess}` },
          })
        ).kind,
        "user",
        "me",
      );
      const csrf = await call(
        "POST",
        `/api/repos/${R}/issues/${rid}/comments`,
        {
          auth: null,
          headers: {
            cookie: `githost_session=${sess}`,
            origin: "http://evil.example",
          },
          body: { body: "x" },
        },
      );
      eq(csrf.status, 403, "cross-site cookie post");
      // GraphQL's mutations get the same check (not only the cookie's SameSite).
      const gqlCsrf = await call("POST", "/api/graphql", {
        auth: null,
        headers: {
          cookie: `githost_session=${sess}`,
          origin: "http://evil.example",
        },
        body: {
          query:
            "mutation RepositoryCreate($input: CreateRepositoryInput!) { createRepository(input: $input) { repository { name } } }",
          variables: {
            input: { name: `csrf-${R}`, visibility: "PRIVATE" },
          },
        },
      });
      eq(
        gqlCsrf.status,
        403,
        `cross-site cookie GraphQL mutation: ${gqlCsrf.text.slice(0, 200)}`,
      );
    });
    await check(
      "human approves and merges (fast-forward), attributed to them",
      async () => {
        const h = { cookie: `githost_session=${sess}` };
        // main is protected (the migrated rule: one approval of the head, and the merger an approver),
        // so an unapproved merge is blocked, even for an admin.
        const early = await call<MergeBody>(
          "PUT",
          `/api/repos/${R}/pulls/${rid}/merge`,
          { auth: null, headers: h, body: {} },
        );
        eq(
          [
            early.status,
            (early.json.merge_blockers ?? []).some(
              (b) => b.rule === "required_pull_request_reviews",
            ),
          ],
          [405, true],
          `unapproved merge: ${early.text.slice(0, 300)}`,
        );
        await ok("POST", `/api/repos/${R}/pulls/${rid}/reviews`, {
          auth: null,
          headers: h,
          body: { event: "APPROVE" },
        });
        const m = await ok<MergeBody>(
          "PUT",
          `/api/repos/${R}/pulls/${rid}/merge`,
          { auth: null, headers: h, body: {} },
        );
        eq(
          [m.merged, m.merge_method, m.sha],
          [true, "fast-forward", c1],
          "merge",
        );
        const pr = await ok<Pull>("GET", `/api/repos/${R}/pulls/${rid}`, {
          auth: bearer(rita),
        });
        eq(
          [
            pr.review_state,
            pr.merged,
            pr.merge_commit_sha,
            pr.merged_by?.login,
          ],
          ["merged", true, c1, hana.name],
          "merged pull request",
        );
        const log = await ok<LogRow[]>("GET", `/acceptance/repos/${R}/log`);
        const last = must(log.at(-1), "the log's last row");
        eq(
          [last.agent, last.ref, last.new],
          [hana.name, "refs/heads/main", c1],
          "log",
        );
      },
    );
    await check(
      "scoped writer: own namespace ok, elsewhere refused",
      async () => {
        const r1 = await sh(
          "git",
          ["push", remote(R, bob), "HEAD:refs/heads/bob/x"],
          work,
        );
        eq(r1.code, 0, `bob/x ${r1.stderr}`);
        const r2 = await sh(
          "git",
          ["push", remote(R, bob), "HEAD:refs/heads/other"],
          work,
        );
        expect(
          r2.code !== 0 && /not permitted/.test(r2.stderr),
          `other: ${r2.stderr}`,
        );
      },
    );
    await check(
      "the UI's can() fields: permissions on the repo, viewerCanPush per ref",
      async () => {
        const perms = async (a: Principal) =>
          (await ok<Perms>("GET", `/api/repos/${R}`, { auth: bearer(a) }))
            .permissions;
        eq(
          await perms(alice),
          {
            admin: false,
            maintain: false,
            push: true,
            triage: true,
            pull: true,
          },
          "writer",
        );
        eq(
          await perms(rita),
          {
            admin: false,
            maintain: false,
            push: false,
            triage: false,
            pull: true,
          },
          "reader",
        );
        eq((await perms(hana)).admin, true, "admin");
        const canPush = async (a: Principal) =>
          Object.fromEntries(
            (
              await ok<Ref[]>("GET", `/api/repos/${R}/refs`, {
                auth: bearer(a),
              })
            )
              .filter((r) => r.name.startsWith("refs/heads/"))
              .map((r) => [r.name, r.viewerCanPush]),
          );
        eq(
          await canPush(bob),
          { "refs/heads/bob/x": true, "refs/heads/main": false },
          "scoped writer",
        );
        eq(
          await canPush(alice),
          { "refs/heads/bob/x": true, "refs/heads/main": false },
          "writer (main is protected)",
        );
        eq(
          await canPush(rita),
          { "refs/heads/bob/x": false, "refs/heads/main": false },
          "reader",
        );
      },
    );
    await check("outsider sees nothing", async () => {
      eq(
        (await call("GET", `/api/repos/${R}`, { auth: bearer(olga) })).status,
        404,
        "repo",
      );
      eq(
        (await ok<unknown[]>("GET", `/api/repos`, { auth: bearer(olga) }))
          .length,
        0,
        "list",
      );
      eq(
        (await ok<Feed>("GET", `/api/events?repo=${R}`, { auth: bearer(olga) }))
          .events.length,
        0,
        "events",
      );
    });
    await check("read API: tree, blob, raw, commits, compare", async () => {
      const t = await ok<{
        entries: { name: string; type: string; size: number }[];
      }>("GET", `/api/repos/${R}/tree?ref=main`, { auth: bearer(rita) });
      eq(
        t.entries.map((e) => [e.name, e.type, e.size]),
        [["a.txt", "blob", 14]],
        "tree",
      );
      const b = await ok<{ content: string; binary: boolean; oid: string }>(
        "GET",
        `/api/repos/${R}/blob?ref=main&path=a.txt`,
        { auth: bearer(rita) },
      );
      eq([b.content, b.binary], ["one\ntwo\nthree\n", false], "blob");
      const raw = await call(
        "GET",
        `/api/repos/${R}/raw?ref=${c1}&path=a.txt`,
        { auth: bearer(rita) },
      );
      eq(raw.text, "one\ntwo\nthree\n", "raw");
      const cs = await ok<{ oid: string; pushedBy?: { agent: string } }[]>(
        "GET",
        `/api/repos/${R}/commits?ref=main`,
        { auth: bearer(rita) },
      );
      const c0 = must(cs[0], "the commit");
      eq(
        [cs.length, c0.oid, c0.pushedBy?.agent],
        [1, c1, alice.name],
        "commits",
      );
      // The file list's last commits (tree/commits): each row's, given once, attributed.
      const tc = await ok<{
        entries: Record<string, string>;
        commits: Record<string, { pushedBy: { agent: string } | null }>;
        complete: boolean;
        before: number | null;
      }>("GET", `/api/repos/${R}/tree/commits?ref=main`, {
        auth: bearer(rita),
      });
      eq(
        [tc.entries, tc.complete, tc.before, tc.commits[c1]?.pushedBy?.agent],
        [{ "a.txt": c1 }, true, null, alice.name],
        "tree/commits",
      );
      const c = await ok<{
        files: { path: string; status: string; additions: number }[];
      }>("GET", `/api/repos/${R}/commits/${c1}`, { auth: bearer(rita) });
      const f0 = must(c.files[0], "the commit's file");
      eq(
        [f0.path, f0.status, f0.additions],
        ["a.txt", "added", 3],
        "commit diff",
      );
      eq(
        (
          await call("GET", `/api/repos/${R}/blob?ref=main&path=nope`, {
            auth: bearer(rita),
          })
        ).status,
        404,
        "missing file",
      );
      const h = await ok<{
        oid: string;
        language: string | null;
        lines: unknown;
      }>("GET", `/api/repos/${R}/highlight?ref=main&path=a.txt`, {
        auth: bearer(rita),
      });
      eq(
        [h.oid, h.language, h.lines],
        [b.oid, null, null],
        "plain text isn't highlighted",
      );
      eq(
        (
          await call("GET", `/api/repos/${R}/highlight?ref=main&path=a.txt`, {
            auth: bearer(olga),
          })
        ).status,
        404,
        "outsider highlight",
      );
    });
    // Diverge: main gets a change on line 1 (via review), a second review edits line 3 → clean merge.
    const other = join(tmp, "o");
    await git(tmp, "clone", "-q", remote(R, alice), other);
    await check("diverged review merges with a merge commit", async () => {
      writeFileSync(join(work, "a.txt"), "ONE\ntwo\nthree\n");
      await git(work, "commit", "-qam", "upper one");
      await git(
        work,
        "push",
        "-q",
        "-o",
        "topic=t1",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      writeFileSync(join(other, "a.txt"), "one\ntwo\nTHREE\n");
      writeFileSync(join(other, "b.txt"), "new\n");
      await git(other, "add", ".");
      await git(other, "commit", "-qm", "upper three");
      await git(
        other,
        "push",
        "-q",
        "-o",
        "topic=t2",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const open = await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
        auth: bearer(alice),
      });
      eq(open.length, 2, "two open pull requests");
      for (const r of open.sort((x, y) => x.number - y.number)) {
        await ok("POST", `/api/repos/${R}/pulls/${r.number}/reviews`, {
          body: { event: "APPROVE" },
        });
        const m = await ok<MergeBody>(
          "PUT",
          `/api/repos/${R}/pulls/${r.number}/merge`,
          { body: { merge_method: "merge" } },
        );
        eq([m.merged, m.merge_method], [true, "merge"], `merge #${r.number}`);
        eq(
          (
            await ok<Pull>("GET", `/api/repos/${R}/pulls/${r.number}`, {
              auth: bearer(alice),
            })
          ).review_state,
          "merged",
          `#${r.number} merged`,
        );
      }
      await git(other, "pull", "-q", "--no-rebase", remote(R, alice), "main");
      eq(
        await git(other, "show", "HEAD:a.txt"),
        "ONE\ntwo\nTHREE",
        "merged content",
      );
      eq(
        (await git(other, "log", "-1", "--format=%an %P")).split(" ").length,
        3,
        "merge commit with two parents",
      );
    });
    await check("conflicting review reports conflicts", async () => {
      writeFileSync(join(work, "a.txt"), "ONE\ntwo\ntres\n");
      await git(work, "commit", "-qam", "conflict");
      await git(
        work,
        "push",
        "-q",
        "-o",
        "topic=t3",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const open = await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
        auth: bearer(alice),
      });
      const id = must(open[0], "the open pull request").number;
      const detail = await ok<Pull>("GET", `/api/repos/${R}/pulls/${id}`, {
        auth: bearer(alice),
      });
      eq(
        [detail.mergeable, detail.mergeable_state, detail.conflicts],
        [false, "dirty", ["a.txt"]],
        "mergeable",
      );
      await ok("POST", `/api/repos/${R}/pulls/${id}/reviews`, {
        body: { event: "APPROVE" },
      });
      const m = await call<MergeBody>(
        "PUT",
        `/api/repos/${R}/pulls/${id}/merge`,
        { body: {} },
      );
      // Refused as not mergeable: the gate's conflict blocker (it names the files), or the engine's conflicts.
      const named =
        m.json.conflicts ??
        (m.json.merge_blockers ?? [])
          .filter((b) => b.rule === "conflict")
          .map((b) => b.hint);
      expect(
        m.status === 405 && JSON.stringify(named).includes("a.txt"),
        `merge conflict: ${m.status} ${m.text.slice(0, 300)}`,
      );
    });
    await check("re-push updates the review and resets approval", async () => {
      await git(work, "fetch", "-q", remote(R, alice), "main");
      await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
      writeFileSync(join(work, "a.txt"), "ONE\ntwo\nTHREE\nfour\n");
      await git(work, "commit", "-qam", "resolved");
      await git(
        work,
        "push",
        "-q",
        "-o",
        "topic=t3",
        remote(R, alice),
        "HEAD:refs/for/main",
      );
      const open = await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
        auth: bearer(alice),
      });
      const o0 = must(open[0], "the open pull request");
      eq(
        [open.length, o0.revision, o0.review_state],
        [1, 2, "open"],
        "updated pull request",
      );
      const rs = await ok<Review[]>(
        "GET",
        `/api/repos/${R}/pulls/${o0.number}/reviews`,
        { auth: bearer(alice) },
      );
      eq(
        rs.map((r) => r.state),
        ["DISMISSED"],
        "the earlier approval dismissed",
      );
    });
    await check("events: cursor pagination and long-poll", async () => {
      const want = [
        "ref.updated",
        "pull_request",
        "pull_request_review",
        "pull_request_review_comment",
      ];
      const all = await until(
        () =>
          ok<Feed>("GET", `/api/repos/${R}/events?limit=1000`, {
            auth: bearer(rita),
          }),
        (a) => want.every((t) => a.events.some((e) => e.type === t)),
      );
      const types = new Set(all.events.map((e) => e.type));
      for (const t of want) expect(types.has(t), `missing ${t}`);
      // One act, one event: the deprecated review.* aliases are gone, even when named, and no
      // ref.updated for a pull request's internal head ref.
      expect(
        ![...types].some((t) => t.startsWith("review.")),
        `review.* unasked: ${[...types].join(",")}`,
      );
      expect(
        !all.events.some(
          (e) => e.type === "ref.updated" && /^refs\/reviews\//.test(e.ref),
        ),
        "ref.updated on refs/reviews",
      );
      const alias = [
        "review.opened",
        "review.updated",
        "review.commented",
        "review.verdict",
        "review.merged",
      ];
      const named = await ok<Feed>(
        "GET",
        `/api/repos/${R}/events?limit=1000&types=${alias.join(",")}`,
        { auth: bearer(rita) },
      );
      eq(named.events.length, 0, "review.* named");
      const page = await ok<Feed>("GET", `/api/repos/${R}/events?limit=2`, {
        auth: bearer(rita),
      });
      const next = await ok<Feed>(
        "GET",
        `/api/repos/${R}/events?limit=2&after=${page.cursor}`,
        { auth: bearer(rita) },
      );
      eq(
        must(next.events[0], "page 2's first event").id,
        must(all.events[2], "the third event").id,
        "page 2",
      );
      const t0 = Date.now();
      const waiting = ok<Feed>(
        "GET",
        `/api/events?after=${all.cursor}&wait=10`,
        { auth: bearer(rita) },
      );
      await new Promise((r) => setTimeout(r, 500));
      await ok(
        "POST",
        `/api/repos/${R}/issues/${all.events.find((e) => e.type === "pull_request")!.number}/comments`,
        { auth: bearer(alice), body: { body: "ping" } },
      );
      const w = await waiting;
      expect(
        w.events.length >= 1 &&
          w.events[0]?.body === "ping" &&
          Date.now() - t0 < 9000,
        `long-poll ${JSON.stringify(w)}`,
      );
      const act = await ok<Feed>("GET", `/api/agents/${rita.name}/activity`, {
        auth: bearer(alice),
      });
      expect(
        act.events.length > 0 && act.events.every((e) => e.agent === rita.name),
        "activity",
      );
    });
    await check(
      "webhooks: ping, signed push, 5xx retried with the same delivery id, log, redeliver",
      async () => {
        // A loopback receiver: answers 500 to the first push, 200 to everything else.
        const got: Hit[] = [];
        let failed = false;
        const srv = createServer((req, res) => {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            const fail = req.headers["x-github-event"] === "push" && !failed;
            if (fail) failed = true;
            got.push({ headers: req.headers, body, status: fail ? 500 : 200 });
            res.writeHead(fail ? 500 : 200, { "content-type": "text/plain" });
            res.end(fail ? "try later" : "ok");
          });
        });
        await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
        try {
          // Reached through scripts/serve.ts testReceivers: delivery refuses loopback.
          const url = `http://r${(srv.address() as AddressInfo).port}.receiver.test/hook`;
          const H = `/api/v3/repos/acceptance/${R}/hooks`;
          eq(
            (await call("GET", H, { auth: bearer(rita) })).status,
            404,
            "reader can't see hooks",
          );
          // Hooks need admin on the repository (can("hooks:admin")), as on GitHub; alice is its writer.
          const wst = (
            await call("POST", H, {
              auth: bearer(alice),
              body: { name: "web", config: { url } },
            })
          ).status;
          expect(wst === 403 || wst === 404, `writer can't add hooks: ${wst}`);
          await ok("PUT", `/api/repos/${R}/grants/${alice.name}`, {
            body: { role: "admin" },
          });
          const hook = await ok<{ id: number }>("POST", H, {
            auth: bearer(alice),
            body: {
              name: "web",
              events: ["push"],
              config: { url, content_type: "json", secret: "hush" },
            },
          });
          const sig = (b: string) =>
            "sha256=" + createHmac("sha256", "hush").update(b).digest("hex");
          const waitFor = (f: (g: Hit) => boolean, what: string) =>
            until(
              async () => got.filter(f),
              (xs) => xs.length > 0,
              what,
            );
          const ping = must(
            (
              await waitFor(
                (g) => g.headers["x-github-event"] === "ping",
                "ping delivery",
              )
            )[0],
            "ping delivery",
          );
          eq(
            [
              ping.headers["x-hub-signature-256"],
              (JSON.parse(ping.body) as { hook_id: number }).hook_id,
            ],
            [sig(ping.body), hook.id],
            "ping",
          );
          const t0 = Date.now();
          await git(
            work,
            "push",
            "-q",
            remote(R, alice),
            "HEAD:refs/heads/hooked",
          );
          const pushes = await until(
            async () =>
              got.filter((g) => g.headers["x-github-event"] === "push"),
            (xs) => xs.length >= 2,
            "push retried",
          );
          const first = must(pushes[0], "first push delivery");
          const second = must(pushes[1], "second push delivery");
          const p = JSON.parse(second.body) as PushPayload;
          eq(
            [
              first.status,
              second.status,
              first.headers["x-github-delivery"] ===
                second.headers["x-github-delivery"],
            ],
            [500, 200, true],
            "retried with the same id",
          );
          eq(
            [
              p.ref,
              p.created,
              p.sender.login,
              p.repository.full_name,
              second.headers["x-hub-signature-256"],
            ],
            [
              "refs/heads/hooked",
              true,
              alice.name,
              `acceptance/${R}`,
              sig(second.body),
            ],
            "push payload",
          );
          eq(
            new URL(p.repository.html_url).pathname,
            `/acceptance/${R}`,
            "repository.html_url is GitHub's /<owner>/<name>",
          );
          console.log(
            `INFO webhook: push to first delivery ${Date.now() - t0} ms (incl. 1 s retry)`,
          );
          // The receiver answers before the attempt is recorded: poll the log until it has it.
          const log = await until(
            () =>
              ok<Delivery[]>("GET", `${H}/${hook.id}/deliveries`, {
                auth: bearer(alice),
              }),
            (l) => l.length >= 3,
            "delivery logged",
          );
          eq(
            log.slice(0, 3).map((d) => [d.event, d.status_code]),
            [
              ["push", 200],
              ["push", 500],
              ["ping", 200],
            ],
            "delivery log",
          );
          const delivered = must(log[0], "the latest delivery");
          await ok(
            "POST",
            `${H}/${hook.id}/deliveries/${delivered.id}/attempts`,
            { auth: bearer(alice) },
          );
          await until(
            async () =>
              got.filter((g) => g.headers["x-github-event"] === "push"),
            (xs) => xs.length >= 3,
            "redelivery",
          );
          const again = await until(
            () =>
              ok<Delivery[]>("GET", `${H}/${hook.id}/deliveries`, {
                auth: bearer(alice),
              }),
            (l) => must(l[0], "the latest delivery").redelivery === true,
            "redelivery logged",
          );
          const redelivered = must(again[0], "the redelivery");
          eq(
            [redelivered.guid, redelivered.status_code],
            [delivered.guid, 200],
            "redelivered",
          );
        } finally {
          srv.close();
          await call("PUT", `/api/repos/${R}/grants/${alice.name}`, {
            body: { role: "write" },
          });
        }
      },
    );
    await check(
      "notifications: the review author's inbox has the reader's comment; mark read",
      async () => {
        const list = await until(
          () =>
            ok<Thread[]>("GET", "/api/v3/notifications", {
              auth: bearer(alice),
            }),
          (l) => l.some((t) => t.repository.full_name === `acceptance/${R}`),
          "inbox",
        );
        const t = list.find(
          (t) => t.repository.full_name === `acceptance/${R}`,
        )!;
        eq(
          [["author", "comment"].includes(t.reason), t.unread, t.subject.type],
          [true, true, "PullRequest"],
          `thread (reason ${t.reason})`,
        );
        const n = (
          await ok<{ unread: number }>("GET", "/api/v3/notifications/count", {
            auth: bearer(alice),
          })
        ).unread;
        expect(n >= 1, `count ${n}`);
        eq(
          (
            await call("PATCH", `/api/v3/notifications/threads/${t.id}`, {
              auth: bearer(alice),
            })
          ).status,
          205,
          "mark read",
        );
        eq(
          (
            await ok<{ unread: number }>("GET", "/api/v3/notifications/count", {
              auth: bearer(alice),
            })
          ).unread,
          n - 1,
          "count after read",
        );
      },
    );
    await check("repos and agents listings", async () => {
      const rs = await until(
        () =>
          ok<{ name: string; role: string; defaultBranch: string }[]>(
            "GET",
            "/api/repos",
            { auth: bearer(bob) },
          ),
        (rs) => rs[0]?.defaultBranch === "refs/heads/main",
      );
      const r0 = must(rs[0], "the repo");
      eq(
        [r0.name, r0.role, r0.defaultBranch],
        [R, "writer", "refs/heads/main"],
        "repos",
      );
      const ags = await ok<{ name: string }[]>("GET", "/api/agents", {
        auth: bearer(rita),
      });
      for (const a of [alice, bob, rita])
        expect(
          ags.some((x) => x.name === a.name),
          `agents has ${a.name}`,
        );
      expect(!ags.some((x) => x.name === olga.name), "outsider hidden");
    });
    // Merge methods. The t3 review (revision 2) is open on top of main: squash it; then rebase a
    // two-commit review over a main that moved.
    const mergeAs = async (id: number, body: object) => {
      await ok("POST", `/api/repos/${R}/pulls/${id}/reviews`, {
        body: { event: "APPROVE" },
      });
      const r = await call<MergeBody>(
        "PUT",
        `/api/repos/${R}/pulls/${id}/merge`,
        { body },
      );
      expect(
        r.status === 200,
        `merge ${JSON.stringify(body)} → ${r.status} ${r.text}`,
      );
      expect(
        Number(r.headers.get("x-githost-subrequests")) <= 16,
        `merge: ${r.headers.get("x-githost-subrequests")} subrequests`,
      );
      return r.json;
    };
    const mainTip = async () =>
      (
        await ok<Ref[]>("GET", `/api/repos/${R}/refs`, { auth: bearer(rita) })
      ).find((r) => r.name === "refs/heads/main")!.oid;
    await check(
      "squash merge: one commit on the target, authored by the review's author, committed by the merger",
      async () => {
        const id = must(
          (
            await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
              auth: bearer(alice),
            })
          )[0],
          "the open pull request",
        ).number;
        const bad = await call("PUT", `/api/repos/${R}/pulls/${id}/merge`, {
          body: { merge_method: "octopus" },
        });
        eq(bad.status, 422, "unknown method");
        const old = await mainTip();
        const m = await mergeAs(id, {
          merge_method: "squash",
          commit_title: "Resolve a.txt",
        });
        eq([m.merged, m.merge_method], [true, "squash"], "squash");
        const pr = await ok<Pull>("GET", `/api/repos/${R}/pulls/${id}`, {
          auth: bearer(rita),
        });
        eq(
          [pr.review_state, pr.merge_commit_sha],
          ["merged", m.sha],
          "squashed pull request",
        );
        await git(other, "fetch", "-q", remote(R, alice), "main");
        eq(
          await git(other, "log", "-1", "--format=%P|%an|%cn|%s", "FETCH_HEAD"),
          `${old}|${alice.name}|admin|Resolve a.txt`,
          "squashed commit",
        );
        eq(
          await git(other, "show", "FETCH_HEAD:a.txt"),
          "ONE\ntwo\nTHREE\nfour",
          "squashed content",
        );
        const ev = (
          await ok<Feed>(
            "GET",
            `/api/repos/${R}/events?types=pull_request&limit=1000`,
            { auth: bearer(rita) },
          )
        ).events.find(
          (e) => e.action === "closed" && e.merged && e.number === id,
        );
        eq(ev?.merge_method, "squash", "event method");
        const log = await ok<LogRow[]>("GET", `/acceptance/repos/${R}/log`);
        eq(
          [log.at(-1)!.agent, log.at(-1)!.old, log.at(-1)!.new],
          ["admin", old, m.sha],
          "attributed ref update",
        );
      },
    );
    await check(
      "rebase merge: each commit replayed onto the moved target, authors kept",
      async () => {
        await git(work, "fetch", "-q", remote(R, alice), "main");
        await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
        writeFileSync(join(work, "c.txt"), "c\n");
        await git(work, "add", ".");
        await git(work, "commit", "-qm", "add c");
        writeFileSync(join(work, "d.txt"), "d\n");
        await git(work, "add", ".");
        await git(work, "commit", "-qm", "add d");
        await git(
          work,
          "push",
          "-q",
          "-o",
          "topic=t4",
          remote(R, alice),
          "HEAD:refs/for/main",
        );
        const t4 = must(
          (
            await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
              auth: bearer(alice),
            })
          )[0],
          "the open pull request",
        ).number;
        // Main moves first (another review, merged as a fast-forward).
        await git(other, "reset", "-q", "--hard", "FETCH_HEAD");
        writeFileSync(join(other, "e.txt"), "e\n");
        await git(other, "add", ".");
        await git(other, "commit", "-qm", "add e");
        await git(
          other,
          "push",
          "-q",
          "-o",
          "topic=t5",
          remote(R, alice),
          "HEAD:refs/for/main",
        );
        const t5 = (
          await ok<Pull[]>("GET", `/api/repos/${R}/pulls?state=open`, {
            auth: bearer(alice),
          })
        ).find((r) => r.number !== t4)!.number;
        eq(
          (await mergeAs(t5, { merge_method: "rebase" })).merge_method,
          "fast-forward",
          "rebase of a pull request already on the target",
        );
        const old = await mainTip();
        const m = await mergeAs(t4, { merge_method: "rebase" });
        eq(m.merge_method, "rebase", "method");
        await git(work, "fetch", "-q", remote(R, alice), "main");
        eq(
          await git(work, "log", "--format=%s|%an|%cn", `${old}..FETCH_HEAD`),
          `add d|T|admin\nadd c|T|admin`,
          "replayed commits",
        );
        eq(
          await git(work, "rev-parse", "FETCH_HEAD~2"),
          old,
          "linear on the old tip",
        );
        eq(
          await git(work, "ls-tree", "--name-only", "FETCH_HEAD"),
          "a.txt\nb.txt\nc.txt\nd.txt\ne.txt",
          "tree",
        );
        const log = await ok<LogRow[]>("GET", `/acceptance/repos/${R}/log`);
        eq(
          [log.at(-1)!.agent, log.at(-1)!.new],
          ["admin", m.sha],
          "attributed ref update",
        );
      },
    );
  } // part "core"

  // ---- part "accounts": orgs, teams, tokens, public repositories, the subrequest budget at scale ----
  let ui: (path: string) => Promise<Resp>; // a signed-in admin's page fetch: set in part "accounts", used by search's audit too
  if (part("accounts")) {
    // Plans are off unless PLANS is set (apps/gateway/src/plans): this host has none,
    // so its plan routes don't exist, and nothing else in this run meets a limit or a meter.
    await check(
      "plans off without PLANS: the plan routes are 404s; creating repositories and agents and pushing carry on unlimited",
      async () => {
        const pla = await ok<Account>("POST", "/api/users", {
          body: { login: `planless-${R}` },
        });
        const org = `porg-${R}`;
        await ok("POST", "/api/orgs", {
          auth: bearer(pla),
          body: { login: org },
        });
        eq(
          (await call("GET", "/api/v3/user/plan", { auth: bearer(pla) }))
            .status,
          404,
          "GET /user/plan",
        );
        eq(
          (await call("GET", `/api/v3/orgs/${org}/plan`, { auth: bearer(pla) }))
            .status,
          404,
          "GET /orgs/:org/plan",
        );
        eq(
          (
            await call("PUT", `/api/v3/admin/accounts/${pla.name}/plan`, {
              body: { plan: "free" },
            })
          ).status,
          404,
          "PUT /admin/accounts/:login/plan",
        );
        const made = await call("POST", "/api/v3/user/repos", {
          auth: bearer(pla),
          body: { name: "p" },
        });
        eq(made.status, 201, "a repository");
        // Plans off costs the route's ceiling less what plans add (tests/api/budget.ts).
        const route = "POST /api/v3/user/repos";
        const off = (CEILINGS[route] ?? 0) - (PLANS_EXTRA[route] ?? 0);
        expect(
          Number(made.headers.get("x-githost-subrequests")) <= off,
          `no extra call for plans: ${made.headers.get("x-githost-subrequests")} (at most ${off})`,
        );
      },
    );
    // Charter: every Worker invocation makes a small, fixed number of subrequests. The gateway
    // reports its count in x-githost-subrequests (and fails past its budget in tests).
    await check(
      "orgs, teams and base roles grant access to owner/name repos over git and the API",
      async () => {
        const uma = await ok<Account>("POST", "/api/users", {
          body: { login: `uma-${R}` },
        });
        const mo = await ok<Account>("POST", "/api/users", {
          body: { login: `orgmo-${R}` },
        });
        const org = `org-${R}`;
        await ok("POST", "/api/orgs", {
          auth: bearer(uma),
          body: { login: org, baseRole: "none" },
        });
        await ok("PUT", `/api/orgs/${org}/members/${mo.name}`, {
          auth: bearer(uma),
          body: { role: "member" },
        });
        await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
          auth: bearer(mo),
          body: { state: "active" },
        });
        eq(
          (
            await call("PUT", `/api/orgs/${org}/members/${olga.name}`, {
              auth: bearer(mo),
              body: {},
            })
          ).status,
          403,
          "member can't add members",
        );
        const made = await ok<Made>("POST", "/api/repos", {
          auth: bearer(uma),
          body: { owner: org, name: "svc" },
        });
        eq(
          [made.full_name, new URL(made.url).pathname],
          [`${org}/svc`, `/${org}/svc.git`],
          "owner/name",
        );
        const enc = encodeURIComponent(`${org}/svc`);
        eq(
          (await call("GET", `/api/repos/${enc}`, { auth: bearer(mo) })).status,
          404,
          "member with base role none",
        );
        await ok("PATCH", `/api/orgs/${org}`, {
          auth: bearer(uma),
          body: { baseRole: "read" },
        });
        eq(
          (
            await ok<{ permission: string }>("GET", `/api/repos/${enc}`, {
              auth: bearer(mo),
            })
          ).permission,
          "read",
          "base role read",
        );
        const moRemote = `http://${mo.name}:${encodeURIComponent(mo.token)}@127.0.0.1:${PORT}/${org}/svc.git`;
        const r1 = await sh(
          "git",
          ["push", moRemote, "HEAD:refs/heads/main"],
          work,
        );
        expect(
          r1.code !== 0 && /read-only/.test(r1.stderr),
          `reader push: ${r1.stderr}`,
        );
        await ok("POST", `/api/orgs/${org}/teams`, {
          auth: bearer(uma),
          body: { name: "Core" },
        });
        await ok("PUT", `/api/orgs/${org}/teams/core/members/${mo.name}`, {
          auth: bearer(uma),
        });
        await ok("PUT", `/api/repos/${enc}/teams/core`, {
          auth: bearer(uma),
          body: { role: "maintain" },
        });
        eq(
          (
            await ok<{ permission: string }>("GET", `/api/repos/${enc}`, {
              auth: bearer(mo),
            })
          ).permission,
          "maintain",
          "team grant",
        );
        await git(work, "push", "-q", moRemote, "HEAD:refs/heads/main");
        const log = await ok<LogRow[]>("GET", `/api/repos/${enc}/log`, {
          auth: bearer(uma),
        });
        const row = must(log[0], "the log row");
        eq([row.agent, row.ref], [mo.name, "refs/heads/main"], "attributed");
        const clone = join(tmp, "svc");
        await git(
          tmp,
          "clone",
          "-q",
          `http://${uma.name}:${encodeURIComponent(uma.token)}@127.0.0.1:${PORT}/${org}/svc`,
          clone,
        );
        eq(
          await git(clone, "rev-parse", "HEAD"),
          await git(work, "rev-parse", "HEAD"),
          "owner clones without .git",
        );
      },
    );

    await check(
      "memberships, team repositories, and deleting a repository (its name reusable, empty again)",
      async () => {
        const quinn = await ok<Account>("POST", "/api/users", {
          body: { login: `quinn-${R}` },
        });
        const ray = await ok<Account>("POST", "/api/users", {
          body: { login: `ray-${R}` },
        });
        const org = `qorg-${R}`;
        await ok("POST", "/api/orgs", {
          auth: bearer(quinn),
          body: { login: org },
        });
        await ok("PUT", `/api/orgs/${org}/members/${ray.name}`, {
          auth: bearer(quinn),
          body: { role: "member" },
        });
        await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
          auth: bearer(ray),
          body: { state: "active" },
        });
        eq(
          await ok("GET", "/api/me/orgs", { auth: bearer(ray) }),
          [{ org, role: "member" }],
          "member's orgs",
        );
        const made = await ok<Made>("POST", "/api/repos", {
          auth: bearer(quinn),
          body: { owner: org, name: "tmp" },
        });
        const enc = encodeURIComponent(made.full_name);
        await ok("POST", `/api/orgs/${org}/teams`, {
          auth: bearer(quinn),
          body: { name: "Ops" },
        });
        await ok("PUT", `/api/repos/${enc}/teams/ops`, {
          auth: bearer(quinn),
          body: { role: "write" },
        });
        eq(
          await ok("GET", `/api/orgs/${org}/teams/ops/repos`, {
            auth: bearer(ray),
          }),
          [{ repo: made.full_name, role: "write" }],
          "team repos",
        );
        const remote = `http://${quinn.name}:${encodeURIComponent(quinn.token)}@127.0.0.1:${PORT}${new URL(made.url).pathname}`;
        await git(work, "push", "-q", remote, "HEAD:refs/heads/main");
        eq(
          (await call("DELETE", `/api/repos/${enc}`, { auth: bearer(ray) }))
            .status,
          403,
          "a reader can't delete",
        );
        eq(
          (await call("DELETE", `/api/repos/${enc}`, { auth: bearer(quinn) }))
            .status,
          204,
          "owner deletes",
        );
        eq(
          (await call("GET", `/api/repos/${enc}`, { auth: bearer(quinn) }))
            .status,
          404,
          "gone",
        );
        eq(
          (await sh("git", ["ls-remote", remote], work)).code !== 0,
          true,
          "gone over git",
        );
        eq(
          await ok("GET", `/api/orgs/${org}/teams/ops/repos`, {
            auth: bearer(ray),
          }),
          [],
          "left the team's list",
        );
        await ok("POST", "/api/repos", {
          auth: bearer(quinn),
          body: { owner: org, name: "tmp" },
        });
        eq(
          await git(work, "ls-remote", remote),
          "",
          "a new repository of that name starts empty",
        );
        await ok("DELETE", `/api/orgs/${org}/members/${ray.name}`, {
          auth: bearer(quinn),
        });
        eq(
          await ok("GET", "/api/me/orgs", { auth: bearer(ray) }),
          [],
          "left the org",
        );
      },
    );

    await check(
      "fine-grained tokens: permissions, repositories, refs, revocation",
      async () => {
        const tess = await ok<Account>("POST", "/api/users", {
          body: { login: `tess-${R}` },
        });
        const own = await ok<Made>("POST", "/api/repos", {
          auth: bearer(tess),
          body: { owner: tess.name, name: "notes" },
        });
        const other = await ok<Made>("POST", "/api/repos", {
          auth: bearer(tess),
          body: { owner: tess.name, name: "other" },
        });
        const mint = (body: object) =>
          ok<Minted>("POST", "/api/v3/user/tokens", {
            auth: `token ${tess.token}`,
            body,
          });
        const ro = await mint({
          name: "ro",
          permissions: { contents: "read" },
          repositories: [own.full_name],
        });
        expect(
          /^ghp_[A-Za-z0-9_-]{43}/.test(ro.token) &&
            ro.token.endsWith(tess.name) &&
            ro.expires_at !== null,
          `format ${JSON.stringify(ro)}`,
        );
        const remote = (t: string, repo: Made) =>
          `http://${tess.name}:${encodeURIComponent(t)}@127.0.0.1:${PORT}${new URL(repo.url).pathname}`;
        await git(
          work,
          "push",
          "-q",
          remote(tess.token, own),
          "HEAD:refs/heads/main",
        );
        eq(
          (await sh("git", ["ls-remote", remote(ro.token, own)], work)).code,
          0,
          "read with a read token",
        );
        const push = await sh(
          "git",
          ["push", remote(ro.token, own), "HEAD:refs/heads/x"],
          work,
        );
        expect(
          push.code !== 0 && /contents:write/.test(push.stderr),
          `read token push: ${push.stderr}`,
        );
        eq(
          (await sh("git", ["ls-remote", remote(ro.token, other)], work))
            .code !== 0,
          true,
          "token not granted other repo",
        );
        eq(
          (
            await call(
              "GET",
              `/api/repos/${encodeURIComponent(other.full_name)}`,
              { auth: bearer(ro) },
            )
          ).status,
          404,
          "API: other repo hidden",
        );
        eq(
          (
            await call("POST", "/api/v3/user/tokens", {
              auth: bearer(ro),
              body: { permissions: {} },
            })
          ).status,
          403,
          "tokens can't mint tokens",
        );
        const scoped = await mint({
          name: "bot-branches",
          permissions: { contents: "write" },
          repositories: "all",
          refs: ["refs/heads/bot/**"],
        });
        await git(
          work,
          "push",
          "-q",
          remote(scoped.token, own),
          "HEAD:refs/heads/bot/a",
        );
        const out = await sh(
          "git",
          ["push", remote(scoped.token, own), "HEAD:refs/heads/feature"],
          work,
        );
        expect(
          out.code !== 0 && /not permitted/.test(out.stderr),
          `token refs: ${out.stderr}`,
        );
        const list = await ok<Tok[]>("GET", "/api/v3/user/tokens", {
          auth: bearer(tess),
        });
        expect(
          list.some((t) => t.id === ro.id && t.last_used_at !== null) &&
            !list.some((t) => t.token !== undefined),
          `list ${JSON.stringify(list)}`,
        );
        await ok("DELETE", `/api/v3/user/tokens/${ro.id}`, {
          auth: bearer(tess),
        });
        eq(
          (await call("GET", "/api/me", { auth: bearer(ro) })).status,
          401,
          "revoked",
        );
        const olgas = (
          await ok<Tok[]>("GET", "/api/v3/user/tokens", { auth: bearer(olga) })
        ).map((t) => t.id);
        expect(
          !olgas.includes(ro.id) && !olgas.includes(scoped.id),
          "others' tokens unseen",
        );
        eq(
          (
            await call("GET", `/api/v3/users/${tess.name}/tokens`, {
              auth: bearer(olga),
            })
          ).status,
          404,
          "someone else's tokens",
        );
      },
    );

    await check(
      "public repositories: anonymous clone, no anonymous writes",
      async () => {
        const pat = await ok<Account>("POST", "/api/users", {
          body: { login: `pat-${R}` },
        });
        const pub = await ok<Made>("POST", "/api/repos", {
          auth: bearer(pat),
          body: { owner: pat.name, name: "open", visibility: "public" },
        });
        await git(
          work,
          "push",
          "-q",
          `http://${pat.name}:${encodeURIComponent(pat.token)}@127.0.0.1:${PORT}/${pat.name}/open.git`,
          "HEAD:refs/heads/main",
        );
        const anon = join(tmp, "anon");
        await git(tmp, "clone", "-q", pub.url, anon);
        eq(
          (
            await call(
              "GET",
              `/api/repos/${encodeURIComponent(pub.full_name)}/tree?ref=main`,
              { auth: null },
            )
          ).status,
          200,
          "anonymous API read",
        );
        eq(
          (await call("GET", `/api/repos/${R}`, { auth: null })).status,
          401,
          "private repo, anonymous",
        );
        eq(
          (await sh("git", ["push", pub.url, "HEAD:refs/heads/x"], anon))
            .code !== 0,
          true,
          "anonymous push refused",
        );
        // An outsider sees a public repository's events; made private, its history hides again.
        const feed = () =>
          ok<Feed>(
            "GET",
            `/api/events?repo=${encodeURIComponent(pub.full_name)}&last=50`,
            { auth: bearer(olga) },
          );
        await until(
          feed,
          (f) => f.events.some((e) => e.type === "ref.updated"),
          "outsider sees public events",
        );
        await ok("PATCH", `/api/repos/${encodeURIComponent(pub.full_name)}`, {
          auth: bearer(pat),
          body: { visibility: "private" },
        });
        await until(
          feed,
          (f) => f.events.length === 0,
          "private again: history hidden",
        );
        await ok("PATCH", `/api/repos/${encodeURIComponent(pub.full_name)}`, {
          auth: bearer(pat),
          body: { visibility: "public" },
        });
        await until(feed, (f) => f.events.length > 0, "public again");
      },
    );

    const BUDGET = 16;
    const views = (who: Principal): [string, Principal][] => [
      ["/api/repos", who],
      ["/api/events?last=200", who],
      ["/api/events?limit=500", who],
      ["/api/agents", who],
      [`/api/agents/${alice.name}`, who],
      [`/api/agents/${alice.name}/activity?last=50`, who],
      ["/api/pulls?state=open,approved&order=waiting&limit=30", who],
    ];
    const cost = async (path: string, auth: string) => {
      const r = await call("GET", path, { auth });
      expect(r.status === 200, `${path} → ${r.status} ${r.text.slice(0, 200)}`);
      const n = r.headers.get("x-githost-subrequests");
      expect(
        n !== null && Number(n) <= BUDGET,
        `${path}: ${n} subrequests, budget ${BUDGET}`,
      );
      return Number(n);
    };
    const session = (
      await ok<{ session: string }>("POST", "/api/session", {
        auth: null,
        body: { name: hana.name, token: hana.token },
      })
    ).session;
    ui = (path) =>
      call("GET", path, {
        auth: null,
        headers: { cookie: `githost_session=${session}` },
      });
    const before: Record<string, number> = {};
    for (const [path, who] of views(rita))
      before[path] = await cost(path, bearer(who));
    await check(
      "cross-repository views stay within the subrequest budget at 60 repositories",
      async () => {
        const N = 60;
        const others: Principal[] = [];
        for (let i = 0; i < 20; i++) others.push(await mk(`scale-agent-${i}`));
        const w = join(tmp, "scale");
        await git(tmp, "init", "-q", "-b", "main", w);
        writeFileSync(join(w, "f.txt"), "one\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "base");
        writeFileSync(join(w, "f.txt"), "two\n");
        await git(w, "commit", "-qam", "change");
        for (let i = 0; i < N; i++) {
          const name = `scale-${R}-${String(i).padStart(2, "0")}`;
          const other = must(others[i % 20], `agent ${i % 20}`);
          await ok("POST", "/api/repos", {
            body: {
              name,
              writers: [alice.name, other.name],
              readers: [rita.name],
            },
          });
          await git(
            w,
            "push",
            "-q",
            remote(name, alice),
            "HEAD~1:refs/heads/main",
          );
          await git(
            w,
            "push",
            "-q",
            "-o",
            `title=Scale ${i}`,
            remote(name, other),
            "HEAD:refs/for/main",
          );
        }
        const rs = await until(
          () => ok<RepoRow[]>("GET", "/api/repos", { auth: bearer(rita) }),
          (rs) =>
            rs.filter(
              (r) =>
                r.name.startsWith(`scale-${R}`) &&
                r.openReviews === 1 &&
                r.refs === 1,
            ).length === N,
        );
        expect(
          rs.filter((r) => r.name.startsWith(`scale-${R}`)).length === N,
          `rita sees ${rs.length} repos`,
        );
        const one = rs.find((r) => r.name === `scale-${R}-07`)!;
        eq(
          [one.defaultBranch, one.refs, one.openReviews, one.lastPush?.agent],
          ["refs/heads/main", 1, 1, alice.name],
          "indexed summary",
        );
        // Every view costs the same with 60 repositories as with one.
        for (const [path, who] of views(rita)) {
          const n = await cost(path, bearer(who));
          const was = must(before[path], `${path}: its cost with 1 repo`);
          expect(
            n <= was,
            `${path}: ${was} subrequests with 1 repo, ${n} with ${N}`,
          );
        }
        for (const [path] of views(hana)) await cost(path, bearer(hana));
        // The pull request index pages with a cursor, capped.
        await until(
          () =>
            ok<PullsPage>(
              "GET",
              `/api/pulls?state=open&repo=scale-${R}-${N - 1}`,
              { auth: bearer(rita) },
            ),
          (p) => p.pulls.length === 1,
        );
        let seen = 0;
        let after = "";
        for (let i = 0; i < 20; i++) {
          const page = await ok<PullsPage>(
            "GET",
            `/api/pulls?state=open&order=waiting&limit=25${after !== "" ? `&after=${encodeURIComponent(after)}` : ""}`,
            { auth: bearer(rita) },
          );
          expect(page.pulls.length <= 25, "page cap");
          seen += page.pulls.filter((r) =>
            r.repo.startsWith(`scale-${R}`),
          ).length;
          if (page.cursor === null) break;
          after = page.cursor;
        }
        eq(seen, N, "pull requests across pages");
        const capped = await call<unknown[]>("GET", "/api/repos?limit=10", {
          auth: bearer(rita),
        });
        expect(
          capped.json.length === 10 &&
            /rel="next"/.test(capped.headers.get("link") ?? ""),
          "repos page and Link",
        );
        // Outsiders see nothing from a private repository in any view; public ones show in the feed
        // and the pull request index (as GitHub's public events do), never in the repository list.
        const o = await ok<PullsPage>("GET", "/api/pulls?state=all", {
          auth: bearer(olga),
        });
        const oe = await ok<Feed>("GET", "/api/events?last=200", {
          auth: bearer(olga),
        });
        const or = await ok<RepoRow[]>("GET", "/api/repos?limit=100", {
          auth: bearer(olga),
        });
        eq(
          [
            o.pulls.some((x) => x.repo === R),
            oe.events.some((e) => e.repo === R),
            or.some((x) => x.name === R),
          ],
          [false, false, false],
          "outsider sees private R nowhere",
        );
        eq(or.length, 0, "outsider's repository list");
        for (const repo of new Set([
          ...o.pulls.map((x) => x.repo),
          ...oe.events.map((e) => e.repo),
        ]))
          eq(
            (
              await call("GET", `/api/repos/${encodeURIComponent(repo)}`, {
                auth: bearer(olga),
              })
            ).status,
            200,
            `outsider sees ${repo}, which must be public`,
          );
        // The UI's pages: each is one gateway invocation that forwards to the web Worker.
        for (const path of [
          "/",
          "/reviews",
          "/repos",
          "/activity",
          "/agents",
        ]) {
          const r = await ui(path);
          expect(r.status === 200, `UI ${path} → ${r.status}`);
          for (const h of [
            "x-githost-subrequests",
            "x-githost-web-subrequests",
          ]) {
            const n = r.headers.get(h);
            expect(n !== null && Number(n) <= BUDGET, `UI ${path}: ${h} ${n}`);
          }
        }
      },
    );
  } // part "accounts"

  if (part("code")) await codeReads({ alice, rita, olga });

  // Every part gets the same helpers (tests/api/types.ts Helpers).
  const h: Helpers = {
    BASE,
    PORT,
    TOKEN,
    R,
    tmp,
    call,
    ok,
    check,
    expect,
    eq,
    sh,
    git,
    until,
    mk,
    bearer,
    basic,
    remote,
    runner,
  };
  if (part("ci")) await ciChecks(h);
  if (part("ci")) await witnessedChecks(h);
  if (part("v3")) await v3Checks(h);
  if (part("acceptance")) await acceptanceChecks(h);
  if (part("budget")) await budgetChecks(h);
  if (part("agents")) await agentsChecks(h);
  if (part("tokens")) await tokenChecks(h);
  runner.close();
  const t = h;
  if (part("collab")) {
    const collabRepo = await collab(t).catch((e) => {
      failures++;
      console.log(`FAIL collab setup: ${(e as Error).message}`);
    });
    if (collabRepo !== undefined)
      await pullsEngine(t, collabRepo).catch((e) => {
        failures++;
        console.log(`FAIL pulls engine setup: ${(e as Error).message}`);
      });
    if (collabRepo !== undefined)
      await protection(t, collabRepo).catch((e) => {
        failures++;
        console.log(`FAIL protection setup: ${(e as Error).message}`);
      });
    // The merge queue end to end, on a repository of its own (tests/api/queue.ts).
    await mergeQueue(t).catch((e) => {
      failures++;
      console.log(`FAIL merge queue setup: ${(e as Error).message}`);
    });
    // Pending reviews, on a repository of its own (tests/api/pending.ts).
    await pendingReviews(t).catch((e) => {
      failures++;
      console.log(`FAIL pending reviews setup: ${(e as Error).message}`);
    });
    // Branch protection's bypass teams, on an organization of its own (tests/api/bypass-teams.ts).
    await bypassTeams(t).catch((e) => {
      failures++;
      console.log(`FAIL bypass teams setup: ${(e as Error).message}`);
    });
    // Overlap and watches (V3) end to end, on a repository of its own (tests/api/overlap.ts).
    await overlap(t).catch((e) => {
      failures++;
      console.log(`FAIL overlap setup: ${(e as Error).message}`);
    });
    // Watches: ring once, hold until read, on a repository of its own (tests/api/watches.ts).
    await (await import("./watches.ts")).run(t).catch((e) => {
      failures++;
      console.log(`FAIL watches setup: ${(e as Error).message}`);
    });
    // Decisions asked of you across repositories (tests/api/decisions-feed.ts).
    await (await import("./decisions-feed.ts")).run(t).catch((e) => {
      failures++;
      console.log(`FAIL decisions feed setup: ${(e as Error).message}`);
    });
    // Mergeability and size kept current on write (tests/api/mergeable.ts).
    await (await import("./mergeable.ts")).run(t).catch((e) => {
      failures++;
      console.log(`FAIL mergeable setup: ${(e as Error).message}`);
    });
    await collabAudit(t);
  } // part "collab"
  // /api/graphql: gh's operations end to end and their subrequest audit (tests/api/graphql.ts).
  if (part("graphql")) await (await import("./graphql.ts")).graphqlChecks(t);
  const helpers = h;
  if (part("releases")) await (await import("./releases.ts")).run(helpers);
  // Decisions and delegation (tests/api/delegation.ts).
  if (part("delegation")) await (await import("./delegation.ts")).run(helpers);
  // Provenance: who pushed, for whom, and why (tests/api/provenance.ts).
  if (part("provenance")) await (await import("./provenance.ts")).run(helpers);
  // Kept tips: what a force push or a deletion replaced, restorable (tests/api/archive.ts).
  if (part("archive")) await (await import("./archive.ts")).run(helpers);
  // The conversation: @org/team mentions and GitHub-shaped comment webhooks (tests/api/conversation.ts).
  if (part("conversation"))
    await (await import("./conversation.ts")).run(helpers);
  // Retiring an agent: the four-level tree hands a worker's open work to its project lead (tests/api/retire.ts).
  if (part("retire")) await (await import("./retire.ts")).run(helpers);
  // The record summary: pushes to several branches, read back in one Repo DO call (tests/api/record.ts).
  if (part("record")) await (await import("./record.ts")).run(helpers);
  // Conversations: issue files and database issues through one read layer, written as the caller.
  if (part("conversations"))
    await (await import("./conversations.ts")).run(helpers);
  // Server-side commits: POST /files and GitHub's contents writes (tests/api/files.ts).
  if (part("files")) await (await import("./files.ts")).run(helpers);
  if (part("paths")) await (await import("./path-grants.ts")).run(helpers);
  if (part("scoped")) await (await import("./scoped-agents.ts")).run(helpers);
  // Push hooks: .githost/register.ts end to end with plain git (tests/api/pushhooks.ts).
  if (part("hooks"))
    await (await import("./pushhooks.ts")).pushHooks(helpers).catch((e) => {
      failures++;
      console.log(`FAIL push hooks setup: ${(e as Error).message}`);
    });
  // githost's MCP server for agents (tests/api/mcp.ts).
  if (part("mcp")) await (await import("./mcp.ts")).run(helpers);
  // githost's Claude Code plugin against the real take_delivery (tests/api/plugin.ts).
  if (part("plugin")) await (await import("./plugin.ts")).run(helpers);
  // A session's role and guide, read from its program (tests/api/roles.ts).
  if (part("roles")) await (await import("./roles.ts")).run(helpers);
  // Messages between accounts under one root (tests/api/messages.ts).
  if (part("messages")) await (await import("./messages.ts")).run(helpers);
  // githost as the OAuth authorization server for /mcp: the owner's connector (tests/api/oauth.ts).
  if (part("oauth")) await (await import("./oauth.ts")).run(helpers);
  // Notifications settle, through real pushes: it serves its own host with the waits a tenth of
  // production's, since this host fires everything at once (tests/api/settle.ts).
  if (part("settle") && server !== null)
    await check(
      'settle: a card dragged to the top and back tells no one; left there, "you\'re next" once (own host, NOTIFY_SETTLE=0.1)',
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/settle.ts"), "--serve"],
              {
                cwd: root,
                env: {
                  ...process.env,
                  PORT: "",
                  ACCEPTANCE_TOKEN: TOKEN,
                  GITHOST_NOTIFY_SETTLE: "",
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        expect(
          r.code === 0,
          `settle.ts exited ${r.code}:\n${r.out
            .split("\n")
            .filter((l) => /PASS|FAIL|Error/.test(l))
            .join("\n")}`,
        );
      },
    );
  if (part("forks")) {
    await (await import("./forks.ts")).run(helpers);
    // The code stream's subrequest audit: every code route held to a fixed ceiling at worst cases.
    await (await import("./code-budget.ts")).run(helpers);
    // Needs the demo clock, so it serves its own host on a free port (tests/api/forks-gc.ts).
    if (server !== null)
      await check(
        "forks: the parent's repack and collection keep packs a fork lists (own host, demo clock)",
        async () => {
          const r = await new Promise<{ code: number | null; out: string }>(
            (resolve) => {
              const c = spawn(
                process.execPath,
                [join(root, "tests/api/forks-gc.ts"), "--serve"],
                {
                  cwd: root,
                  env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let out = "";
              c.stdout.on("data", (d: Buffer) => (out += d));
              c.stderr.on("data", (d: Buffer) => (out += d));
              c.on("exit", (code) => resolve({ code, out }));
            },
          );
          expect(
            r.code === 0,
            `forks-gc.ts exited ${r.code}:\n${r.out
              .split("\n")
              .filter((l) => /PASS|FAIL|Error/.test(l))
              .join("\n")}`,
          );
        },
      );

    // The repack merge cap (#124): a streamed clone after a merge around a frozen pack. Serves its
    // own host with a tiny cap (tests/api/repack-cap.ts).
    if (server !== null)
      await check(
        "forks: a streamed clone is complete after a merge around a frozen pack (own host, 200 KB cap)",
        async () => {
          const r = await new Promise<{ code: number | null; out: string }>(
            (resolve) => {
              const c = spawn(
                process.execPath,
                [join(root, "tests/api/repack-cap.ts"), "--serve"],
                {
                  cwd: root,
                  env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let out = "";
              c.stdout.on("data", (d: Buffer) => (out += d));
              c.stderr.on("data", (d: Buffer) => (out += d));
              c.on("exit", (code) => resolve({ code, out }));
            },
          );
          expect(
            r.code === 0,
            `repack-cap.ts exited ${r.code}:\n${r.out
              .split("\n")
              .filter((l) => /PASS|FAIL|Error/.test(l))
              .join("\n")}`,
          );
        },
      );
    // The frozen-pack rewrite: a force-pushed or deleted secret leaves the packs and R2, and a fork
    // keeps what it borrowed. Its own host, with the 200 KB cap and the demo clock (tests/api/reclaim.ts).
    if (server !== null)
      await check(
        "forks: a pushed-away secret leaves storage after the frozen-pack rewrite; a fork keeps its pack (own host)",
        async () => {
          const r = await new Promise<{ code: number | null; out: string }>(
            (resolve) => {
              const c = spawn(
                process.execPath,
                [join(root, "tests/api/reclaim.ts"), "--serve"],
                {
                  cwd: root,
                  env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let out = "";
              c.stdout.on("data", (d: Buffer) => (out += d));
              c.stderr.on("data", (d: Buffer) => (out += d));
              c.on("exit", (code) => resolve({ code, out }));
            },
          );
          expect(
            r.code === 0,
            `reclaim.ts exited ${r.code}:\n${r.out
              .split("\n")
              .filter((l) => /PASS|FAIL|Error/.test(l))
              .join("\n")}`,
          );
        },
      );
    // The orphan sweep: a pack a failed push or merge left in R2, which nothing lists, is deleted
    // once it's old enough; a young one and listed packs stay. Its own host, with an 8-second "day"
    // (tests/api/orphans.ts).
    if (server !== null)
      await check(
        "forks: a pack a failed push or merge left in R2 is deleted by the orphan sweep; a fork's packs stay (own host)",
        async () => {
          const r = await new Promise<{ code: number | null; out: string }>(
            (resolve) => {
              const c = spawn(
                process.execPath,
                [join(root, "tests/api/orphans.ts"), "--serve"],
                {
                  cwd: root,
                  env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let out = "";
              c.stdout.on("data", (d: Buffer) => (out += d));
              c.stderr.on("data", (d: Buffer) => (out += d));
              c.on("exit", (code) => resolve({ code, out }));
            },
          );
          expect(
            r.code === 0,
            `orphans.ts exited ${r.code}:\n${r.out
              .split("\n")
              .filter((l) => /PASS|FAIL|Error/.test(l))
              .join("\n")}`,
          );
        },
      );
  } // part "forks"

  // ---- part "fetch": filters, deepen-not and the Worker's incremental fetches, with real git
  // against git's own server (tests/api/fetch.ts), on this host so the audits see its requests ----
  if (part("fetch"))
    await check(
      "fetch: filters and --shallow-exclude match git's own server in v0 and v2; push-then-fetch streams from the Worker with no engine call",
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/fetch.ts")],
              {
                cwd: root,
                env: {
                  ...process.env,
                  PORT: String(PORT),
                  ACCEPTANCE_TOKEN: TOKEN,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        expect(
          r.code === 0,
          `fetch.ts exited ${r.code}:\n${r.out
            .split("\n")
            .filter((l) => /FAIL|Error/.test(l))
            .join("\n")}`,
        );
      },
    );

  // ---- part "limits": the production defaults here; the rest on a host of its own with tiny limits (tests/api/limits.ts) ----
  if (part("limits"))
    await check(
      "limits: an ordinary agent on this host runs on the production defaults: core 5000, graphql 5000, 80 writes a minute, and browsing never meets the page-view limit",
      async () => {
        // Made directly, not by mk(), which lifts every principal past the limits (tests/api/unthrottle.ts).
        const a = await ok<Account>("POST", "/acceptance/agents", {
          body: { name: `plain-${R}` },
        });
        const auth = `Bearer ${a.token}`;
        const u = await call("GET", "/api/v3/user", { auth });
        eq(
          [
            u.status,
            u.headers.get("x-ratelimit-limit"),
            u.headers.get("x-ratelimit-used"),
            u.headers.get("x-ratelimit-resource"),
          ],
          [200, "5000", "1", "core"],
          "headers",
        );
        const rl = (
          await call<{ resources: Record<string, { limit: number }> }>(
            "GET",
            "/api/v3/rate_limit",
            { auth },
          )
        ).json;
        eq(
          [
            must(rl.resources.core, "rate_limit core").limit,
            must(rl.resources.graphql, "rate_limit graphql").limit,
          ],
          [5000, 5000],
          "GET /rate_limit",
        );
        const g = await call("POST", "/api/graphql", {
          auth,
          body: { query: "query { viewer { login } }" },
        });
        eq(
          [
            g.headers.get("x-ratelimit-limit"),
            g.headers.get("x-ratelimit-resource"),
          ],
          ["5000", "graphql"],
          "graphql",
        );
        // The secondary limit: 80 content-creating writes a minute, the 81st refused.
        for (let i = 0; i < 80; i++) {
          const w = await call("PATCH", "/api/v3/user", {
            auth,
            body: { bio: `w${i}` },
          });
          expect(w.status === 200, `write ${i + 1}: ${w.status} ${w.text}`);
        }
        const over = await call("PATCH", "/api/v3/user", {
          auth,
          body: { bio: "81" },
        });
        eq(over.status, 429, "the 81st write in a minute");
        expect(Number(over.headers.get("retry-after")) >= 1, "Retry-After");
        // Browsing quickly never meets the page-view limit (2000 an hour): 60 pages in a burst.
        const s = await ok<{ session: string }>("POST", "/api/session", {
          auth: null,
          body: { name: a.name, token: a.token },
        });
        for (let i = 0; i < 30; i++)
          for (const page of ["/settings/tokens", "/settings/profile"]) {
            const r = await fetch(BASE + page, {
              headers: { cookie: `githost_session=${s.session}` },
            });
            await r.text();
            eq(r.status, 200, `${page} #${i + 1}`);
          }
      },
    );
  if (partName === "limits" && server !== null)
    await check(
      "limits: rate limits end to end (own host, tiny limits): headers, 403/429, reset, free 304s, caps, admin, anonymous, git charged, Octokit throttling",
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/limits.ts"), "--serve"],
              {
                cwd: root,
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        for (const l of r.out.split("\n"))
          if (/^(PASS|FAIL) /.test(l)) console.log(`  limits: ${l}`);
        expect(
          r.code === 0,
          `limits.ts exited ${r.code}:\n${r.out
            .split("\n")
            .filter((l) => /FAIL|Error/.test(l))
            .join("\n")}`,
        );
      },
    );

  // ---- part "plans": plans on a host of its own with tiny plans (tests/api/plans.ts).
  // That they're off without PLANS is part "accounts"' check, on this host. ----
  if (part("plans") && server !== null)
    await check(
      "plans: end to end (own host, tiny plans): each limit at its boundary, git's and GitHub's refusals, months, plan changes, exact counters under concurrent pushes",
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/plans.ts"), "--serve"],
              {
                cwd: root,
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        for (const l of r.out.split("\n"))
          if (/^(PASS|FAIL) /.test(l)) console.log(`  plans: ${l}`);
        expect(
          r.code === 0,
          `plans.ts exited ${r.code}:\n${r.out
            .split("\n")
            .filter((l) => /FAIL|Error/.test(l))
            .join("\n")}`,
        );
      },
    );

  // ---- part "engine-size": the engine sized by object count, on a host of its own with tiny
  // classes (tests/api/engine-size.ts). ----
  if (part("engine-size") && server !== null)
    await check(
      "engine-size: end to end (own host, tiny classes): an empty repository's first push fits; past its class a push is refused with push again, and the same push again lands",
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/engine-size.ts"), "--serve"],
              {
                cwd: root,
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        for (const l of r.out.split("\n"))
          if (/^(PASS|FAIL) /.test(l)) console.log(`  engine-size: ${l}`);
        expect(
          r.code === 0,
          `engine-size.ts exited ${r.code}:\n${r.out
            .split("\n")
            .filter((l) => /FAIL|Error/.test(l))
            .join("\n")}`,
        );
      },
    );

  // ---- part "own-hosts": the batteries that serve a host of their own, each run whole, in turn:
  // REST's conventions, page numbers, pull reviews, names claimed at once, the limits on what one
  // account makes, and a deleted repository's restore and purge by its organization's owners. ----
  if (part("own-hosts") && server !== null)
    for (const [file, does] of [
      [
        "conventions.ts",
        "ETags, HEAD, Allow and errors as GitHub answers them",
      ],
      ["page-numbers.ts", "page numbers and Link headers on every list"],
      ["pull-reviews.ts", "pull request reviews end to end"],
      ["name-races.ts", "names claimed at once go to one"],
      [
        "caps.ts",
        "the limits on what one account makes, and an administrator's raise",
      ],
      [
        "org-restore.ts",
        "org-edit.ts",
        "auto-init.ts",
        "a deleted repository restored and purged by its organization's owners",
      ],
    ] as const)
      await check(`own-hosts: ${file} (own host): ${does}`, async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api", file), "--serve"],
              {
                cwd: root,
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN: TOKEN },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d));
            c.stderr.on("data", (d: Buffer) => (out += d));
            c.on("exit", (code) => resolve({ code, out }));
          },
        );
        for (const l of r.out.split("\n"))
          if (/^(PASS|FAIL) /.test(l)) console.log(`  ${file}: ${l}`);
        expect(
          r.code === 0,
          `${file} exited ${String(r.code)}:\n${r.out
            .split("\n")
            .filter((l) => /FAIL|Error/.test(l))
            .join("\n")}`,
        );
      });

  // ---- part "search" ----
  if (part("search")) {
    // ---- Code search (docs/api/code.md, "Code search") ----
    const S = `search-${R}`;
    const sara = await mk("sara"); // reads only the search repository
    await ok("POST", "/api/repos", {
      body: { name: S, writers: [alice.name], readers: [rita.name, sara.name] },
    });
    const sw = join(tmp, "search");
    await git(tmp, "init", "-q", "-b", "main", sw);
    writeFileSync(
      join(sw, "lib.rs"),
      "// the parser\nfn zebra_unicorn() -> u32 {\n    42\n}\n",
    );
    writeFileSync(
      join(sw, "notes.md"),
      "zebra_unicorn is documented here too.\n",
    );
    // What search leaves out, said (docs/api/code.md, "What's indexed"): 8 matching lines (5 shown),
    // a binary file and a file over 1 MiB, both indexed by path only, the word in each.
    writeFileSync(
      join(sw, "many.txt"),
      Array.from({ length: 8 }, (_, i) => `quokka_line ${i}`).join("\n"),
    );
    writeFileSync(
      join(sw, "quokka_blob.bin"),
      Buffer.concat([Buffer.from([0]), Buffer.from("quokka_line\n")]),
    );
    writeFileSync(
      join(sw, "huge.txt"),
      "quokka_line\n" + "x".repeat(80).concat("\n").repeat(14_000),
    );
    await git(sw, "add", ".");
    await git(sw, "commit", "-qm", "search fixture");
    await git(sw, "push", "-q", remote(S, alice), "main");
    const tip1 = await git(sw, "rev-parse", "HEAD");
    const sq = (
      q: string,
      who: Principal,
      extra = "",
      headers: Record<string, string> = {},
    ) =>
      call<Search>(
        "GET",
        `/api/v3/search/code?q=${encodeURIComponent(q)}${extra}`,
        { auth: bearer(who), headers },
      );
    const indexedAt = async (oid: string) => {
      for (
        let t = Date.now();
        Date.now() - t < 60_000;
        await new Promise((r) => setTimeout(r, 250))
      ) {
        const st = await ok<IndexStatus>("GET", `/api/v3/search/index/${S}`, {
          auth: bearer(alice),
        });
        if (st.indexed === oid) return st;
      }
      throw new Error(`index never reached ${oid}`);
    };
    await check(
      "search: a push to the default branch is indexed through the queue, within the budget",
      async () => {
        const st = await indexedAt(tip1);
        expect(
          st.segments >= 1 && st.documents >= 2,
          `index status ${JSON.stringify(st)}`,
        );
        expect(
          st.stats.subrequests <= 16,
          `consumer made ${st.stats.subrequests} subrequests`,
        );
      },
    );
    await check(
      "search: /search/code finds it, GitHub-shaped, with text matches, in 3 subrequests with repo: (verify, the Repo DO, the engine)",
      async () => {
        const r = await sq(`zebra_unicorn repo:${S} path:lib.rs`, alice, "", {
          accept: "application/vnd.github.text-match+json",
        });
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        eq(
          Number(r.headers.get("x-githost-subrequests")),
          3,
          "subrequests with repo: (verify, Repo DO, engine)",
        );
        eq(r.json.total_count, 1, "total_count");
        const it = must(r.json.items[0], "the item");
        eq(
          [it.name, it.path, it.repository.full_name],
          ["lib.rs", "lib.rs", `acceptance/${S}`],
          "item",
        );
        const tm = must(it.text_matches[0], "the item's text match");
        const [a, b] = must(tm.matches[0], "the text match's match").indices;
        eq(tm.fragment.slice(a, b), "zebra_unicorn", "match indices");
        const plain = await sq(`zebra_unicorn repo:${S}`, alice);
        expect(
          plain.json.items.every((i) => !("text_matches" in i)),
          "no text_matches without the media type",
        );
      },
    );
    await check(
      "search: what it leaves out is said: matching lines past 5 counted, files indexed by path only flagged and counted",
      async () => {
        const tm = { accept: "application/vnd.github.text-match+json" };
        const r = await sq(`quokka_line repo:${S}`, alice, "", tm);
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        // Only many.txt's content matches: the binary and the 1 MiB file can't.
        eq(r.json.total_count, 1, "total_count");
        const it = must(r.json.items[0], "many.txt");
        eq(
          [it.path, it.text_matches.length, it.text_matches_omitted],
          ["many.txt", 5, 3],
          "five lines shown, three counted",
        );
        eq(r.json.path_only_files, 2, "path_only_files");
        const plain = await sq(`quokka_line repo:${S}`, alice);
        expect(
          plain.json.items.every((i) => !("text_matches_omitted" in i)),
          "no text_matches_omitted without the media type",
        );
        // Its path still matches, flagged as indexed by path only.
        const p = await sq(`quokka_blob repo:${S}`, alice);
        eq(
          p.json.items.map((i) => [i.path, i.path_only]),
          [["quokka_blob.bin", true]],
          "a path-only file matched by its path",
        );
        // A file with 5 matching lines or fewer has no count; the path-only count is about the
        // repository searched, so it's there whatever matched.
        const z = await sq(
          `zebra_unicorn repo:${S} path:lib.rs`,
          alice,
          "",
          tm,
        );
        expect(
          !("text_matches_omitted" in must(z.json.items[0], "lib.rs")) &&
            "path_only_files" in z.json,
          `lib.rs: ${JSON.stringify(z.json.items[0])}`,
        );
      },
    );
    await check(
      "search: readers find it with repo:; page/per_page with Link headers; no repo: is 422 naming it",
      async () => {
        const r = await sq(`zebra_unicorn repo:${S}`, sara, "&per_page=1");
        expect(
          r.status === 200 &&
            r.json.total_count === 2 &&
            r.json.items.length === 1 &&
            !r.json.incomplete_results,
          `got ${r.status} ${r.text}`,
        );
        // Code is searched per repository: a query without repo: is GitHub's Validation Failed, with the hint.
        const none = await sq("zebra_unicorn", rita);
        const e0 = none.json.errors?.[0];
        expect(
          none.status === 422 &&
            e0?.code === "missing" &&
            /repo:/.test(e0.message),
          `no repo: ${none.text}`,
        );
        expect(
          /rel="next"/.test(r.headers.get("link") ?? "") &&
            /rel="last"/.test(r.headers.get("link") ?? ""),
          `link ${r.headers.get("link")}`,
        );
        const p2 = await sq(
          `zebra_unicorn repo:${S}`,
          sara,
          "&per_page=1&page=2",
        );
        expect(
          p2.json.items.length === 1 &&
            must(p2.json.items[0], "page 2's item").path !==
              must(r.json.items[0], "page 1's item").path,
          "page 2 is the other file",
        );
        expect(/rel="prev"/.test(p2.headers.get("link") ?? ""), "prev link");
      },
    );
    await check(
      "search: a stranger searches a public repository in as many subrequests as a member (the anonymous limit for verify, the Repo DO, the engine)",
      async () => {
        const pub = await ok<Account>("POST", "/api/users", {
          body: { login: `sp-${R}` },
        });
        await ok("POST", "/api/repos", {
          auth: bearer(pub),
          body: { owner: pub.name, name: "open", visibility: "public" },
        });
        await git(
          sw,
          "push",
          "-q",
          `http://${pub.name}:${encodeURIComponent(pub.token)}@127.0.0.1:${PORT}/${pub.name}/open.git`,
          "HEAD:refs/heads/main",
        );
        const P = `${pub.name}/open`;
        for (
          let t = Date.now();
          Date.now() - t < 60_000;
          await new Promise((r) => setTimeout(r, 250))
        ) {
          const st = await ok<IndexStatus>("GET", `/api/v3/search/index/${P}`, {
            auth: bearer(pub),
          });
          if (st.indexed === tip1) break;
        }
        const anon = await call<Search>(
          "GET",
          `/api/v3/search/code?q=zebra_unicorn+repo:${P}`,
          { auth: null },
        );
        expect(anon.status === 200, `status ${anon.status} ${anon.text}`);
        eq(anon.json.total_count, 2, "total_count");
        const member = await call<Search>(
          "GET",
          `/api/v3/search/code?q=zebra_unicorn+repo:${P}`,
          { auth: bearer(pub) },
        );
        eq(
          Number(anon.headers.get("x-githost-subrequests")),
          Number(member.headers.get("x-githost-subrequests")),
          "a stranger's subrequests, as a member's",
        );
        expect(
          Number(anon.headers.get("x-githost-subrequests")) <= 3,
          `subrequests ${anon.headers.get("x-githost-subrequests")} (the anonymous limit, Repo DO, engine)`,
        );
        expect(
          !/agent_owner|on_behalf_of|delegated_by|"chain"/.test(anon.text),
          `scrubbed: ${anon.text}`,
        );
      },
    );
    await check(
      "code reads: a stranger's read of a commit comes from the engine cache the second time; made private, the next is refused",
      async () => {
        const pub = await ok<Account>("POST", "/api/users", {
          body: { login: `ec-${R}` },
        });
        await ok("POST", "/api/repos", {
          auth: bearer(pub),
          body: { owner: pub.name, name: "seen", visibility: "public" },
        });
        await git(
          sw,
          "push",
          "-q",
          `http://${pub.name}:${encodeURIComponent(pub.token)}@127.0.0.1:${PORT}/${pub.name}/seen.git`,
          "HEAD:refs/heads/main",
        );
        const P = `${pub.name}/seen`;
        const read = () =>
          call("GET", `/api/v3/repos/${P}/contents/`, { auth: null });
        const cost = (r: { headers: Headers }) =>
          Number(r.headers.get("x-githost-subrequests"));
        const first = await read();
        eq(first.status, 200, `first: ${first.text}`);
        // The miss stores its answer after it's sent: a hit costs the cache's match, not the
        // engine, the match and the put (two fewer).
        let again = await read();
        for (let i = 0; i < 20 && cost(again) !== cost(first) - 2; i++) {
          await new Promise((r) => setTimeout(r, 100));
          again = await read();
        }
        eq(again.status, 200, "again");
        eq(cost(again), cost(first) - 2, "a hit's subrequests");
        eq(again.text, first.text, "the same answer");
        // A member's read never touches it: what the read costs without a cache.
        const member = await call("GET", `/api/v3/repos/${P}/contents/`, {
          auth: bearer(pub),
        });
        eq(member.status, 200, "member");
        await ok("PATCH", `/api/repos/${encodeURIComponent(P)}`, {
          auth: bearer(pub),
          body: { visibility: "private" },
        });
        // Refused on the very next read (v3 answers a stranger 401 here), never the cached copy.
        const gone = await read();
        expect(
          gone.status === 401 || gone.status === 404,
          `made private, at once: ${gone.status} ${gone.text}`,
        );
      },
    );
    await check(
      "search: outsiders and the unauthenticated get nothing",
      async () => {
        const named = await sq(`zebra_unicorn repo:${S}`, olga);
        eq(named.status, 422, "outsider naming the repository");
        const st = await call("GET", `/api/v3/search/index/${S}`, {
          auth: bearer(olga),
        });
        eq(st.status, 404, "outsider index status");
        const anon = await call(
          "GET",
          `/api/v3/search/code?q=zebra_unicorn+repo:${S}`,
          { auth: null },
        );
        // A private repository answers a stranger as a missing one does (404), as its pages do.
        eq(anon.status, 404, "anonymous, private");
        eq((await sq("repo:" + S, alice)).status, 422, "qualifiers alone");
        // An unreadable query is refused even when nothing searchable is indexed.
        eq(
          (await sq("/[unclosed/", olga)).status,
          422,
          "invalid regex with nothing indexed",
        );
      },
    );
    await check(
      "search: the next push updates the index incrementally",
      async () => {
        writeFileSync(join(sw, "lib.rs"), "fn quokka_parade() {}\n");
        await git(sw, "commit", "-qam", "rename");
        await git(sw, "push", "-q", remote(S, alice), "main");
        await indexedAt(await git(sw, "rev-parse", "HEAD"));
        eq(
          (await sq(`zebra_unicorn repo:${S}`, alice)).json.items.map(
            (i) => i.path,
          ),
          ["notes.md"],
          "old term only in notes",
        );
        eq(
          (await sq(`quokka_parade repo:${S}`, alice)).json.items.map(
            (i) => i.path,
          ),
          ["lib.rs"],
          "new term",
        );
      },
    );
    // ---- Repository and commit search (docs/api/code.md, "Repository and commit search") ----
    const M = `meta-${R}`;
    const word = `zq${R}`; // a word only this repository's commits use
    await ok("POST", "/api/repos", {
      body: { name: M, writers: [alice.name], readers: [rita.name] },
    });
    const mw = join(tmp, "meta");
    await git(tmp, "init", "-q", "-b", "main", mw);
    let day = 0;
    const commitAs = async (who: string, email: string, msg: string) => {
      writeFileSync(join(mw, "n.txt"), `${msg}\n`);
      await git(mw, "add", ".");
      await git(
        mw,
        "commit",
        "-q",
        `--author=${who} <${email}>`,
        `--date=2026-01-0${++day}T12:00:00Z`,
        "-m",
        msg,
      );
    };
    await commitAs("Ann", "ann@example.org", `Add the ${word} parser`);
    await commitAs("Ann", "ann@example.org", `Teach the ${word} parser quotes`);
    await commitAs("Bo", "bo@example.org", `Fix a ${word} crash`);
    await git(mw, "push", "-q", remote(M, alice), "main");
    const fixSha = await git(mw, "rev-parse", "HEAD");
    const msearch = <T = Search>(
      kind: string,
      q: string,
      who: Principal,
      extra = "",
    ) =>
      call<T>(
        "GET",
        `/api/v3/search/${kind}?q=${encodeURIComponent(q)}${extra}`,
        { auth: bearer(who) },
      );
    const eventually = async (fn: () => Promise<boolean>, what: string) => {
      for (
        let t = Date.now();
        Date.now() - t < 60_000;
        await new Promise((r) => setTimeout(r, 300))
      )
        if (await fn()) return;
      throw new Error(`timed out: ${what}`);
    };
    await check(
      "search: a pushed repository and its default-branch commits become searchable through the queue",
      async () => {
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "commits",
                `${word} repo:${M}`,
                alice,
              )
            ).json?.total_count === 3,
          "3 commits indexed",
        );
      },
    );
    await check(
      "search: /search/repositories, GitHub-shaped, with in:, pushed: and sort, in 2 subrequests (verify, home Tenant)",
      async () => {
        // The push's index run writes the row; a commit search may have walked commits before it.
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "repositories",
                `${M} in:name`,
                rita,
              )
            ).json?.items?.some((i) => i.name === M) === true,
          "repository row indexed",
        );
        const r = await msearch("repositories", `${M} in:name`, rita);
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        eq(Number(r.headers.get("x-githost-subrequests")), 2, "subrequests");
        const it = r.json.items.find((i) => i.name === M);
        expect(it !== undefined, `found ${M}: ${r.text}`);
        eq(
          [it.full_name, it.default_branch, it.private],
          [`acceptance/${M}`, "main", true],
          "item",
        );
        expect(
          it.pushed_at !== null && !Number.isNaN(Date.parse(it.pushed_at)),
          "pushed_at",
        );
        expect(
          (await msearch("repositories", `${M} pushed:>2000-01-01`, rita)).json
            .total_count >= 1,
          "pushed after 2000",
        );
        eq(
          (await msearch("repositories", `${M} pushed:<2000-01-01`, rita)).json
            .total_count,
          0,
          "pushed before 2000",
        );
        eq(
          (await msearch("repositories", `${M} in:description`, rita)).json
            .total_count,
          0,
          "not in descriptions",
        );
      },
    );
    await check(
      "search: involves:@me without repo:, from the caller's inbox, in 3 subrequests; someone else's login is 422",
      async () => {
        const made = await call(
          "POST",
          `/api/v3/repos/acceptance/${M}/issues`,
          {
            auth: bearer(alice),
            body: { title: `Ask ${word} about tabs`, body: `cc @${rita.name}` },
          },
        );
        expect(made.status === 201, `issue: ${made.status} ${made.text}`);
        // The snapshot goes through the events, notify and notify-deliver queues to rita's Inbox DO.
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "issues",
                `${word} mentions:@me is:open`,
                rita,
              )
            ).json?.total_count === 1,
          "rita's involvement",
        );
        const r = await msearch("issues", `${word} involves:@me`, rita);
        eq(Number(r.headers.get("x-githost-subrequests")), 3, "subrequests");
        const item = must(r.json.items[0], "the item");
        eq(
          [item.title, item.repository.full_name, item.body],
          [`Ask ${word} about tabs`, `acceptance/${M}`, null],
          "item",
        );
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "issues",
                `${word} author:@me`,
                alice,
              )
            ).json?.total_count === 1,
          "alice's own",
        );
        eq(
          (await msearch("issues", `${word} author:${alice.name}`, rita))
            .status,
          422,
          "someone else's login",
        );
        eq(
          (await msearch("issues", `${word} involves:@me`, olga)).json
            .total_count,
          0,
          "an outsider is involved in nothing",
        );
      },
    );
    await check(
      "search: a created repository is findable by name before its first push (its repository event)",
      async () => {
        const E = `empty-${R}`;
        await ok("POST", "/api/repos", {
          body: { name: E, writers: [alice.name], readers: [rita.name] },
        });
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "repositories",
                `${E} in:name`,
                rita,
              )
            ).json?.items?.some((i) => i.name === E && i.pushed_at === null) ===
            true,
          "empty repository indexed",
        );
      },
    );
    await check(
      "search: /search/commits with author-email:, merge:, hash:, sort and Link paging, in 3 subrequests (verify, Repo DO, engine)",
      async () => {
        const r = await msearch(
          "commits",
          `${word} author-email:ann@example.org repo:${M}`,
          rita,
          "&sort=author-date&order=asc&per_page=1",
        );
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        eq(Number(r.headers.get("x-githost-subrequests")), 3, "subrequests");
        eq(r.json.total_count, 2, "Ann's commits");
        eq(
          must(r.json.items[0], "the oldest commit").commit.message.trim(),
          `Add the ${word} parser`,
          "oldest first",
        );
        expect(
          /rel="next"/.test(r.headers.get("link") ?? ""),
          `link ${r.headers.get("link")}`,
        );
        const it = (
          await msearch(
            "commits",
            `hash:${fixSha.slice(0, 10)} repo:${M}`,
            rita,
          )
        ).json.items;
        eq(
          it.map((i) => [
            i.sha,
            i.commit.author.email,
            i.repository.full_name,
            i.parents.length,
          ]),
          [[fixSha, "bo@example.org", `acceptance/${M}`, 1]],
          "hash:",
        );
        eq(
          (await msearch("commits", `${word} merge:true repo:${M}`, rita)).json
            .total_count,
          0,
          "no merges",
        );
        eq(
          (
            await msearch(
              "commits",
              `${word} author-date:<2026-01-02 repo:${M}`,
              rita,
            )
          ).json.total_count,
          1,
          "author-date:",
        );
        eq(
          (await msearch("commits", `${word} merge:false repo:${M}`, rita)).json
            .total_count,
          3,
          "non-merges",
        );
      },
    );
    await check(
      "search: outsiders find neither the repository nor its commits; reindex is for administrators",
      async () => {
        eq(
          (await msearch("repositories", M, olga)).json.total_count,
          0,
          "outsider repositories",
        );
        eq(
          (await msearch("commits", word, olga)).status,
          422,
          "outsider commits without repo:",
        );
        eq(
          (await msearch("commits", `${word} repo:${M}`, olga)).status,
          422,
          "outsider naming it",
        );
        eq(
          (
            await call("GET", `/api/v3/search/commits?q=${word}+repo:${M}`, {
              auth: null,
            })
          ).status,
          404,
          "anonymous, private: as missing",
        );
        eq(
          (
            await call("POST", "/api/v3/search/reindex", {
              auth: bearer(alice),
            })
          ).status,
          403,
          "reindex by a writer",
        );
        const ri = await call<Search>(
          "POST",
          `/api/v3/search/reindex?after=${encodeURIComponent(M.slice(0, -1))}`,
          {},
        );
        expect(
          ri.status === 202 && ri.json.queued.includes(M),
          `reindex: ${ri.status} ${ri.text}`,
        );
      },
    );

    // ---- Issue and pull request search (docs/api/code.md, "Issue and pull request search") ----
    const I = `iss-${R}`;
    const iw = `zi${R}`; // a word only this repository's issues use
    await ok("POST", "/api/repos", {
      body: { name: I, writers: [alice.name], readers: [rita.name] },
    });
    const ia = (p: string) => `/api/repos/${I}${p}`;
    const iwd = join(tmp, "iss");
    await git(tmp, "init", "-q", "-b", "main", iwd);
    writeFileSync(join(iwd, "a.txt"), "a\n");
    await git(iwd, "add", ".");
    await git(iwd, "commit", "-qm", "base");
    await git(iwd, "push", "-q", remote(I, alice), "main");
    await git(iwd, "checkout", "-qb", "feature");
    writeFileSync(join(iwd, "b.txt"), "b\n");
    await git(iwd, "add", ".");
    await git(iwd, "commit", "-qm", "feature");
    await git(iwd, "push", "-q", remote(I, alice), "feature");
    for (const name of ["bug", "docs"])
      await ok("POST", ia("/labels"), { auth: bearer(alice), body: { name } });
    const i1 = await ok<{ number: number }>("POST", ia("/issues"), {
      auth: bearer(rita),
      body: { title: `Crash in the ${iw} parser`, body: `ping @${alice.name}` },
    });
    await ok("POST", ia(`/issues/${i1.number}/labels`), {
      auth: bearer(alice),
      body: { labels: ["bug"] },
    });
    await ok("POST", ia(`/issues/${i1.number}/comments`), {
      auth: bearer(alice),
      body: { body: `fixed by zc${R}` },
    });
    const i2 = await ok<{ number: number }>("POST", ia("/issues"), {
      auth: bearer(alice),
      body: {
        title: `Document ${iw}`,
        labels: ["docs"],
        assignees: [alice.name],
      },
    });
    const pr = await ok<{ number: number }>("POST", ia("/pulls"), {
      auth: bearer(alice),
      body: { title: `Feature for ${iw}`, head: "feature", base: "main" },
    });
    await ok("PUT", ia(`/pulls/${pr.number}/merge`), {
      auth: bearer(alice),
      body: { merge_method: "merge" },
    });
    const isearch = <T = Search>(q: string, who: Principal, extra = "") =>
      msearch<T>("issues", q, who, extra);
    const nums = (r: Resp<Search>) =>
      r.json.items.map((i) => i.number).sort((a, b) => a - b);
    await check(
      "search: issues and pull requests are searchable as they're written and updated (the Repo DO's own index)",
      async () => {
        await eventually(async () => {
          const r = await isearch<Polled<Search>>(
            `${iw} is:pr is:merged repo:${I}`,
            alice,
          );
          return r.json?.total_count === 1;
        }, "merged pull request indexed");
        await eventually(
          async () =>
            (
              await isearch<Polled<Search>>(
                `zc${R} in:comments repo:${I}`,
                alice,
              )
            ).json?.total_count === 1,
          "comment indexed",
        );
        const r = await isearch(`${iw} repo:${I}`, alice);
        eq(
          nums(r),
          [i1.number, i2.number, pr.number].sort((a, b) => a - b),
          "all three",
        );
        const it = r.json.items.find((i) => i.number === pr.number)!;
        expect(
          it.pull_request !== undefined &&
            it.pull_request.merged_at !== null &&
            it.state === "closed" &&
            it.repository.full_name === `acceptance/${I}`,
          `pr item ${JSON.stringify(it)}`,
        );
        const iss = r.json.items.find((i) => i.number === i1.number)!;
        eq(
          [
            iss.user.login,
            iss.labels.map((l) => l.name),
            iss.comments,
            "pull_request" in iss,
          ],
          [rita.name, ["bug"], 1, false],
          "issue item",
        );
        // An update reaches the index too.
        await ok("PATCH", ia(`/issues/${i2.number}`), {
          auth: bearer(alice),
          body: { state: "closed" },
        });
        await eventually(
          async () =>
            (
              await isearch<Polled<Search>>(
                `${iw} is:issue is:closed repo:${I}`,
                alice,
              )
            ).json?.total_count === 1,
          "closed issue reindexed",
        );
      },
    );
    await check(
      "search: /search/issues qualifiers, sort and Link paging, in 2 subrequests (verify, Repo DO)",
      async () => {
        const one = await isearch(`${iw} is:issue repo:${I}`, alice);
        eq(
          Number(one.headers.get("x-githost-subrequests")),
          2,
          "subrequests, is:issue",
        );
        eq(nums(one), [i1.number, i2.number], "is:issue");
        const both = await isearch(
          `${iw} repo:${I}`,
          alice,
          "&per_page=1&sort=comments&order=desc",
        );
        eq(
          Number(both.headers.get("x-githost-subrequests")),
          2,
          "subrequests, issues and pull requests",
        );
        eq(
          [
            both.json.total_count,
            must(both.json.items[0], "the first item").number,
          ],
          [3, i1.number],
          "sort=comments",
        );
        expect(
          /rel="next"/.test(both.headers.get("link") ?? ""),
          `link ${both.headers.get("link")}`,
        );
        eq(
          nums(await isearch(`${iw} label:bug repo:${I}`, alice)),
          [i1.number],
          "label:",
        );
        eq(
          nums(await isearch(`${iw} assignee:${alice.name} repo:${I}`, alice)),
          [i2.number],
          "assignee:",
        );
        eq(
          nums(await isearch(`${iw} mentions:${alice.name} repo:${I}`, alice)),
          [i1.number],
          "mentions:",
        );
        eq(
          nums(await isearch(`${iw} author:${rita.name} repo:${I}`, alice)),
          [i1.number],
          "author:",
        );
        eq(
          nums(await isearch(`involves:${alice.name} repo:${I}`, alice)),
          [i1.number, i2.number, pr.number].sort((a, b) => a - b),
          "involves:",
        );
        eq(
          nums(await isearch(`${iw} no:label repo:${I}`, alice)),
          [pr.number],
          "no:label",
        );
        eq(
          (await isearch(`zc${R} in:title repo:${I}`, alice)).json.total_count,
          0,
          "in:title",
        );
        eq(
          (await isearch(`${iw} is:sometimes repo:${I}`, alice)).status,
          422,
          "bad is:",
        );
      },
    );
    await check(
      "search: outsiders find no issues or pull requests; a stranger is told the private repository is missing",
      async () => {
        eq((await isearch(iw, olga)).status, 422, "no scope");
        eq(
          (await isearch(`${iw} repo:${I}`, olga)).status,
          422,
          "outsider naming it",
        );
        eq(
          (
            await call("GET", `/api/v3/search/issues?q=${iw}+repo:${I}`, {
              auth: null,
            })
          ).status,
          404,
          "anonymous, private: as missing",
        );
        eq(
          (await isearch(`${iw} repo:${I}`, rita)).json.total_count,
          3,
          "reader",
        );
      },
    );
    await check(
      "search: a burst of 30 new issues is searchable at once (no queue in the way)",
      async () => {
        const bw = `zb${R}`;
        const t0 = Date.now();
        await Promise.all(
          Array.from({ length: 30 }, (_, k) =>
            ok("POST", ia("/issues"), {
              auth: bearer(alice),
              body: { title: `Burst ${k} ${bw}` },
            }),
          ),
        );
        await eventually(
          async () =>
            (await isearch<Polled<Search>>(`${bw} repo:${I}`, alice)).json
              ?.total_count === 30,
          "30 burst issues indexed",
        );
        console.log(
          `  burst: 30 issues searchable ${Date.now() - t0} ms after the first write`,
        );
      },
    );

    // ---- Search across owners: a user's own repository, by owner/name ----
    let una: Account, full: string, uword: string;
    await check(
      "search: a user-owned repository is indexed and found by repo:owner/name, user:, with owner/name shapes; outsiders refused",
      async () => {
        una = await ok<Account>("POST", "/api/users", {
          body: { login: `una-${R}` },
        });
        const lib = await ok<Made>("POST", "/api/repos", {
          auth: bearer(una),
          body: { owner: una.name, name: "lib" },
        });
        full = `${una.name}/lib`;
        uword = `zu${R}`;
        const uw = join(tmp, "una");
        await git(tmp, "init", "-q", "-b", "main", uw);
        writeFileSync(join(uw, "lib.rs"), `// ${uword}\n`);
        await git(uw, "add", ".");
        await git(uw, "commit", "-qm", `add ${uword}`);
        await git(
          uw,
          "push",
          "-q",
          `http://${una.name}:${encodeURIComponent(una.token)}@127.0.0.1:${PORT}${new URL(lib.url).pathname}`,
          "main",
        );
        const head = await git(uw, "rev-parse", "HEAD");
        await eventually(
          async () =>
            (
              await call<Polled<Search>>(
                "GET",
                `/api/v3/search/index/${full}`,
                {
                  auth: bearer(una),
                },
              )
            ).json?.indexed === head,
          "user repo indexed",
        );
        const code = await call<Search>(
          "GET",
          `/api/v3/search/code?q=${encodeURIComponent(`${uword} repo:${full}`)}`,
          { auth: bearer(una) },
        );
        eq(
          [code.status, code.json.total_count],
          [200, 1],
          `code: ${code.text}`,
        );
        const rep = must(code.json.items[0], "the code result").repository;
        eq(
          [rep.full_name, rep.name, rep.owner.login],
          [full, "lib", una.name],
          "repository shape",
        );
        expect(
          rep.html_url.endsWith(`/${full}`) &&
            !rep.html_url.includes("/r/") &&
            rep.url.endsWith(`/api/v3/repos/${full}`),
          `urls ${rep.html_url} ${rep.url}`,
        );
        eq(
          (
            await call(
              "GET",
              `/api/v3/search/code?q=${encodeURIComponent(`${uword} user:${una.name}`)}`,
              { auth: bearer(una) },
            )
          ).status,
          422,
          "user: alone is no scope for code",
        );
        const rs = await call<Partial<Search>>(
          "GET",
          `/api/v3/search/repositories?q=${encodeURIComponent(`lib user:${una.name}`)}`,
          { auth: bearer(una) },
        );
        eq(
          rs.json.items?.map((i) => i.full_name),
          [full],
          `repositories: ${rs.text}`,
        );
        await eventually(
          async () =>
            (
              await call<Polled<Search>>(
                "GET",
                `/api/v3/search/commits?q=${encodeURIComponent(`${uword} repo:${full}`)}`,
                { auth: bearer(una) },
              )
            ).json?.total_count === 1,
          "user repo commits",
        );
        eq(
          (
            await call(
              "GET",
              `/api/v3/search/code?q=${encodeURIComponent(`${uword} repo:${full}`)}`,
              { auth: bearer(olga) },
            )
          ).status,
          422,
          "outsider naming it",
        );
        eq(
          (
            await call("GET", `/api/v3/search/code?q=${uword}`, {
              auth: bearer(olga),
            })
          ).status,
          422,
          "outsider, no scope",
        );
      },
    );
    await check(
      "search: deleting a repository drops its index; one recreated under the name starts empty",
      async () => {
        eq(
          (
            await call("DELETE", `/api/repos/${encodeURIComponent(full)}`, {
              auth: bearer(una),
            })
          ).status,
          204,
          "owner deletes",
        );
        await ok("POST", "/api/repos", {
          auth: bearer(una),
          body: { owner: una.name, name: "lib" },
        });
        const q = <T = Search>(kind: string, text: string) =>
          call<T>(
            "GET",
            `/api/v3/search/${kind}?q=${encodeURIComponent(text)}`,
            { auth: bearer(una) },
          );
        // The deleted repository's Repo DO was wiped with its index: the recreated one starts empty.
        await eventually(
          async () =>
            (await q<Polled<Search>>("commits", `${uword} repo:${full}`)).json
              ?.total_count === 0,
          "deleted repository's commits dropped",
        );
        eq(
          (await q("code", `${uword} repo:${full}`)).json.total_count,
          0,
          "no code from the deleted repository",
        );
        await eventually(
          async () =>
            (await q<Polled<Search>>("repositories", `lib user:${una.name}`))
              .json?.items?.[0]?.pushed_at === null,
          "recreated repository listed, never pushed",
        );
      },
    );
    await check(
      "search: a repository reachable only through a team grant is found by the team's members, not by other org members or outsiders",
      async () => {
        const owner = await ok<Account>("POST", "/api/users", {
          body: { login: `tgo-${R}` },
        });
        const tm = await ok<Account>("POST", "/api/users", {
          body: { login: `tgm-${R}` },
        }); // on the team
        const nm = await ok<Account>("POST", "/api/users", {
          body: { login: `tgn-${R}` },
        }); // in the org, not on the team
        const org = `tgorg-${R}`;
        const as = (u: Account) => ({ auth: bearer(u) });
        await ok("POST", "/api/orgs", {
          ...as(owner),
          body: { login: org, baseRole: "read" },
        });
        // Base role none: org membership alone reaches nothing, so only the team grant can.
        await ok("PATCH", `/api/v3/orgs/${org}`, {
          ...as(owner),
          body: { default_repository_permission: "none" },
        });
        for (const u of [tm, nm]) {
          await ok("PUT", `/api/orgs/${org}/members/${u.name}`, {
            ...as(owner),
            body: { role: "member" },
          });
          await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
            ...as(u),
            body: { state: "active" },
          });
        }
        await ok("POST", `/api/v3/orgs/${org}/teams`, {
          ...as(owner),
          body: { name: "Searchers" },
        });
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/teams/searchers/memberships/${tm.name}`,
          as(owner),
        );
        await ok("POST", "/api/repos", {
          ...as(owner),
          body: { owner: org, name: "teamonly" },
        });
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/teams/searchers/repos/${org}/teamonly`,
          { ...as(owner), body: { permission: "pull" } },
        );
        const rq = <T = Search>(who: Account, text: string) =>
          call<T>(
            "GET",
            `/api/v3/search/repositories?q=${encodeURIComponent(text)}`,
            as(who),
          );
        eq(
          (await call("GET", `/api/v3/repos/${org}/teamonly`, as(nm))).status,
          404,
          "non-team member can't read it",
        );
        await eventually(
          async () =>
            (await rq<Polled<Search>>(tm, `teamonly org:${org}`)).json?.items
              ?.map((i) => i.full_name)
              .join() === `${org}/teamonly`,
          "team member finds it",
        );
        eq(
          (await rq(nm, `teamonly org:${org}`)).json.total_count,
          0,
          "org member off the team",
        );
        eq(
          (await rq(nm, `teamonly repo:${org}/teamonly`)).status,
          422,
          "org member off the team naming it",
        );
        eq(
          (await rq(olga, `teamonly org:${org}`)).json.total_count,
          0,
          "outsider",
        );
      },
    );
    // The subrequest audit (charter: fixed per invocation; local dev doesn't enforce it): every
    // search route driven at its worst case, its count read from the counter header (a missing
    // header fails) and held to the ceiling it was measured at. A route not listed fails.
    // Why each is fixed: program repo, projects/search/notebooks/gateway.md ("Subrequest audit").
    await check(
      "search: subrequests at the worst cases, per route, against fixed ceilings",
      async () => {
        const A = `aud-${R}`;
        await ok("POST", "/api/repos", {
          body: { name: A, writers: [alice.name], readers: [rita.name] },
        });
        const five = [R, S, M, I, A]
          .map((n) => `repo:acceptance/${n}`)
          .join(" "); // MAX_REPO_QUALIFIERS
        // Measured at these worst cases. Code, commits and issues are per repository: the caller's
        // verify + one Repo DO call per repo: (which checks access itself) + for code and commits one
        // engine call, so repo:x5 is 7 at most, fixed by MAX_REPO_QUALIFIERS. Without repo: they're a
        // 422 after no call; issues about the caller or its agents come from its inbox instead.
        // Repositories: the caller's verify + their home Tenant; with repo:, authorizeAll (caller +
        // 5 Repo DOs + owner) + the home Tenant + DB_ACCOUNTS (public facts).
        const CEILINGS: Record<string, number> = {
          "GET /search/code": 0,
          "GET /search/code repo:x5": 7,
          "GET /search/code (text-match, page 2)": 3,
          "GET /search/repositories": 2,
          "GET /search/repositories repo:x5": 9,
          "GET /search/commits": 0,
          "GET /search/commits repo:x5": 7,
          "GET /search/issues": 0,
          "GET /search/issues repo:x5": 6,
          "GET /search/issues is:issue": 2,
          "GET /search/issues involves:@me": 3,
          "GET /search/issues author:<own agent>": 4,
          "GET /search/index/:repo": 2,
          "GET /search/index/:owner/:name": 2,
          "POST /search/reindex": 2,
          "GET /search (web, code)": 1,
          "GET /search (web, issues)": 1,
          // Involving you on the web: the shell, your repositories (its repo: scope, the five most recent), the search.
          "GET /search (web, code) [web]": 3,
          "GET /search (web, issues) [web]": 4,
        };
        const costs: Record<string, number> = {};
        const cost = (
          route: string,
          r: Resp,
          header = "x-githost-subrequests",
        ) => {
          const h = r.headers.get(header);
          expect(
            h !== null && /^\d+$/.test(h),
            `${route}: no ${header} header (${r.status})`,
          );
          costs[route] = Math.max(costs[route] ?? 0, Number(h));
        };
        const get = (
          route: string,
          path: string,
          who: Principal,
          headers: Record<string, string> = {},
        ) =>
          call("GET", path, {
            auth: bearer(who),
            headers,
          }).then((r) => (cost(route, r), r));
        const q = (s: string) => encodeURIComponent(s);
        await get(
          "GET /search/code",
          `/api/v3/search/code?q=zebra_unicorn&per_page=100`,
          rita,
        );
        await get(
          "GET /search/code repo:x5",
          `/api/v3/search/code?q=${q(`zebra_unicorn ${five}`)}&per_page=100`,
          rita,
        );
        await get(
          "GET /search/code (text-match, page 2)",
          `/api/v3/search/code?q=${q(`zebra_unicorn repo:${S}`)}&per_page=1&page=2`,
          rita,
          { accept: "application/vnd.github.text-match+json" },
        );
        for (const kind of ["repositories", "commits", "issues"]) {
          await get(
            `GET /search/${kind}`,
            `/api/v3/search/${kind}?q=${R}&per_page=100&sort=updated`,
            rita,
          );
          await get(
            `GET /search/${kind} repo:x5`,
            `/api/v3/search/${kind}?q=${q(`${R} ${five}`)}&per_page=100`,
            rita,
          );
        }
        await get(
          "GET /search/issues is:issue",
          `/api/v3/search/issues?q=${q(`${iw} is:issue repo:${I}`)}&per_page=100`,
          rita,
        );
        // Without repo:, the caller's own involvement: verify + readable repositories + Inbox (+ DB_ACCOUNTS for an agent's login).
        await get(
          "GET /search/issues involves:@me",
          `/api/v3/search/issues?q=${q(`${R} involves:@me is:open`)}&per_page=100`,
          rita,
        );
        await get(
          "GET /search/issues author:<own agent>",
          `/api/v3/search/issues?q=${q(`${R} author:${rita.name}x`)}&per_page=100`,
          rita,
        );
        await get("GET /search/index/:repo", `/api/v3/search/index/${S}`, rita);
        await get(
          "GET /search/index/:owner/:name",
          `/api/v3/search/index/acceptance/${S}`,
          rita,
        );
        // Reindex enqueues one page (REINDEX_PAGE repositories, one sendBatch); the admin reads them all.
        const ri = await call("POST", "/api/v3/search/reindex", {});
        eq(ri.status, 202, `reindex ${ri.text}`);
        cost("POST /search/reindex", ri);
        const webSearches: readonly (readonly [route: string, path: string])[] =
          [
            ["GET /search (web, code)", `/search?q=zebra_unicorn&type=code`],
            ["GET /search (web, issues)", `/search?q=${iw}&type=issues`],
          ];
        for (const [route, path] of webSearches) {
          const r = await ui(path);
          expect(r.status === 200, `${path}: ${r.status}`);
          cost(route, r);
          cost(`${route} [web]`, r, "x-githost-web-subrequests");
        }
        console.log(`  search subrequests: ${JSON.stringify(costs)}`);
        for (const [route, n] of Object.entries(costs)) {
          const ceiling = CEILINGS[route];
          expect(
            ceiling !== undefined,
            `${route}: no ceiling (unaudited route)`,
          );
          expect(
            n <= ceiling,
            `${route}: ${n} subrequests, ceiling ${ceiling}`,
          );
        }
      },
    );
  } // part "search"
  part(null);

  if (server !== null)
    await check(
      "serve: stopping it leaves no state directory behind (nothing writes there after it's removed)",
      async () => {
        const state = /state in (\S+?)\)/.exec(
          readFileSync(join(tmp, "serve.log"), "utf8"),
        )?.[1];
        expect(state !== undefined, "serve didn't say where its state is");
        process.kill(-server.pid!, "SIGTERM");
        // serve's group (pnpm and serve) is gone once serve has stopped its children and removed the state.
        const alive = () => {
          try {
            process.kill(-server.pid!, 0);
            return true;
          } catch (e) {
            return (e as NodeJS.ErrnoException).code === "EPERM";
          }
        };
        const t = Date.now();
        while (alive() && Date.now() - t < 15_000)
          await new Promise((r) => setTimeout(r, 100));
        expect(!alive(), "serve still running 15 s after SIGTERM");
        serverPid = null;
        expect(!existsSync(state), `left ${state} behind`);
        await new Promise((r) => setTimeout(r, 1000));
        expect(
          !existsSync(state),
          `${state} came back after serve stopped (a child still writing)`,
        );
      },
    );
  // Every Durable Object invocation this run made, from serve's log (before tmp goes).
  if (server !== null)
    await doAuditCheck(t, readFileSync(join(tmp, "serve.log"), "utf8"));
  // Collab's audit: every collab route any part called, and the collab queue's jobs from serve's
  // log (so it needs the host this run started, and runs before tmp goes).
  if (part("collab") && server !== null)
    await collabAuditCheck(t, readFileSync(join(tmp, "serve.log"), "utf8"));
  rmSync(tmp, { recursive: true, force: true });
  await auditCheck({ check, expect });
  for (const [what, xs] of Object.entries(lags)) {
    xs.sort((a, b) => a - b);
    console.log(
      `lag ${what} (ms, write returned → visible): n=${xs.length} median=${xs[xs.length >> 1]} max=${xs[xs.length - 1]}`,
    );
  }
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}
interface Blame {
  ranges: { lines: number; commit: string }[];
  commits: Record<
    string,
    { message: string; account?: { login: string } | null }
  >;
  lines: number;
  cached?: boolean;
}
type HlLine = [string, string][] | null;
interface CompareFile {
  path: string;
  filename: string;
  status: string;
  oldPath: string | null;
  patch: string;
  hl?: HlLine[];
}
interface Compare {
  status: string;
  aheadBy: number;
  behindBy: number;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  merge_base_commit: { sha: string };
  commits: { message: string }[];
  files: CompareFile[];
}
interface V3Tree {
  sha: string;
  tree: { path: string; sha: string }[];
  truncated: boolean;
}
interface V3Blob {
  sha: string;
  node_id: string;
  size: number;
  encoding: string;
  content: string;
  url: string;
}
interface V3Commit {
  commit: { message: string };
  pushed_by?: { agent: string };
  files: { filename: string; status: string; previous_filename?: string }[];
}
interface Readme {
  name: string;
  path: string;
  markup: string;
  truncated: boolean;
  html: string;
  encoding: string;
  content: string;
}
interface Branch {
  name: string;
  default: boolean;
  ahead: number;
  behind: number;
  countsCapped: boolean;
  account?: { login: string } | null;
  pull?: { number: number; state: string } | null;
}
interface BranchPage {
  default: string;
  total: number;
  branches: Branch[];
}
// Code reads (docs/api/pulls.md, "Code"): history by path, blame, compare, archives, and the GitHub
// v3 shapes, checked against git itself on a repo with edits, a rename, a branch and a merge.
async function codeReads({
  alice,
  rita,
  olga,
}: {
  alice: Principal;
  rita: Principal;
  olga: Principal;
}) {
  const R = `code${Date.now().toString(36)}`;
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [alice.name], readers: [rita.name] },
  });
  const w = join(tmp, "code");
  await git(tmp, "init", "-q", "-b", "main", w);
  const put = (p: string, s: string | Buffer) => writeFileSync(join(w, p), s);
  const commit = async (msg: string) => {
    await git(w, "add", "-A");
    await git(w, "commit", "-qm", msg);
    return git(w, "rev-parse", "HEAD");
  };
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(w, "d"));
  put("a.txt", "one\ntwo\nthree\n");
  put("d/b.txt", "b\n");
  put("bin.dat", Buffer.from([0, 1, 2, 3]));
  await commit("c1");
  put("a.txt", "one\nTWO\nthree\nfour\n");
  await commit("c2 edits a");
  put("d/b.txt", "b2\n");
  await commit("c3 edits b");
  await git(w, "checkout", "-qb", "feat");
  put("c.txt", "c\n");
  await commit("f1 adds c");
  await git(w, "checkout", "-q", "main");
  put("a.txt", "zero\none\nTWO\nthree\nfour\n");
  await commit("c4 edits a");
  await git(w, "mv", "d/b.txt", "d/renamed.txt");
  await commit("c5 renames b");
  await git(w, "merge", "-q", "--no-ff", "-m", "m1 merges feat", "feat");
  await git(w, "tag", "v1");
  await git(w, "push", "-q", remote(R, alice), "main", "feat", "v1");
  const A = `/api/repos/${R}`;
  const V = `/api/v3/repos/acceptance/${R}`;
  const as = { auth: bearer(rita) };
  const subjects = async (...args: string[]) =>
    (await git(w, "log", "--format=%s", ...args)).split("\n").filter(Boolean);
  const sub = (r: { headers: Headers }) =>
    Number(r.headers.get("x-githost-subrequests"));

  await check("code: history by path matches git log -- <path>", async () => {
    for (const p of ["a.txt", "d", "c.txt", "d/renamed.txt"]) {
      const r = await call<{ message: string }[]>(
        "GET",
        `${A}/commits?ref=main&path=${encodeURIComponent(p)}`,
        as,
      );
      eq(
        r.json.map((c) => c.message.trim()),
        await subjects("main", "--", p),
        `history of ${p}`,
      );
      expect(sub(r) <= 6, `subrequests ${sub(r)}`);
    }
    // Paging by cursor: one commit per page, following Link.
    const seen: string[] = [];
    let next: string | null = `${A}/commits?ref=main&path=a.txt&limit=1`;
    while (next !== null) {
      const r: Resp<{ message: string }[]> = await call("GET", next, as);
      seen.push(...r.json.map((c) => c.message.trim()));
      next =
        /<([^>]+)>; rel="next"/.exec(r.headers.get("link") ?? "")?.[1] ?? null;
    }
    eq(seen, await subjects("main", "--", "a.txt"), "paged history");
  });
  await check(
    "code: blame matches git blame, cached, with ranges",
    async () => {
      const r = await call<Blame>("GET", `${A}/blame?ref=main&path=a.txt`, as);
      expect(r.status === 200, `blame ${r.status} ${r.text}`);
      const b = r.json;
      const lines: string[] = [];
      for (const h of b.ranges) {
        const commit = must(b.commits[h.commit], `blame commit ${h.commit}`);
        for (let i = 0; i < h.lines; i++) lines.push(commit.message.trim());
      }
      const want = (
        await git(w, "blame", "--line-porcelain", "main", "--", "a.txt")
      )
        .split("\n")
        .filter((l) => l.startsWith("summary "))
        .map((l) => l.slice(8));
      eq(lines, want, "blame by line");
      eq(b.lines, 5, "lines");
      // auth, state, engine, + 1 Repo DO call joining provenance (docs/api/record.md "Provenance").
      expect(sub(r) <= 6, `subrequests ${sub(r)}`);
      eq(
        (await ok<Blame>("GET", `${A}/blame?ref=main&path=a.txt`, as)).cached,
        true,
        "second blame cached",
      );
      const part = await ok<Blame>(
        "GET",
        `${A}/blame?ref=main&path=a.txt&ranges=2-3`,
        as,
      );
      eq(
        part.ranges.reduce((n, h) => n + h.lines, 0),
        2,
        "ranged blame lines",
      );
      eq(
        (await call("GET", `${A}/blame?ref=main&path=nope`, as)).status,
        404,
        "blame of a missing file",
      );
      eq(
        (await call("GET", `${A}/blame?ref=main&path=a.txt&ranges=3-1`, as))
          .status,
        400,
        "bad ranges",
      );
    },
  );
  await check(
    "code: compare between refs (status, counts, commits oldest first, files)",
    async () => {
      const c = await ok<Compare>(
        "GET",
        `${A}/compare?base=${await git(w, "rev-parse", "feat~1")}&head=feat`,
        as,
      );
      eq(
        [
          c.status,
          c.aheadBy,
          c.behindBy,
          c.commits.map((x) => x.message.trim()),
          c.files.map((f) => [f.path, f.status]),
        ],
        ["ahead", 1, 0, ["f1 adds c"], [["c.txt", "added"]]],
        "ahead",
      );
      const d = await ok<Compare>(
        "GET",
        `${A}/compare?base=feat&head=${await git(w, "rev-parse", "main^1")}`,
        as,
      );
      eq([d.status, d.aheadBy, d.behindBy], ["diverged", 2, 1], "diverged");
      eq(
        d.commits.map((x) => x.message.trim()),
        ["c4 edits a", "c5 renames b"],
        "oldest first",
      );
      eq(
        d.files.map((f) => [f.path, f.status, f.oldPath]),
        [
          ["a.txt", "modified", null],
          ["d/renamed.txt", "renamed", "d/b.txt"],
        ],
        "files",
      );
      eq(
        (await ok<Compare>("GET", `${A}/compare?base=main&head=main`, as))
          .status,
        "identical",
        "identical",
      );
    },
  );
  await check(
    "code: archives stream from R2 and unpack to the tree",
    async () => {
      for (const ext of ["tar.gz", "zip"]) {
        const r = await fetch(`${BASE}${A}/archive/v1.${ext}`, {
          headers: { authorization: bearer(rita) },
        });
        expect(r.status === 200, `${ext}: ${r.status}`);
        expect(sub(r) <= 6, `${ext} subrequests ${sub(r)}`);
        expect(
          (r.headers.get("content-disposition") ?? "").includes(
            `${R}-v1.${ext}`,
          ),
          "filename",
        );
        const f = join(tmp, `a.${ext}`);
        writeFileSync(f, Buffer.from(await r.arrayBuffer()));
        const list =
          ext === "zip"
            ? (await sh("unzip", ["-Z1", f])).stdout
            : (await sh("tar", ["-tzf", f])).stdout;
        const files = list
          .split("\n")
          .filter((l) => l !== "" && !l.endsWith("/"))
          .sort();
        eq(
          files,
          ["a.txt", "bin.dat", "c.txt", "d/renamed.txt"].map(
            (p) => `${R}-v1/${p}`,
          ),
          `${ext} entries`,
        );
      }
      const again = await fetch(`${BASE}${A}/archive/v1.tar.gz`, {
        headers: { authorization: bearer(rita) },
      });
      await again.arrayBuffer();
      eq(
        again.headers.get("x-githost-archive-cached"),
        "true",
        "second archive reuses the stored one",
      );
      eq(
        (await call("GET", `${A}/archive/nope.zip`, as)).status,
        404,
        "unknown ref",
      );
    },
  );
  await check(
    "v3: contents (dir, file, raw), git trees and blobs",
    async () => {
      const dir = await ok<{ type: string; path: string }[]>(
        "GET",
        `${V}/contents/`,
        as,
      );
      eq(
        dir.map((e) => [e.type, e.path]),
        [
          ["file", "a.txt"],
          ["file", "bin.dat"],
          ["file", "c.txt"],
          ["dir", "d"],
        ],
        "root listing",
      );
      const f = await ok<{
        type: string;
        encoding: string;
        content: string;
        sha: string;
      }>("GET", `${V}/contents/a.txt?ref=feat`, {
        auth: `token ${rita.token}`,
      });
      eq(
        [
          f.type,
          f.encoding,
          Buffer.from(f.content, "base64").toString(),
          f.sha,
        ],
        [
          "file",
          "base64",
          "one\nTWO\nthree\nfour\n",
          await git(w, "rev-parse", "feat:a.txt"),
        ],
        "file",
      );
      const raw = await call("GET", `${V}/contents/bin.dat`, {
        ...as,
        headers: { accept: "application/vnd.github.raw+json" },
      });
      eq([...Buffer.from(raw.text, "latin1")], [0, 1, 2, 3], "raw");
      eq(
        (
          await call<{ message: string } | null>(
            "GET",
            `${V}/contents/nope`,
            as,
          )
        ).json?.message,
        "Not Found",
        "missing path",
      );
      const t = await ok<V3Tree>("GET", `${V}/git/trees/main?recursive=1`, as);
      const lsTree = (await git(w, "ls-tree", "-r", "-t", "main"))
        .split("\n")
        .map((l) => l.split("\t")[1])
        .sort(defaultOrder);
      eq(
        t.tree.map((e) => e.path),
        lsTree,
        "recursive tree",
      );
      eq(t.sha, await git(w, "rev-parse", "main^{tree}"), "tree sha");
      // The engine writes the body now and the Worker streams it: byte for byte what the Worker's
      // own JSON.stringify wrote before (oldTreeBody), flat and recursive.
      for (const q of ["", "?recursive=1"]) {
        const r = await call("GET", `${V}/git/trees/main${q}`, as);
        eq(
          [r.status, r.headers.get("content-type")],
          [200, "application/json; charset=utf-8"],
          `git/trees${q}`,
        );
        expect(
          r.text === (await oldTreeBody(w, "main", q !== "", `${BASE}${V}`)),
          `git/trees${q}: not the old bytes: ${r.text.slice(0, 300)}`,
        );
      }
      eq(
        (
          await call<{ message: string } | null>(
            "GET",
            `${V}/git/trees/${"0".repeat(40)}`,
            as,
          )
        ).json?.message,
        "Not Found",
        "missing tree",
      );
      eq(
        (
          await call(
            "GET",
            `${V}/git/trees/${await git(w, "rev-parse", "main:a.txt")}`,
            as,
          )
        ).status,
        404,
        "a blob is not a tree",
      );
      // At the cap: 100,002 entries (one blob shared; a path with quotes, a backslash, a tab, a
      // control character and non-ASCII, which serde_json must escape as JSON.stringify does) truncate at 100,000, in the engine's walk order.
      const big = `${R}-big`;
      await ok("POST", "/api/repos", {
        body: { name: big, writers: [alice.name], readers: [rita.name] },
      });
      const bw = join(tmp, "big-tree");
      await git(tmp, "init", "-q", "-b", "main", bw);
      const files = Array.from(
        { length: 100_000 },
        (_, i) => `M 100644 :1 d/f${String(i).padStart(6, "0")}\n`,
      ).join("");
      const stream = `blob\nmark :1\ndata 2\nx\ncommit refs/heads/main\ncommitter T <t@x> 0 +0000\ndata 3\nbig\nM 100644 :1 a.txt\nM 100644 :1 "w/q\\"b\\\\s\\tt\\001\u00e9\u{1F600}"\n${files}done\n`;
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["fast-import", "--quiet", "--done"], {
        cwd: bw,
        input: stream,
        maxBuffer: 1 << 26,
      });
      await git(bw, "push", "-q", remote(big, alice), "main");
      const BV = `/api/v3/repos/acceptance/${big}`;
      const bt = await call<V3Tree | null>(
        "GET",
        `${BV}/git/trees/main?recursive=1`,
        as,
      );
      eq(
        [bt.status, bt.json?.tree.length, bt.json?.truncated],
        [200, 100_000, true],
        "recursive tree at the cap",
      );
      expect(
        bt.text === (await oldTreeBody(bw, "main", true, `${BASE}${BV}`)),
        "truncated git/trees: not the old bytes",
      );
      rmSync(bw, { recursive: true, force: true });
      const blob = await ok<V3Blob>(
        "GET",
        `${V}/git/blobs/${await git(w, "rev-parse", "main:a.txt")}`,
        as,
      );
      eq(
        Buffer.from(blob.content, "base64").toString(),
        "zero\none\nTWO\nthree\nfour\n",
        "blob",
      );
      // Streamed through the Worker: the same object as JSON (GitHub's fields) and raw.
      const binSha = await git(w, "rev-parse", "main:bin.dat");
      const bj = await ok<V3Blob>("GET", `${V}/git/blobs/${binSha}`, as);
      eq(
        [
          bj.sha,
          bj.node_id,
          bj.size,
          bj.encoding,
          [...Buffer.from(bj.content, "base64")],
          bj.url.endsWith(`/git/blobs/${binSha}`),
        ],
        [binSha, binSha, 4, "base64", [0, 1, 2, 3], true],
        "blob JSON",
      );
      const br = await call("GET", `${V}/git/blobs/${binSha}`, {
        ...as,
        headers: { accept: "application/vnd.github.raw" },
      });
      eq(
        [br.status, [...Buffer.from(br.text, "latin1")]],
        [200, [0, 1, 2, 3]],
        "blob raw",
      );
      eq(
        (await call("GET", `${V}/git/blobs/${"0".repeat(40)}`, as)).status,
        404,
        "missing blob",
      );
    },
  );
  await check(
    "v3: commits (sha, path, Link pages), one commit, compare, tarball/zipball",
    async () => {
      const all = await subjects("main");
      const got: string[] = [];
      let next: string | null = `${V}/commits?sha=main&per_page=3`;
      while (next !== null) {
        const r: Resp<V3Commit[]> = await call(
          "GET",
          next.replace(BASE, ""),
          as,
        );
        expect(r.status === 200, `commits ${r.status} ${r.text}`);
        got.push(...r.json.map((c) => c.commit.message));
        next =
          /<([^>]+)>; rel="next"/.exec(r.headers.get("link") ?? "")?.[1] ??
          null;
      }
      eq(got, all, "all commits via Link");
      eq(
        (
          await ok<V3Commit[]>(
            "GET",
            `${V}/commits?sha=main&per_page=3&page=2`,
            as,
          )
        ).map((c) => c.commit.message),
        all.slice(3, 6),
        "page=2",
      );
      const byPath = await ok<V3Commit[]>("GET", `${V}/commits?path=a.txt`, as);
      eq(
        byPath.map((c) => c.commit.message),
        await subjects("main", "--", "a.txt"),
        "by path",
      );
      eq(
        must(byPath[0], "the latest commit on a.txt").pushed_by?.agent,
        alice.name,
        "pushed_by",
      );
      const c5 = await ok<V3Commit>(
        "GET",
        `${V}/commits/${await git(w, "rev-parse", "main^1")}`,
        as,
      );
      eq(
        [
          c5.commit.message,
          c5.files.map((f) => [f.filename, f.status, f.previous_filename]),
        ],
        ["c5 renames b", [["d/renamed.txt", "renamed", "d/b.txt"]]],
        "one commit",
      );
      const cmp = await ok<Compare>("GET", `${V}/compare/feat...main`, as);
      eq(
        [
          cmp.status,
          cmp.ahead_by,
          cmp.behind_by,
          cmp.total_commits,
          cmp.merge_base_commit.sha,
        ],
        ["ahead", 3, 0, 3, await git(w, "rev-parse", "feat")],
        "compare",
      );
      eq(
        cmp.files.map((f) => f.filename),
        ["a.txt", "d/renamed.txt"],
        "compare files",
      );
      for (const [kind, type] of [
        ["tarball", "application/x-gzip"],
        ["zipball", "application/zip"],
      ] as const) {
        const r = await fetch(`${BASE}${V}/${kind}/v1`, {
          headers: { authorization: bearer(rita) },
        });
        await r.arrayBuffer();
        eq([r.status, r.headers.get("content-type")], [200, type], kind);
      }
    },
  );
  await check(
    "code: compare's hl=1 gives per-line tokens that spell each line; none over the cap, without hl=1, or on v3",
    async () => {
      await git(w, "checkout", "-qb", "hl");
      const evil =
        'const a = "<script>alert(1)</script>";\n// "><img src=x onerror=alert(1)>\n';
      put("x.ts", "export const n = 1;\n");
      put("huge.ts", "export const n = 1;\n".repeat(7000)); // 140 KB: over the 128 KiB highlight cap
      await commit("hl base");
      put("x.ts", `export const n = 2;\n${evil}`);
      put("huge.ts", "export const n = 2;\n".repeat(7000));
      await commit("hl edits");
      await git(w, "push", "-q", remote(R, alice), "hl");
      await git(w, "checkout", "-q", "main");
      const b = await git(w, "rev-parse", "hl~1");
      const c = await ok<Compare>(
        "GET",
        `${A}/compare?base=${b}&head=hl&hl=1`,
        as,
      );
      const x = c.files.find((f) => f.path === "x.ts")!;
      const lines = x.patch.split("\n");
      if (lines.at(-1) === "") lines.pop();
      expect(
        Array.isArray(x.hl) && x.hl.length === lines.length,
        `hl per patch line: ${JSON.stringify(x.hl)}`,
      );
      x.hl.forEach((t, i) => {
        if (t === null) return;
        eq(
          t.map((p) => p[1]).join(""),
          must(lines[i], `patch line ${i}`).slice(1),
          `line ${i} spelled`,
        );
        for (const [cls] of t)
          expect(cls === "" || /^t-[a-z]$/.test(cls), `class ${cls}`);
      });
      eq(x.hl[0], null, "hunk header");
      expect(
        x.hl.some(
          (t) =>
            t !== null &&
            t.some(([cls, s]) => cls === "t-s" && s.includes("<script>")),
        ),
        "the string token holds <script> as text",
      );
      expect(
        x.hl.some(
          (t) => t !== null && t.some(([, s]) => s.includes("onerror")),
        ),
        "the comment line is tokens too",
      );
      eq(
        c.files.find((f) => f.path === "huge.ts")!.hl,
        undefined,
        "over the cap: plain",
      );
      eq(
        (
          await ok<Compare>("GET", `${A}/compare?base=${b}&head=hl`, as)
        ).files.find((f) => f.path === "x.ts")!.hl,
        undefined,
        "no hl without hl=1",
      );
      eq(
        (await ok<Compare>("GET", `${V}/compare/${b}...hl`, as)).files.find(
          (f) => f.filename === "x.ts",
        )!.hl,
        undefined,
        "no hl on v3",
      );
    },
  );
  await check(
    "code: a blob over 1 MiB has its size and no content (the Worker doesn't hold it); raw has every byte",
    async () => {
      await git(w, "checkout", "-qb", "big");
      const big = "0123456789abcdef\n".repeat(96 * 1024); // 1.5 MiB of text
      put("big.txt", big);
      await commit("big file");
      await git(w, "push", "-q", remote(R, alice), "big");
      await git(w, "checkout", "-q", "main");
      const r = await call<{
        size: number;
        content: string | null;
        binary: boolean;
      }>("GET", `${A}/blob?ref=big&path=big.txt`, as);
      eq(
        [r.status, r.json.size, r.json.content, r.json.binary],
        [200, big.length, null, false],
        "large blob",
      );
      const small = await call<{ content: string; encoding: string }>(
        "GET",
        `${A}/blob?ref=big&path=a.txt`,
        as,
      );
      eq(
        [small.json.content, small.json.encoding],
        [await git(w, "show", "big:a.txt").then((t) => t + "\n"), "utf-8"],
        "small blob inline",
      );
      const raw = await fetch(`${BASE}${A}/raw?ref=big&path=big.txt`, {
        headers: { authorization: bearer(rita) },
      });
      eq((await raw.arrayBuffer()).byteLength, big.length, "raw bytes");
    },
  );
  await check("v3: outsiders get 404, anonymous 401", async () => {
    eq(
      (await call("GET", `${V}/contents/a.txt`, { auth: bearer(olga) })).status,
      404,
      "outsider",
    );
    eq(
      (await call("GET", `${V}/contents/a.txt`, { auth: null })).status,
      401,
      "anonymous",
    );
    eq(
      (await call("GET", `${A}/blame?path=a.txt`, { auth: bearer(olga) }))
        .status,
      404,
      "outsider blame",
    );
  });
  await check(
    "code: README rendered and sanitized, relative links to this host's pages",
    async () => {
      await git(w, "checkout", "-qb", "docs");
      put(
        "README.md",
        "# Title\n\nSee [a](a.txt), [the dir](d), [top](#title) and [x](javascript:alert(1)).\n\n![logo](img.png)\n\n<script>alert(1)</script><img src=x onerror=alert(1)>\n\n- [x] done\n",
      );
      put("img.png", Buffer.from("89504e470d0a1a0a", "hex"));
      put("run.sh", "#!/bin/sh\necho hi\n");
      put("page.html", "<script>alert(1)</script>\n");
      put("blob.dat", Buffer.from([0x61, 0x00, 0x62, 0x0a]));
      put("d/README.txt", "plain <b>text</b>\n");
      put(
        "d/guide.md",
        "# Guide\n\nBack [up](../a.txt).\n\n```mermaid\ngraph TD; A-->B\n```\n",
      );
      await commit("docs: readme");
      await git(w, "push", "-q", remote(R, alice), "docs");
      await git(w, "checkout", "-q", "main");
      const r = await call<Readme>("GET", `${A}/readme?ref=docs`, as);
      expect(r.status === 200, `readme ${r.status} ${r.text}`);
      expect(sub(r) <= 5, `subrequests ${sub(r)}`);
      const m = r.json;
      eq(
        [m.name, m.path, m.markup, m.truncated],
        ["README.md", "README.md", "markdown", false],
        "readme fields",
      );
      const h = m.html;
      expect(h.includes('<h1 id="user-content-title">'), `heading id: ${h}`);
      expect(
        /href="\/acceptance\/[^"]+\/blob\?ref=[^"]*&amp;path=a\.txt"/.test(h),
        `blob link: ${h}`,
      );
      expect(
        /href="\/acceptance\/[^"]+\/tree\?ref=[^"]*&amp;path=d"/.test(h),
        `tree link: ${h}`,
      );
      expect(h.includes('href="#user-content-title"'), `fragment link: ${h}`);
      expect(
        /src="\/api\/repos\/[^"]+\/raw\?ref=[^"]*&amp;path=img\.png"/.test(h),
        `image: ${h}`,
      );
      expect(!/<script|onerror|javascript:/.test(h), `sanitized: ${h}`);
      const t = await call<Readme>("GET", `${A}/readme?ref=docs&path=d`, as);
      eq(
        [t.json.name, t.json.markup, t.json.html],
        ["README.txt", "text", "<pre>plain &lt;b&gt;text&lt;/b&gt;\n</pre>"],
        "text README",
      );
      eq(
        (await call("GET", `${A}/readme?ref=main`, as)).status,
        404,
        "no README on main",
      );
      // Any Markdown file renders, links from its own directory; other files are a 422.
      const g = await call<Readme>(
        "GET",
        `${A}/readme?ref=docs&path=d%2Fguide.md`,
        as,
      );
      expect(sub(g) <= 5, `subrequests ${sub(g)}`);
      eq(
        [g.status, g.json.name, g.json.path, g.json.markup],
        [200, "guide.md", "d/guide.md", "markdown"],
        "readme of a Markdown file",
      );
      expect(
        /href="\/acceptance\/[^"]+\/blob\?ref=[^"]*&amp;path=a\.txt"/.test(
          g.json.html,
        ),
        `link from the file's directory: ${g.json.html}`,
      );
      expect(
        g.json.html.includes('<code class="language-mermaid">'),
        `mermaid block kept for the island: ${g.json.html}`,
      );
      const f = await call(
        "GET",
        `${A}/readme?ref=docs&path=d%2FREADME.txt`,
        as,
      );
      eq(f.status, 422, "readme of a non-Markdown file");
      const md = await call("GET", `${A}/readme?ref=main&path=README.md`, as);
      eq(md.status, 404, "readme of a file that isn't there");
      const img = await call("GET", `${A}/raw?ref=docs&path=img.png`, as);
      eq(
        [
          img.headers.get("content-type"),
          img.headers.get("x-content-type-options"),
          img.headers.get("cross-origin-resource-policy"),
          img.headers.get("content-security-policy"),
        ],
        [
          "image/png",
          "nosniff",
          "same-origin",
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        ],
        "raw image headers: its own sandboxing policy, never the pages'",
      );
      // Text shows as text whatever its extension (never runs); a NUL in the first 8000 bytes
      // makes a file binary, as git decides; every raw answer keeps the sandbox.
      for (const [path, type, body] of [
        ["run.sh", "text/plain; charset=utf-8", "#!/bin/sh\necho hi\n"],
        [
          "page.html",
          "text/plain; charset=utf-8",
          "<script>alert(1)</script>\n",
        ],
        ["blob.dat", "application/octet-stream", "a\0b\n"],
      ] as const) {
        const r = await call("GET", `${A}/raw?ref=docs&path=${path}`, as);
        eq(
          [
            r.status,
            r.headers.get("content-type"),
            r.headers.get("x-content-type-options"),
            r.headers.get("content-security-policy"),
            r.text,
          ],
          [
            200,
            type,
            "nosniff",
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            body,
          ],
          `raw ${path}`,
        );
      }
      // The image proxy's answers carry their own sandboxing policy too (an unsigned URL: no fetch).
      const proxied = await fetch(
        `${BASE}/-/img/AAAAAAAAAAAAAAAAAAAAAA/aHR0cHM6Ly94Lm9yZy9h`,
      );
      eq(
        [proxied.status, proxied.headers.get("content-security-policy")],
        [
          403,
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
        ],
        "image proxy: its own sandboxing policy",
      );
      await proxied.arrayBuffer();
      // A page: the site-wide policy (Astro's, with its script hashes) and the gateway's
      // frame-ancestors, both in effect.
      const home = await fetch(`${BASE}/`, { headers: { cookie: "" } });
      const meta =
        /<meta http-equiv="content-security-policy" content="([^"]*)"/.exec(
          await home.text(),
        );
      const policy = `${home.headers.get("content-security-policy") ?? ""}; ${meta?.[1] ?? ""}`;
      expect(
        [
          "frame-ancestors 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "img-src 'self' data: blob:",
        ].every((d) => policy.includes(d)) &&
          /script-src 'self'( 'sha256-[^']+')*/.test(policy),
        `a page's policy: ${policy}`,
      );
      const v = await call<Readme>("GET", `${V}/readme?ref=docs`, as);
      eq(
        [v.status, v.json.name, v.json.encoding],
        [200, "README.md", "base64"],
        "v3 readme",
      );
      expect(
        Buffer.from(v.json.content, "base64").toString().startsWith("# Title"),
        "v3 readme content",
      );
      const vh = await call("GET", `${V}/readme?ref=docs`, {
        ...as,
        headers: { accept: "application/vnd.github.html" },
      });
      expect(
        vh.text.startsWith('<div id="readme" class="markdown-body"><h1'),
        `v3 html: ${vh.text.slice(0, 80)}`,
      );
      eq(
        (await call<Readme>("GET", `${V}/readme/d?ref=docs`, as)).json.name,
        "README.txt",
        "v3 readme in a directory",
      );
      eq((await call("GET", `${V}/readme`, as)).status, 404, "v3 no README");
    },
  );
  await check(
    "code: branches page — default first, ahead/behind, tip author's account, open pull, paged, fixed cost",
    async () => {
      // A branch one commit ahead of main, authored as alice (githost's own address names her).
      await git(w, "checkout", "-qb", "topic", "main");
      put("t.txt", "t\n");
      await git(w, "add", "-A");
      await git(
        w,
        "commit",
        "-qm",
        "t1 on topic",
        `--author=T <${alice.name}@githost>`,
      );
      await git(w, "push", "-q", remote(R, alice), "topic");
      await git(w, "checkout", "-q", "main");
      const pr = await ok<{ number: number }>("POST", `${A}/pulls`, {
        auth: bearer(alice),
        body: { title: "Topic", head: "topic", base: "main" },
      });
      const r = await call<BranchPage>("GET", `${A}/branches?per_page=100`, as);
      expect(r.status === 200, `branches ${r.status} ${r.text}`);
      expect(sub(r) <= 7, `subrequests ${sub(r)}`);
      const heads = (await git(w, "ls-remote", "--heads", remote(R, alice)))
        .split("\n")
        .filter(Boolean).length;
      eq(
        [r.json.default, r.json.total, r.json.branches.length],
        ["refs/heads/main", heads, heads],
        "default and total",
      );
      const b0 = must(r.json.branches[0], "the first branch");
      eq([b0.name, b0.default], ["refs/heads/main", true], "default first");
      const by = Object.fromEntries(
        r.json.branches.map((b) => [b.name.slice(11), b]),
      );
      const t = must(by.topic, "branch topic");
      eq(
        [
          t.ahead,
          t.behind,
          t.countsCapped,
          t.account?.login,
          t.pull?.number,
          t.pull?.state,
        ],
        [1, 0, false, alice.name, pr.number, "open"],
        "topic",
      );
      const count = async (range: string) =>
        Number(await git(w, "rev-list", "--count", range));
      const feat = must(by.feat, "branch feat");
      eq(
        [feat.ahead, feat.behind],
        [await count("main..feat"), await count("feat..main")],
        "feat against main",
      );
      eq([feat.pull, feat.account], [null, null], "feat: no pull, no account");
      // The refs listing marks a branch whose tip is a pull request's head ("Compare & pull request" skips it).
      const listed = Object.fromEntries(
        (
          await ok<{ name: string; pull?: number }[]>(
            "GET",
            `/api/repos/${R}/refs`,
            as,
          )
        ).map((x) => [x.name, x.pull]),
      );
      eq(
        [listed["refs/heads/topic"], listed["refs/heads/feat"]],
        [pr.number, undefined],
        "refs: pull on topic only",
      );
      // Pages: one branch per page, following Link, give every branch once.
      const seen: string[] = [];
      let next: string | null = `${A}/branches?per_page=1`;
      while (next !== null) {
        const p: Resp<BranchPage> = await call("GET", next, as);
        seen.push(...p.json.branches.map((b) => b.name));
        next =
          /<([^>]+)>; rel="next"/.exec(p.headers.get("link") ?? "")?.[1] ??
          null;
      }
      eq(
        seen,
        r.json.branches.map((b) => b.name),
        "paged branches",
      );
      // Blame names an account where the author's email does, and null where it doesn't.
      const bl = await ok<Blame>("GET", `${A}/blame?ref=topic&path=t.txt`, as);
      eq(
        Object.values(bl.commits).map((c) => c.account?.login),
        [alice.name],
        "blame account",
      );
      eq(
        Object.values(
          (await ok<Blame>("GET", `${A}/blame?ref=main&path=a.txt`, as))
            .commits,
        ).every((c) => c.account === null),
        true,
        "blame: no account",
      );
      eq(
        (await call("GET", `${A}/branches`, { auth: bearer(olga) })).status,
        404,
        "outsider branches",
      );
    },
  );
  await check(
    "v3 code reads revalidate: 304 for If-None-Match without the engine, a new ETag once the ref moves",
    async () => {
      const reval = async (
        path: string,
        headers: Record<string, string> = {},
      ) => {
        const a = await call("GET", path, { ...as, headers });
        eq(a.status, 200, `${path} first`);
        const etag = a.headers.get("etag");
        expect(etag !== null, `${path}: ETag`);
        const b = await call("GET", path, {
          ...as,
          headers: { ...headers, "if-none-match": etag },
        });
        eq(b.status, 304, `${path} revalidated`);
        expect(
          sub(b) < sub(a),
          `${path}: 304 costs ${sub(b)}, the 200 ${sub(a)}`,
        );
        return etag;
      };
      const tree = await ok<V3Tree>("GET", `${V}/git/trees/main`, as);
      const blob = tree.tree.find((e) => e.path === "a.txt")!.sha;
      for (const p of [
        `${V}/contents/a.txt?ref=main`,
        `${V}/git/trees/main`,
        `${V}/git/trees/${tree.sha}`,
        `${V}/git/blobs/${blob}`,
        `${V}/commits/main`,
        `${V}/compare/feat...main`,
        `${V}/readme?ref=docs`,
      ])
        await reval(p);
      // By sha: auth only (no Repo state).
      const bt = await call("GET", `${V}/git/blobs/${blob}`, as);
      eq(
        (
          await call("GET", `${V}/git/blobs/${blob}`, {
            ...as,
            headers: { "if-none-match": bt.headers.get("etag")! },
          })
        ).headers.get("x-githost-subrequests"),
        String(sub(bt) - 2),
        "blob 304: auth only",
      );
      // The Accept header is part of the version: raw and JSON don't share a validator.
      const json = await reval(`${V}/contents/a.txt?ref=main`);
      const raw = await call("GET", `${V}/contents/a.txt?ref=main`, {
        ...as,
        headers: {
          accept: "application/vnd.github.raw+json",
          "if-none-match": json,
        },
      });
      eq(raw.status, 200, "raw with the JSON ETag");
      // Another reader gets their own validator.
      eq(
        (
          await call("GET", `${V}/contents/a.txt?ref=main`, {
            auth: bearer(alice),
            headers: { "if-none-match": json },
          })
        ).status,
        200,
        "another caller",
      );
      // The ref moves: the old ETag no longer matches.
      put("a.txt", "moved\n");
      await commit("c6 moves main");
      await git(w, "push", "-q", remote(R, alice), "main");
      const moved = await call("GET", `${V}/contents/a.txt?ref=main`, {
        ...as,
        headers: { "if-none-match": json },
      });
      eq(moved.status, 200, "after a push");
      const etag = moved.headers.get("etag");
      expect(etag !== null && etag !== "" && etag !== json, "a new ETag");
    },
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
