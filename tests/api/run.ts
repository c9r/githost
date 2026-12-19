#!/usr/bin/env node
// End-to-end tests of the JSON API (docs/API.md) with real git clients.
//   [PORT=<port>] node tests/api/run.ts --serve   (starts the host on PORT, or a free port)
//   PORT=8790 ACCEPTANCE_TOKEN=t node tests/api/run.ts   (against a host already running)
//   ... --shard core,ci | --skip core,ci   (only those parts | all but those; the setup and, with
//   --serve, the final checks always run).
//   Parts, in run order: see PARTS. Without --shard or --skip, every part, in order.
// Node built-ins only. Exit status 0 iff every check passes.
import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeRunner } from "./fake-runner.ts";
import { listenPushService } from "../push/service.ts";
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
  must,
  type Call,
  type Helpers,
  type Ok,
  type Principal,
  type Resp,
} from "./types.ts";
import { defaultOrder } from "./order.ts";
import type { AddressInfo } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import { startSystem } from "./system.ts";
import { systemHelpers } from "./on-system.ts";
import { unthrottle } from "./unthrottle.ts";
import { addressOf } from "./addresses.ts";

// The API shapes this file reads (only the fields it reads), named where `ok<…>` / `call<…>` take them.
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
  /** An issue search item's repository (GitHub's issue items have no `repository`). */
  repository_url: string;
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
interface LogRow {
  ref: string;
  reason: string;
  pull_request: number;
  agent: string;
  old: string;
  new: string;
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
  subject: { type: string; title: string };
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
/** The acceptance interface's token. */
const ACCEPTANCE_TOKEN = envOr("ACCEPTANCE_TOKEN", "api-test-token");
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-api-"));
// Printed first, so a run killed outright (SIGKILL, which no handler sees) can be cleaned up by path.
console.log(`scratch: ${tmp}`);
// Whatever ends the run (success, a failure that throws, or TERM/INT/HUP from whoever stopped it),
// the server's process group is stopped and the scratch directory goes with it: a stopped run
// mustn't leave a server or its state behind.
// system.ts stops serve's process group on exit; the scratch directory goes too.
process.on("exit", () => {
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
  "goal",
  "agent-browser",
  "record",
  "conversations",
  "files",
  "paths",
  "scoped",
  "mcp",
  "plugin",
  "wakes",
  "roles",
  "messages",
  "oauth",
  "hooks",
  "settle",
  "fetch",
  "own-hosts",
  "repo-hooks",
];
// No part reads what an earlier one left: v3 makes its own repository's events.
// search needs accounts no more: its old checks read accounts' 60 repositories (rita past search's
// cap of 50) and its signed-in page fetch; on the system it makes what it reads.
const NEEDS: Record<string, string[]> = {};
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
  // GitHub's second cap, which the engine keeps too (crates/engine/src/code.rs MAX_TREE_BYTES):
  // the walk stops before an entry whose JSON, and a comma, would take the entries past 7 MB.
  byteCap = 7_000_000,
) {
  const root = await git(cwd, "rev-parse", `${rev}^{tree}`);
  // Each entry as GitHub's JSON, in walk order, with its bytes counted for the 7 MB cap.
  const out: { path: string; json: string }[] = [];
  let bytes = 0;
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
      // The engine stops before an entry past either cap, so a tree of exactly `cap` isn't truncated.
      if (out.length >= cap) {
        truncated = true;
        break walk;
      }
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
      const json = JSON.stringify({
        path,
        mode,
        type,
        sha: oid,
        ...(type === "blob"
          ? {
              size: size === "-" ? 0 : Number(size),
              url: `${api}/git/blobs/${oid}`,
            }
          : type === "tree"
            ? { url: `${api}/git/trees/${oid}` }
            : {}),
      });
      const n = Buffer.byteLength(json) + 1;
      if (bytes + n > byteCap) {
        truncated = true;
        break walk;
      }
      bytes += n;
      if (recursive && type === "tree") stack.push([path, oid]);
      out.push({ path, json });
    }
  }
  if (recursive)
    out.sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    );
  return `{"sha":"${root}","url":${JSON.stringify(`${api}/git/trees/${root}`)},"tree":[${out
    .map((e) => e.json)
    .join(",")}],"truncated":${truncated}}`;
}

// The host's helpers (on-system.ts), bound once serve:system is up.
let call: Call;
let ok: Ok;
let until: Helpers["until"];
let basic: Helpers["basic"];
let bearer: Helpers["bearer"];
let remote: Helpers["remote"];
let mkRepo: Helpers["mkRepo"];
const lags: Record<string, number[]> = {};

async function main() {
  // CI: a fake runner at RUNNER_URL (serve-system takes it instead of starting its own); ci.ts plays its side.
  const runner = await startFakeRunner();
  process.env.RUNNER_URL = runner.url;
  process.env.INTERNAL_SECRET = runner.secret;
  // A push service standing in for the browser vendors' (tests/push/service.ts): edits.ts plays its phone.
  const push = await listenPushService();
  const system = await startSystem({
    tmp,
    port: PORT,
    token: ACCEPTANCE_TOKEN,
    env: {
      GITHOST_TEST_RECEIVERS: "1",
      RUNNER_SECRET: runner.secret,
      GITHOST_PUSH_ORIGINS: push.svc.origin,
      // The inbox settles at a tenth of production's waits (repo's NOTIFY_SETTLE): what waits on a
      // settle (watches, mcp, retire) waits seconds, not minutes. The settle part serves its own.
      GITHOST_NOTIFY_SETTLE: process.env.GITHOST_NOTIFY_SETTLE ?? "0.1",
    },
  });
  const server = system;
  const R = `api${Date.now().toString(36)}`;
  const h: Helpers = systemHelpers({
    system,
    acceptanceToken: ACCEPTANCE_TOKEN,
    port: PORT,
    R,
    tmp,
    runner,
    check,
  });
  ({ call, ok, until, basic, bearer, remote, mkRepo } = h);
  // Every principal the parts make is lifted past the rate limits (tests/api/unthrottle.ts): the
  // parts write in bulk through these few accounts. The defaults are tests/api/limits.ts's.
  // Lifting them is the administrator's own write, one for each, so they come first.
  await unthrottle(call, server.admin.login);
  const mk = h.mk;
  const alice = await mk("alice"); // writer, unscoped
  const bob = await mk("bob"); // writer scoped to refs/heads/bob/**
  const rita = await mk("rita"); // reader
  const olga = await mk("olga"); // outsider
  const hana = await mk("hana", "user", true); // admin human
  await mkRepo(R, {
    writers: [alice.name, { name: bob.name, refs: ["refs/heads/bob/**"] }],
    readers: [rita.name],
    protected: ["main"],
  });
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");

  // ---- part "core": the review flow on repository R (its checks build on each other) ----
  if (part("core")) {
    // GitHub's shapes, as the system serves them (only the fields these checks read).
    interface V3Pull {
      number: number;
      title: string;
      state: string;
      review_state: string;
      revision?: number;
      head: { sha: string };
      user: { login: string };
      merged: boolean;
      merge_commit_sha: string | null;
      merged_by: { login: string } | null;
      merge_method?: string | null;
      mergeable: boolean | null;
      mergeable_state: string;
      merge_blockers?: Blocker[];
    }
    interface V3Merge {
      merged: boolean;
      sha: string;
      conflicts?: string[];
      merge_blockers?: Blocker[];
    }
    /** An event as /api/events gives it (docs/api/events.md, "An event"). */
    interface SysEv {
      id: string;
      type: string;
      actor: { login: string } | null;
      repo: { name: string };
      payload: {
        action?: string;
        ref?: string;
        comment?: { body: string };
        pull_request?: { number: number; merged?: boolean };
        number?: number;
      };
    }
    interface SysFeed {
      events: SysEv[];
      cursor?: string;
      older?: string | null;
    }
    const full = `acceptance/${R}`;
    const V = `/api/v3/repos/${full}`;
    const enc = encodeURIComponent;
    // hana, the person, is R's admin (on the old host she was the site's, which counted there; a
    // site administrator holds no role on acceptance's repositories here).
    await ok("PUT", `/api/admin/repos/${enc(full)}/grants/${enc(hana.name)}`, {
      body: { role: "admin" },
    });
    // R is made empty with main protected, and a refs/for push needs its base, as on GitHub. So
    // main starts at an empty root commit, c0, under the setup's c1, pushed while hana lifts the
    // rule; the rule comes back as the old host's: one approval of the head, stale ones dismissed.
    await ok("DELETE", `${V}/branches/main/protection`, { auth: bearer(hana) });
    const emptyTree = await git(
      work,
      "hash-object",
      "-w",
      "-t",
      "tree",
      "/dev/null",
    );
    const c0 = await git(work, "commit-tree", "-m", "init", emptyTree);
    const c1 = await git(
      work,
      "commit-tree",
      "-p",
      c0,
      "-m",
      "first",
      await git(work, "rev-parse", "HEAD^{tree}"),
    );
    await git(work, "reset", "-q", "--hard", c1);
    await git(work, "push", "-q", remote(R, alice), `${c0}:refs/heads/main`);
    await ok("PUT", `${V}/branches/main/protection`, {
      auth: bearer(hana),
      body: {
        required_status_checks: null,
        enforce_admins: true,
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          dismiss_stale_reviews: true,
        },
        restrictions: null,
      },
    });
    const log = () => ok<LogRow[]>("GET", `/acceptance/repos/${R}/log`);
    const mainTip = async () =>
      (
        await ok<{ object: { sha: string } }>(
          "GET",
          `${V}/git/ref/heads/main`,
          {
            auth: bearer(rita),
          },
        )
      ).object.sha;
    const openPulls = () =>
      ok<V3Pull[]>("GET", `${V}/pulls?state=open`, { auth: bearer(alice) });
    const pullOf = (n: number) =>
      ok<V3Pull>("GET", `${V}/pulls/${n}`, { auth: bearer(rita) });
    const feed = (q: string, who: Principal) =>
      ok<SysFeed>("GET", `/api/events?${q}`, { auth: bearer(who) });
    await check("protected branch refuses a direct push", async () => {
      const r = await sh(
        "git",
        ["push", remote(R, alice), "HEAD:refs/heads/main"],
        work,
      );
      expect(
        r.code !== 0 && /protected/.test(r.stderr),
        `expected refusal, got ${r.code} ${r.stderr}`,
      );
    });
    if (process.env.GITHOST_DEV_CLOCK !== "1")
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
    let rid = 0;
    await check(
      "push to refs/for/main opens a pull request, says so, and creates no ref clients see",
      async () => {
        const pushed = await sh(
          "git",
          ["push", "-o", "title=Add a", remote(R, alice), "HEAD:refs/for/main"],
          work,
        );
        eq(pushed.code, 0, `push: ${pushed.stderr}`);
        const pulls = await ok<V3Pull[]>("GET", `${V}/pulls`, {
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
        // GitHub's ref list: main, and the pull request's head; never a refs/for ref.
        const refs = await ok<{ ref: string }[]>("GET", `${V}/git/refs`, {
          auth: basic(alice),
        });
        eq(
          refs.map((r) => r.ref).filter((r) => !r.startsWith("refs/pull/")),
          ["refs/heads/main"],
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
          ls.includes(`refs/pull/${rid}/head`) &&
            !ls.includes("refs/reviews/") &&
            !ls.includes("refs/for/"),
          `ls-remote: ${ls}`,
        );
        // The old check also found the head as a ref/log row, refs/pull/<n>/head with reason
        // pull_request. Here a pull request's head is the pull request's (head.sha, user, both
        // checked above), not a ref update: the ref log (/acceptance/repos/:name/log, GitHub's
        // /activity) holds branch and tag updates only, as GitHub's activity does.
        eq(
          (await log()).map((x) => x.ref),
          ["refs/heads/main"],
          "the ref log: only main's seeding push",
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
    // /api/pulls (the cross-repository pull request index) went with the old /api/repos shapes
    // (tests/parity G-464): the open pull requests are GitHub's GET …/pulls above, and search's
    // is:pr. What stays checked: the removed routes answer 404, not a deprecation.
    await check(
      "the removed /api/pulls, /api/reviews and /api/repos/:repo/reviews answer 404, not deprecated",
      async () => {
        // Asked with fetch, not call(): these aren't routes, so no audit should count them.
        const gone: [string, string, unknown?][] = [
          ["GET", `/api/pulls?state=open&repo=${R}`],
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
      "a push carries at most 20 refs/for refs: 20 open 20 pull requests; 21 are refused whole",
      async () => {
        // The old check also read the receive-pack's x-githost-subrequests (at most 12): the
        // system has no such header; git's routes declare their subrequests and the runtime holds
        // them (tests/parity G-git-5).
        const F = await mkRepo(`${R}-rf`, {
          writers: [alice.name],
          readers: [rita.name],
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
            `/api/v3/repos/${F}/pulls?state=all&per_page=100`,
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
        const r = await sh(
          "git",
          ["push", remote(F, alice), ...specs.slice(0, 20)],
          w,
        );
        eq(r.code, 0, `20 refs/for refs: ${r.stderr.slice(-400)}`);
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
          const r = await call("POST", `${V}/pulls/${rid}/reviews`, {
            auth: bearer(a),
            body: { event: "APPROVE" },
          });
          eq(r.status, want, `${a.name} approves: ${r.text.slice(0, 200)}`);
        }
        const rc = await call("POST", `${V}/pulls/${rid}/reviews`, {
          auth: bearer(bob),
          body: { event: "REQUEST_CHANGES", body: "no" },
        });
        eq(rc.status, 403, "scoped writer requests changes");
        eq(
          (
            await ok<Review[]>("GET", `${V}/pulls/${rid}/reviews`, {
              auth: bearer(rita),
            })
          ).length,
          0,
          "no review recorded",
        );
      },
    );
    await check("reader comments; feed shows it to the author", async () => {
      await ok("POST", `${V}/pulls/${rid}/comments`, {
        auth: bearer(rita),
        body: {
          body: "please add b",
          path: "a.txt",
          line: 2,
          side: "RIGHT",
          commit_id: c1,
        },
      });
      const isIt = (x: SysEv) => x.type === "PullRequestReviewCommentEvent";
      const f = await until(
        () => feed(`repo=${enc(full)}&limit=100`, alice),
        (f) => f.events.some(isIt),
        "the comment in the author's feed",
      );
      const e = f.events.find(isIt);
      expect(
        e !== undefined &&
          e.payload.comment?.body === "please add b" &&
          e.actor?.login === rita.name &&
          e.payload.pull_request?.number === rid,
        `event ${JSON.stringify(e)}`,
      );
    });
    // POST /api/session and its cookie are gone: api takes bearer credentials only (tests/parity
    // A-54, A-626). A person's session is a bearer credential of its own (Principal.session). What
    // the old check guarded stays: a cookie, sent cross-site, authorizes no write.
    await check(
      "a person's session is a bearer credential; a cross-site cookie authorizes no write (REST, GraphQL)",
      async () => {
        const me = await ok<{ login: string; type: string }>(
          "GET",
          "/api/v3/user",
          {
            auth: `Bearer ${must(hana.session, "hana's session")}`,
          },
        );
        eq([me.login, me.type], [hana.name, "User"], "the session's account");
        const cookie = {
          cookie: `githost_session=${hana.session}`,
          origin: "http://evil.example",
        };
        const csrf = await call("POST", `${V}/issues/${rid}/comments`, {
          auth: null,
          headers: cookie,
          body: { body: "cross-site" },
        });
        expect(
          csrf.status === 401 || csrf.status === 403,
          `cross-site cookie post: ${csrf.status}`,
        );
        eq(
          (
            await ok<{ body: string }[]>("GET", `${V}/issues/${rid}/comments`, {
              auth: bearer(rita),
            })
          ).filter((c) => c.body === "cross-site").length,
          0,
          "no comment made",
        );
        const gqlCsrf = await call("POST", "/api/graphql", {
          auth: null,
          headers: cookie,
          body: {
            query:
              "mutation RepositoryCreate($input: CreateRepositoryInput!) { createRepository(input: $input) { repository { name } } }",
            variables: { input: { name: `csrf-${R}`, visibility: "PRIVATE" } },
          },
        });
        expect(
          gqlCsrf.status === 401 || gqlCsrf.status === 403,
          `cross-site cookie GraphQL mutation: ${gqlCsrf.status} ${gqlCsrf.text.slice(0, 200)}`,
        );
        eq(
          (
            await call("GET", `/api/v3/repos/${hana.name}/csrf-${R}`, {
              auth: bearer(hana),
            })
          ).status,
          404,
          "no repository made",
        );
      },
    );
    await check(
      "human approves and merges (fast-forward), attributed to them",
      async () => {
        const as = { auth: bearer(hana) };
        // main is protected (one approval of the head), so an unapproved
        // merge is blocked, even for an admin, and the pull request says why.
        const early = await call<V3Merge>("PUT", `${V}/pulls/${rid}/merge`, {
          ...as,
          body: {},
        });
        eq(early.status, 405, `unapproved merge: ${early.text.slice(0, 300)}`);
        const reviewsRule = (bs: Blocker[] | undefined) =>
          (bs ?? []).some((b) => b.rule === "required_pull_request_reviews");
        expect(
          reviewsRule((await pullOf(rid)).merge_blockers),
          "the pull request's merge_blockers name the reviews rule",
        );
        // docs/api/repositories.md promises the 405 carries merge_blockers too; it's checked after
        // the merge, so the flow that builds on it goes on.
        const earlyNamed = reviewsRule(early.json.merge_blockers);
        await ok("POST", `${V}/pulls/${rid}/reviews`, {
          ...as,
          body: { event: "APPROVE" },
        });
        // GitHub's merge (the default) always makes a merge commit; a fast-forward is a rebase of
        // a pull request already on its base (docs/api/pulls.md).
        const m = await ok<V3Merge>("PUT", `${V}/pulls/${rid}/merge`, {
          ...as,
          body: { merge_method: "rebase" },
        });
        eq([m.merged, m.sha], [true, c1], "merge");
        eq(await mainTip(), c1, "main fast-forwarded to the head");
        const pr = await pullOf(rid);
        eq(
          [
            pr.review_state,
            pr.merged,
            pr.merge_commit_sha,
            pr.merged_by?.login,
            pr.merge_method,
          ],
          ["merged", true, c1, hana.name, "rebase"],
          "merged pull request",
        );
        const last = must((await log()).at(-1), "the log's last row");
        eq(
          [last.agent, last.ref, last.new],
          [hana.name, "refs/heads/main", c1],
          "log",
        );
        expect(
          earlyNamed,
          `the unapproved merge's 405 has no merge_blockers: ${early.text}`,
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
    // The old check also read each ref's viewerCanPush from /api/repos/:repo/refs. No route on the
    // system carries a per-ref push permission (GitHub's REST has none, and GraphQL's
    // Ref.refUpdateRule isn't served); who may push where is checked over git, by the protected
    // branch's refusal and the scoped writer's check above.
    await check("the UI's can() fields: permissions on the repo", async () => {
      const perms = async (a: Principal) =>
        (await ok<Perms>("GET", V, { auth: bearer(a) })).permissions;
      eq(
        await perms(alice),
        { admin: false, maintain: false, push: true, triage: true, pull: true },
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
    });
    await check("outsider sees nothing", async () => {
      eq((await call("GET", V, { auth: bearer(olga) })).status, 404, "repo");
      eq(
        (
          await ok<unknown[]>("GET", "/api/v3/user/repos", {
            auth: bearer(olga),
          })
        ).length,
        0,
        "list",
      );
      // A repository the caller can't read is 404 to the feed, as a missing one (docs/api/events.md).
      eq(
        (
          await call("GET", `/api/events?repo=${enc(full)}`, {
            auth: bearer(olga),
          })
        ).status,
        404,
        "events",
      );
    });
    // The old /api/repos/:repo/{tree,blob,raw,commits} reads are GitHub's contents and commits here.
    // Its tree/commits (each entry's last commit) and highlight were the old pages' own; the web
    // reads repo's /code for them now, and no API route serves them (tests/parity G-464).
    await check("read API: contents, raw, commits, one commit", async () => {
      const as = { auth: bearer(rita) };
      const t = await ok<{ name: string; type: string; size: number }[]>(
        "GET",
        `${V}/contents/?ref=main`,
        as,
      );
      eq(
        t.map((e) => [e.name, e.type, e.size]),
        [["a.txt", "file", 14]],
        "tree",
      );
      const b = await ok<{ content: string; encoding: string }>(
        "GET",
        `${V}/contents/a.txt?ref=main`,
        as,
      );
      eq(
        [Buffer.from(b.content, "base64").toString(), b.encoding],
        ["one\ntwo\nthree\n", "base64"],
        "blob",
      );
      const raw = await call("GET", `${V}/contents/a.txt?ref=${c1}`, {
        ...as,
        headers: { accept: "application/vnd.github.raw+json" },
      });
      eq(raw.text, "one\ntwo\nthree\n", "raw");
      const cs = await ok<{ sha: string; pushed_by?: { agent: string } }[]>(
        "GET",
        `${V}/commits?sha=main`,
        as,
      );
      const top = must(cs[0], "the commit");
      eq(
        cs.map((c) => c.sha),
        [c1, c0],
        "commits",
      );
      const c = await ok<{
        files: { filename: string; status: string; additions: number }[];
      }>("GET", `${V}/commits/${c1}`, as);
      const f0 = must(c.files[0], "the commit's file");
      eq(
        [f0.filename, f0.status, f0.additions],
        ["a.txt", "added", 3],
        "commit diff",
      );
      eq(
        (await call("GET", `${V}/contents/nope?ref=main`, as)).status,
        404,
        "missing file",
      );
      // Last, so the rest is checked whatever it says: c1 came in by alice's refs/for push, and
      // pushed_by is whose push first brought a commit in (docs/api/provenance.md).
      eq(top.pushed_by?.agent, alice.name, "c1's pushed_by");
    });
    // Diverge: main gets a change on line 1 (via a pull request), a second edits line 3: a clean merge.
    const other = join(tmp, "o");
    await git(tmp, "clone", "-q", remote(R, alice), other);
    // hana approves and merges: the protected main asks for an approval by someone other than the author.
    const approveAndMerge = (n: number, body: object) =>
      ok("POST", `${V}/pulls/${n}/reviews`, {
        auth: bearer(hana),
        body: { event: "APPROVE" },
      }).then(() =>
        call<V3Merge>("PUT", `${V}/pulls/${n}/merge`, {
          auth: bearer(hana),
          body,
        }),
      );
    await check(
      "diverged pull request merges with a merge commit",
      async () => {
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
        const open = await openPulls();
        eq(open.length, 2, "two open pull requests");
        for (const r of open.sort((x, y) => x.number - y.number)) {
          const m = await approveAndMerge(r.number, { merge_method: "merge" });
          eq(
            [m.status, m.json.merged],
            [200, true],
            `merge #${r.number}: ${m.text.slice(0, 200)}`,
          );
          const pr = await pullOf(r.number);
          eq(
            [pr.review_state, pr.merged],
            ["merged", true],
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
      },
    );
    await check("conflicting pull request reports conflicts", async () => {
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
      const id = must((await openPulls())[0], "the open pull request").number;
      // mergeable is null until githost has checked, a moment after the head moves (docs/api/pulls.md).
      const detail = await until(
        () => pullOf(id),
        (p) => p.mergeable !== null,
        "mergeability",
      );
      eq(
        [detail.mergeable, detail.mergeable_state],
        [false, "dirty"],
        "mergeable",
      );
      expect(
        (detail.merge_blockers ?? []).some(
          (b) => b.rule === "conflict" && b.hint.includes("a.txt"),
        ),
        `the pull request's conflict blocker names a.txt: ${JSON.stringify(detail.merge_blockers)}`,
      );
      // And the refused merge itself names them (docs/api/pulls.md: 405 with "conflicts": [path]).
      const m = await approveAndMerge(id, {});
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
    await check(
      "re-push updates the pull request and resets approval",
      async () => {
        const approvedAt = await git(work, "rev-parse", "HEAD");
        await git(work, "fetch", "-q", remote(R, alice), "main");
        await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
        writeFileSync(join(work, "a.txt"), "ONE\ntwo\nTHREE\nfour\n");
        await git(work, "commit", "-qam", "resolved");
        const push = () =>
          git(
            work,
            "push",
            "-q",
            "-o",
            "topic=t3",
            remote(R, alice),
            "HEAD:refs/for/main",
          );
        // A repack racing the push refuses it with "push again" (apps/repo/src/git/git-receive.ts,
        // packs rewritten during the push), and git's client does as told: once more, the same push.
        await push().catch((e: Error) => {
          if (!e.message.includes("push again")) throw e;
          return push();
        });
        const open = await openPulls();
        const o0 = must(open[0], "the open pull request");
        eq([open.length, o0.review_state], [1, "open"], "updated pull request");
        // GitHub's review names the head it judged (commit_id), where the old one had a revision.
        const rs = await ok<(Review & { commit_id: string })[]>(
          "GET",
          `${V}/pulls/${o0.number}/reviews`,
          { auth: bearer(alice) },
        );
        eq(
          rs.map((r) => [r.state, r.commit_id]),
          [["DISMISSED", approvedAt]],
          "the earlier approval (of the first head) dismissed",
        );
      },
    );
    await check(
      "events: paging back, the long poll, one actor's events",
      async () => {
        // The old feed's names, as GitHub's events: ref.updated a PushEvent, pull_request a
        // PullRequestEvent, and the reviews' two.
        const want = [
          "PushEvent",
          "PullRequestEvent",
          "PullRequestReviewEvent",
          "PullRequestReviewCommentEvent",
        ];
        const q = `repo=${enc(full)}`;
        const all = await until(
          () => feed(`${q}&limit=100`, rita),
          (a) => want.every((t) => a.events.some((e) => e.type === t)),
          "the repository's events",
        );
        // One act, one event: no push event for a pull request's internal head ref. (The old
        // feed's review.* aliases were its own names; GitHub's types replaced them.)
        expect(
          !all.events.some(
            (e) =>
              e.type === "PushEvent" &&
              /^refs\/(reviews|pull)\//.test(e.payload.ref ?? ""),
          ),
          "a push event for an internal ref",
        );
        // Paging back, two at a time, to the newest four. A page leaves out what GitHub has no event
        // for after it's read, so it can be short or empty while older goes on.
        const back: string[] = [];
        for (let at: string | null | undefined, n = 0; n < 50; n++) {
          const page: SysFeed = await feed(
            `${q}&limit=2${at == null ? "" : `&before=${enc(at)}`}`,
            rita,
          );
          expect(page.events.length <= 2, "a page holds at most its limit");
          back.unshift(...page.events.map((e) => e.id));
          at = page.older;
          if (back.length >= 4 || at == null) break;
        }
        eq(
          back.slice(-4),
          all.events.slice(-4).map((e) => e.id),
          "paged back",
        );
        // The long poll wakes on the next event: an answer may come back empty before the wait is
        // up (docs/api/events.md), so follow the cursor until the comment shows.
        const prId = must(
          all.events.find((e) => e.type === "PullRequestEvent")?.payload
            .pull_request?.number ??
            all.events.find((e) => e.type === "PullRequestEvent")?.payload
              .number,
          "a pull request's number",
        );
        // The cursor is the repository feed's, so the wait is on that feed (q).
        const waiting = feed(
          `${q}&after=${enc(must(all.cursor, "cursor"))}&wait=25`,
          rita,
        );
        await new Promise((r) => setTimeout(r, 500));
        // hana comments, not alice: the author's own comment would mark her thread read, and the
        // notifications check below reads it unread.
        await ok("POST", `${V}/issues/${prId}/comments`, {
          auth: bearer(hana),
          body: { body: "ping" },
        });
        let w = await waiting;
        for (
          let i = 0;
          i < 3 && !w.events.some((e) => e.payload.comment?.body === "ping");
          i++
        )
          w = await feed(
            `${q}&after=${enc(must(w.cursor ?? all.cursor, "cursor"))}&wait=25`,
            rita,
          );
        expect(
          w.events.some(
            (e) =>
              e.type === "IssueCommentEvent" &&
              e.payload.comment?.body === "ping",
          ),
          `long-poll ${JSON.stringify(w).slice(0, 400)}`,
        );
        // In R (q): alice's grant is the acceptance interface's, which her unscoped feed doesn't
        // reach (the listings gap, checked below).
        const act = await feed(`${q}&actor=${enc(rita.name)}&limit=100`, alice);
        expect(
          act.events.length > 0 &&
            act.events.every((e) => e.actor?.login === rita.name),
          `activity ${JSON.stringify(act).slice(0, 300)}`,
        );
      },
    );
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
        const grant = (role: string) =>
          ok("PUT", `/api/admin/repos/${enc(full)}/grants/${enc(alice.name)}`, {
            body: { role },
          });
        try {
          // Reached through serve's test receivers (GITHOST_TEST_RECEIVERS): delivery refuses loopback.
          const url = `http://r${(srv.address() as AddressInfo).port}.receiver.test/hook`;
          const H = `${V}/hooks`;
          eq(
            (await call("GET", H, { auth: bearer(rita) })).status,
            404,
            "reader can't see hooks",
          );
          // Hooks need admin on the repository, as on GitHub; alice is its writer.
          const wst = (
            await call("POST", H, {
              auth: bearer(alice),
              body: { name: "web", config: { url } },
            })
          ).status;
          expect(wst === 403 || wst === 404, `writer can't add hooks: ${wst}`);
          await grant("admin");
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
          await git(
            work,
            "push",
            "-q",
            remote(R, alice),
            "HEAD:refs/heads/hooked",
          );
          // The 5xx's retry comes after the first backoff, a minute (apps/repo/src/webhooks/
          // webhooks-queue.ts BACKOFF, main's too), so the wait for it is longer than the rest's.
          const pushes = await until(
            async () =>
              got.filter((g) => g.headers["x-github-event"] === "push"),
            (xs) => xs.length >= 2,
            "push retried",
            120_000,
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
            ["refs/heads/hooked", true, alice.name, full, sig(second.body)],
            "push payload",
          );
          eq(
            new URL(p.repository.html_url).pathname,
            `/${full}`,
            "repository.html_url is GitHub's /<owner>/<name>",
          );
          // The receiver answers before the attempt is recorded: poll the log until it has it.
          const dlog = await until(
            () =>
              ok<Delivery[]>("GET", `${H}/${hook.id}/deliveries`, {
                auth: bearer(alice),
              }),
            (l) => l.length >= 3,
            "delivery logged",
          );
          eq(
            dlog.slice(0, 3).map((d) => [d.event, d.status_code]),
            [
              ["push", 200],
              ["push", 500],
              ["ping", 200],
            ],
            "delivery log",
          );
          const delivered = must(dlog[0], "the latest delivery");
          await ok(
            "POST",
            `${H}/${hook.id}/deliveries/${delivered.id}/attempts`,
            {
              auth: bearer(alice),
            },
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
            (l) => must(l[0], "the latest delivery").redelivery,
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
          await grant("write");
        }
      },
    );
    await check(
      "notifications: the pull request author's inbox has the reader's comment; mark read",
      async () => {
        // The inbox has other threads of R by now: the commented pull request's ("Add a") is the one.
        const isPull = (t: Thread) =>
          t.repository.full_name === full &&
          t.subject.type === "PullRequest" &&
          t.subject.title === "Add a";
        const list = await until(
          () =>
            ok<Thread[]>("GET", "/api/v3/notifications", {
              auth: bearer(alice),
            }),
          (l) => l.some(isPull),
          "inbox",
        );
        const t = must(list.find(isPull), "the pull request's thread");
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
    // The old /api/repos and /api/agents lists are GitHub's here: the caller's repositories, and a
    // repository's collaborators (who the old agents list showed a reader: those sharing one).
    await check("repositories and collaborators listings", async () => {
      const rs = await ok<
        {
          full_name: string;
          default_branch: string;
          permissions: Record<string, boolean>;
        }[]
      >("GET", "/api/v3/user/repos", { auth: bearer(bob) });
      const r0 = must(
        rs.find((r) => r.full_name === full),
        `${full} in bob's repositories: ${JSON.stringify(rs.map((r) => r.full_name))}`,
      );
      eq(
        [r0.permissions.push, r0.permissions.admin],
        [true, false],
        "repos: bob's permissions",
      );
      const cs = await ok<{ login: string }[]>(
        "GET",
        `${V}/collaborators?per_page=100`,
        {
          auth: bearer(alice),
        },
      );
      for (const a of [alice, bob, rita])
        expect(
          cs.some((x) => x.login === a.name),
          `collaborators have ${a.name}: ${JSON.stringify(cs.map((x) => x.login))}`,
        );
      expect(!cs.some((x) => x.login === olga.name), "outsider absent");
      // Last, so the rest is checked whatever they say. rita reads R by the acceptance interface's
      // grant (bob's came from the administrator's grants route): GET /user/repos lists
      // "the repositories you can reach", direct grants among them (docs/api/v3.md).
      const ritas = await ok<{ full_name: string }[]>(
        "GET",
        "/api/v3/user/repos",
        {
          auth: bearer(rita),
        },
      );
      // A list's repositories are GitHub's repository objects (docs/api/v3.md, "Repository
      // lists"), default_branch among them.
      eq(
        [r0.default_branch, ritas.some((r) => r.full_name === full)],
        ["main", true],
        "repos: default_branch in the list; R in its reader's list",
      );
    });
    // Merge methods. The t3 pull request (revision 2) is open on top of main: squash it; then
    // rebase a two-commit one over a main that moved. (The old merge also had to answer in at most
    // 16 subrequests by its counter header, which the system doesn't send: its routes declare
    // their subrequests and the runtime holds them, tests/parity G-git-5.)
    const mergeAs = async (id: number, body: object) => {
      const r = await approveAndMerge(id, body);
      expect(
        r.status === 200,
        `merge ${JSON.stringify(body)} → ${r.status} ${r.text}`,
      );
      return r.json;
    };
    await check(
      "squash merge: one commit on the target, authored by the pull request's author, committed by the merger",
      async () => {
        const id = must((await openPulls())[0], "the open pull request").number;
        const bad = await call("PUT", `${V}/pulls/${id}/merge`, {
          auth: bearer(hana),
          body: { merge_method: "octopus" },
        });
        eq(bad.status, 422, "unknown method");
        const old = await mainTip();
        const m = await mergeAs(id, {
          merge_method: "squash",
          commit_title: "Resolve a.txt",
        });
        eq(m.merged, true, "squash");
        const pr = await pullOf(id);
        eq(
          [pr.review_state, pr.merge_commit_sha, pr.merge_method],
          ["merged", m.sha, "squash"],
          "squashed pull request",
        );
        await git(other, "fetch", "-q", remote(R, alice), "main");
        eq(
          await git(other, "log", "-1", "--format=%P|%an|%cn|%s", "FETCH_HEAD"),
          `${old}|${alice.name}|${hana.name}|Resolve a.txt`,
          "squashed commit",
        );
        eq(
          await git(other, "show", "FETCH_HEAD:a.txt"),
          "ONE\ntwo\nTHREE\nfour",
          "squashed content",
        );
        const isClosed = (e: SysEv) =>
          e.type === "PullRequestEvent" &&
          e.payload.action === "closed" &&
          e.payload.pull_request?.number === id;
        const ev = await until(
          () => feed(`repo=${enc(full)}&limit=100`, rita),
          (f) =>
            f.events.some(
              (e) => isClosed(e) && e.payload.pull_request?.merged === true,
            ),
          "the merge's event",
        );
        const last = must((await log()).at(-1), "the log's last row");
        eq(
          [last.agent, last.old, last.new],
          [hana.name, old, m.sha],
          "attributed ref update",
        );
        // Last, so the rest is checked whatever it says: one act, one event. GitHub's merge is one
        // PullRequestEvent, closed with merged: true; a second closed one, without merged, says
        // the pull request was closed unmerged as well.
        eq(
          ev.events
            .filter(isClosed)
            .map((e) => e.payload.pull_request?.merged ?? false),
          [true],
          "the merge's closed events",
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
        const t4 = must((await openPulls())[0], "the open pull request").number;
        // Main moves first (another pull request, merged as a fast-forward).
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
        const t5 = must(
          (await openPulls()).find((r) => r.number !== t4),
          "the second open pull request",
        ).number;
        // A rebase of a pull request already on its base fast-forwards (docs/api/pulls.md): main
        // takes the head itself, nothing replayed. (The old host named the method "fast-forward";
        // here merge_method is the one asked for, rebase.)
        const t5head = (await pullOf(t5)).head.sha;
        const ff = await mergeAs(t5, { merge_method: "rebase" });
        eq(
          [ff.sha, await mainTip(), (await pullOf(t5)).merge_method],
          [t5head, t5head, "rebase"],
          "rebase of a pull request already on the target",
        );
        const old = await mainTip();
        const m = await mergeAs(t4, { merge_method: "rebase" });
        eq((await pullOf(t4)).merge_method, "rebase", "method");
        await git(work, "fetch", "-q", remote(R, alice), "main");
        eq(
          await git(work, "log", "--format=%s|%an|%cn", `${old}..FETCH_HEAD`),
          `add d|T|${hana.name}\nadd c|T|${hana.name}`,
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
        const last = must((await log()).at(-1), "the log's last row");
        eq([last.agent, last.new], [hana.name, m.sha], "attributed ref update");
      },
    );
  } // part "core"

  // ---- part "accounts": orgs, teams, tokens, public repositories, the subrequest budget at scale ----
  if (part("accounts")) {
    let ui: (path: string) => Promise<Resp>; // a signed-in admin's page fetch
    // The shapes this part reads (only the fields it reads).
    interface V3Repo {
      full_name: string;
      name: string;
      default_branch: string;
      pushed_at: string | null;
      private: boolean;
      permissions: Record<string, boolean>;
      role_name?: string;
    }
    interface Membership {
      organization: { login: string };
      role: string;
      state: string;
    }
    interface Activity {
      ref: string;
      actor: { login: string } | null;
    }
    interface FeedEvent {
      type: string;
      repo: { name: string };
    }
    interface Deleted {
      id: number;
      full_name: string;
    }
    const enc = encodeURIComponent;
    /** Every page of a Link-paged list, following rel="next". */
    const allPages = async <T>(path: string, who: Principal): Promise<T[]> => {
      const out: T[] = [];
      let next: string | null = path;
      while (next !== null) {
        const r: Resp<T[]> = await call<T[]>("GET", next.replace(BASE, ""), {
          auth: bearer(who),
        });
        expect(
          r.status === 200,
          `${next} → ${r.status} ${r.text.slice(0, 200)}`,
        );
        out.push(...r.json);
        next =
          /<([^>]+)>; rel="next"/.exec(r.headers.get("link") ?? "")?.[1] ??
          null;
      }
      return out;
    };
    // Plans are off unless serve:system is given plans (tests/api/plans.ts serves a host with them):
    // this host has none, so its plan routes answer 404, and nothing else here meets a limit or a meter.
    // The old clause on the create's x-githost-subrequests is retired: the system sends no counter
    // header; each route declares its bound (apps/api/src/routes.ts) and the runtime holds it (G-git-5).
    await check(
      "plans off without PLANS: the plan routes are 404s; creating repositories and agents and pushing carry on unlimited",
      async () => {
        const pla = await mk("planless", "user");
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
            await call("PUT", `/api/v3/admin/accounts/${enc(pla.name)}/plan`, {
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
        eq(made.status, 201, `a repository: ${made.text.slice(0, 200)}`);
        const agent = await call("POST", "/api/v3/user/agents", {
          auth: bearer(pla),
          body: { name: "pa" },
        });
        eq(agent.status, 201, `an agent: ${agent.text.slice(0, 200)}`);
        const pushed = await sh(
          "git",
          ["push", remote(`${pla.name}/p`, pla), "HEAD:refs/heads/main"],
          work,
        );
        eq(pushed.code, 0, `a push: ${pushed.stderr}`);
      },
    );
    await check(
      "orgs, teams and base roles grant access to owner/name repos over git and the API",
      async () => {
        const uma = await mk("uma", "user");
        const mo = await mk("orgmo", "user");
        const org = `org-${R}`;
        await ok("POST", "/api/orgs", {
          auth: bearer(uma),
          body: { login: org, baseRole: "none" },
        });
        await ok("PUT", `/api/v3/orgs/${org}/memberships/${enc(mo.name)}`, {
          auth: bearer(uma),
          body: { role: "member" },
        });
        await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
          auth: bearer(mo),
          body: { state: "active" },
        });
        eq(
          (
            await call(
              "PUT",
              `/api/v3/orgs/${org}/memberships/${enc(olga.name)}`,
              {
                auth: bearer(mo),
                body: { role: "member" },
              },
            )
          ).status,
          403,
          "member can't add members",
        );
        const made = await ok<V3Repo & { clone_url: string }>(
          "POST",
          `/api/v3/orgs/${org}/repos`,
          { auth: bearer(uma), body: { name: "svc", private: true } },
        );
        eq(
          [made.full_name, new URL(made.clone_url).pathname],
          [`${org}/svc`, `/${org}/svc.git`],
          "owner/name",
        );
        const svc = `/api/v3/repos/${org}/svc`;
        eq(
          (await call("GET", svc, { auth: bearer(mo) })).status,
          404,
          "member with base role none",
        );
        await ok("PATCH", `/api/v3/orgs/${org}`, {
          auth: bearer(uma),
          body: { default_repository_permission: "read" },
        });
        // A member who isn't an owner is told whose it is to change.
        const notOwner = await call<{ message?: string }>(
          "PATCH",
          `/api/v3/orgs/${org}`,
          { auth: bearer(mo), body: { description: "Not mine to say." } },
        );
        eq(
          [notOwner.status, notOwner.json.message],
          [403, "Only an owner of the organization can change it"],
          "a member's change to the organization",
        );
        const asMember = await ok<V3Repo>("GET", svc, { auth: bearer(mo) });
        eq(
          [
            asMember.role_name,
            asMember.permissions.pull,
            asMember.permissions.push,
          ],
          ["read", true, false],
          "base role read",
        );
        const moRemote = remote(`${org}/svc`, mo);
        const r1 = await sh(
          "git",
          ["push", moRemote, "HEAD:refs/heads/main"],
          work,
        );
        expect(
          r1.code !== 0 &&
            /needs the write role \(you have read\)/.test(r1.stderr),
          `reader push: ${r1.stderr}`,
        );
        await ok("POST", `/api/v3/orgs/${org}/teams`, {
          auth: bearer(uma),
          body: { name: "Core" },
        });
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/teams/core/memberships/${enc(mo.name)}`,
          {
            auth: bearer(uma),
          },
        );
        await ok("PUT", `/api/v3/orgs/${org}/teams/core/repos/${org}/svc`, {
          auth: bearer(uma),
          body: { permission: "maintain" },
        });
        eq(
          (await ok<V3Repo>("GET", svc, { auth: bearer(mo) })).role_name,
          "maintain",
          "team grant",
        );
        await git(work, "push", "-q", moRemote, "HEAD:refs/heads/main");
        // The ref log, as GitHub's repository activities: the push is the member's.
        const row = must(
          (
            await ok<Activity[]>("GET", `${svc}/activity`, {
              auth: bearer(uma),
            })
          )[0],
          "the activity row",
        );
        eq(
          [row.actor?.login, row.ref],
          [mo.name, "refs/heads/main"],
          "attributed",
        );
        const clone = join(tmp, "svc");
        await git(
          tmp,
          "clone",
          "-q",
          remote(`${org}/svc`, uma).replace(/\.git$/, ""),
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
        const quinn = await mk("quinn", "user");
        const ray = await mk("ray", "user");
        const org = `qorg-${R}`;
        await ok("POST", "/api/orgs", {
          auth: bearer(quinn),
          body: { login: org },
        });
        await ok("PUT", `/api/v3/orgs/${org}/memberships/${enc(ray.name)}`, {
          auth: bearer(quinn),
          body: { role: "member" },
        });
        await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
          auth: bearer(ray),
          body: { state: "active" },
        });
        const orgsOf = async (who: Principal) =>
          (
            await ok<Membership[]>("GET", "/api/v3/user/memberships/orgs", {
              auth: bearer(who),
            })
          ).map((m) => [m.organization.login, m.role, m.state]);
        eq(await orgsOf(ray), [[org, "member", "active"]], "member's orgs");
        const made = await ok<V3Repo>("POST", `/api/v3/orgs/${org}/repos`, {
          auth: bearer(quinn),
          body: { name: "tmp", private: true },
        });
        const full = made.full_name;
        await ok("POST", `/api/v3/orgs/${org}/teams`, {
          auth: bearer(quinn),
          body: { name: "Ops" },
        });
        await ok("PUT", `/api/v3/orgs/${org}/teams/ops/repos/${full}`, {
          auth: bearer(quinn),
          body: { permission: "push" },
        });
        const teamRepos = async () =>
          (
            await ok<V3Repo[]>("GET", `/api/v3/orgs/${org}/teams/ops/repos`, {
              auth: bearer(ray),
            })
          ).map((x) => [x.full_name, x.role_name]);
        eq(await teamRepos(), [[full, "write"]], "team repos");
        const qRemote = remote(full, quinn);
        await git(work, "push", "-q", qRemote, "HEAD:refs/heads/main");
        eq(
          (await call("DELETE", `/api/v3/repos/${full}`, { auth: bearer(ray) }))
            .status,
          403,
          "a reader can't delete",
        );
        eq(
          (
            await call("DELETE", `/api/v3/repos/${full}`, {
              auth: bearer(quinn),
            })
          ).status,
          204,
          "owner deletes",
        );
        eq(
          (await call("GET", `/api/v3/repos/${full}`, { auth: bearer(quinn) }))
            .status,
          404,
          "gone",
        );
        eq(
          (await sh("git", ["ls-remote", qRemote], work)).code !== 0,
          true,
          "gone over git",
        );
        eq(await teamRepos(), [], "left the team's list");
        // A deleted repository is kept for a restore window with its name held (docs/api/repositories.md,
        // "Deleted repositories"); deleting it for good, signed in, frees the name soon after.
        const kept = must(
          (
            await ok<Deleted[]>("GET", `/api/v3/orgs/${org}/deleted-repos`, {
              auth: `Bearer ${must(quinn.session, "quinn's session")}`,
            })
          ).find((d) => d.full_name === full),
          "the deleted repository",
        );
        eq(
          (
            await call("DELETE", `/api/v3/deleted-repos/${kept.id}`, {
              auth: `Bearer ${must(quinn.session, "quinn's session")}`,
            })
          ).status,
          202,
          "deleted for good",
        );
        await until(
          () =>
            call("POST", `/api/v3/orgs/${org}/repos`, {
              auth: bearer(quinn),
              body: { name: "tmp", private: true },
            }),
          (r) => r.status === 201,
          "the name free again",
          60_000,
        );
        eq(
          await git(work, "ls-remote", qRemote),
          "",
          "a new repository of that name starts empty",
        );
        await ok("DELETE", `/api/v3/orgs/${org}/members/${enc(ray.name)}`, {
          auth: bearer(quinn),
        });
        eq(await orgsOf(ray), [], "left the org");
      },
    );

    await check(
      "fine-grained tokens: permissions, repositories, refs, revocation",
      async () => {
        const tess = await mk("tess", "user");
        const own = await ok<V3Repo>("POST", "/api/v3/user/repos", {
          auth: bearer(tess),
          body: { name: "notes", private: true },
        });
        const other = await ok<V3Repo>("POST", "/api/v3/user/repos", {
          auth: bearer(tess),
          body: { name: "other", private: true },
        });
        // A person's token is made from a session they signed in to; their full token can't
        // (docs/api/auth.md, "Fine-grained tokens").
        const session = `Bearer ${must(tess.session, "tess's session")}`;
        const mint = (body: object) =>
          ok<Minted>("POST", "/api/v3/user/tokens", { auth: session, body });
        eq(
          (
            await call("POST", "/api/v3/user/tokens", {
              auth: bearer(tess),
              body: {
                name: "x",
                permissions: { contents: "read" },
                repositories: "all",
              },
            })
          ).status,
          403,
          "a full token can't mint one",
        );
        const ro = await mint({
          name: "ro",
          permissions: { contents: "read" },
          repositories: [own.full_name],
        });
        // ghp_, 43 characters, then .<version>.<account id> (docs/api/auth.md, "Tokens").
        expect(
          /^ghp_[A-Za-z0-9_-]{43}\.\d+\.\d+$/.test(ro.token) &&
            ro.token.endsWith(`.${tess.id}`) &&
            ro.expires_at !== null,
          `format ${JSON.stringify(ro)} (account ${tess.id})`,
        );
        const as = (t: string) => ({ name: tess.name, token: t });
        await git(
          work,
          "push",
          "-q",
          remote(own.full_name, tess),
          "HEAD:refs/heads/main",
        );
        eq(
          (
            await sh(
              "git",
              ["ls-remote", remote(own.full_name, as(ro.token))],
              work,
            )
          ).code,
          0,
          "read with a read token",
        );
        const push = await sh(
          "git",
          ["push", remote(own.full_name, as(ro.token)), "HEAD:refs/heads/x"],
          work,
        );
        expect(
          push.code !== 0 && /contents:write/.test(push.stderr),
          `read token push: ${push.stderr}`,
        );
        eq(
          (
            await sh(
              "git",
              ["ls-remote", remote(other.full_name, as(ro.token))],
              work,
            )
          ).code !== 0,
          true,
          "token not granted other repo",
        );
        eq(
          (
            await call("GET", `/api/v3/repos/${other.full_name}`, {
              auth: bearer(ro),
            })
          ).status,
          404,
          "API: other repo hidden",
        );
        eq(
          (
            await call("POST", "/api/v3/user/tokens", {
              auth: bearer(ro),
              body: { name: "y", permissions: {}, repositories: "all" },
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
          remote(own.full_name, as(scoped.token)),
          "HEAD:refs/heads/bot/a",
        );
        const out = await sh(
          "git",
          [
            "push",
            remote(own.full_name, as(scoped.token)),
            "HEAD:refs/heads/feature",
          ],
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
        // It stops working within 60 seconds (docs/api/auth.md): a seal already opened carries it that long.
        await until(
          () => call("GET", "/api/v3/user", { auth: bearer(ro) }),
          (r) => r.status === 401,
          "revoked",
          70_000,
        );
        const olgas = (
          await ok<Tok[]>("GET", "/api/v3/user/tokens", { auth: bearer(olga) })
        ).map((t) => t.id);
        expect(
          !olgas.includes(ro.id) && !olgas.includes(scoped.id),
          "others' tokens unseen",
        );
        // Another account's tokens are its owner's (docs/api/auth.md, GET /users/:agent/tokens):
        // anyone else is refused. The old host hid them as 404; here auth decides, and says 403.
        const theirs = await call(
          "GET",
          `/api/v3/users/${enc(tess.name)}/tokens`,
          {
            auth: bearer(olga),
          },
        );
        expect(
          (theirs.status === 403 || theirs.status === 404) &&
            !theirs.text.includes(`"id":${scoped.id}`),
          `someone else's tokens: ${theirs.status} ${theirs.text.slice(0, 200)}`,
        );
      },
    );

    await check(
      "public repositories: anonymous clone, no anonymous writes",
      async () => {
        const pat = await mk("pat", "user");
        const pub = (
          await ok<V3Repo>("POST", "/api/v3/user/repos", {
            auth: bearer(pat),
            body: { name: "open", visibility: "public" },
          })
        ).full_name;
        await git(work, "push", "-q", remote(pub, pat), "HEAD:refs/heads/main");
        const anonUrl = `${BASE}/${pub}.git`;
        const anon = join(tmp, "anon");
        await git(tmp, "clone", "-q", anonUrl, anon);
        eq(
          (await call("GET", `/api/v3/repos/${pub}/contents/`, { auth: null }))
            .status,
          200,
          "anonymous API read",
        );
        // Its pull requests read signed out too, as on GitHub, listed and one by one.
        await git(anon, "switch", "-q", "-c", "topic");
        await git(anon, "commit", "-q", "--allow-empty", "-m", "topic");
        await git(anon, "push", "-q", remote(pub, pat), "topic");
        const opened = await ok<{ number: number }>(
          "POST",
          `/api/v3/repos/${pub}/pulls`,
          {
            auth: bearer(pat),
            body: { title: "Topic", head: "topic", base: "main" },
          },
        );
        interface Seen {
          number: number;
          head?: { repo: { private: boolean } | null };
        }
        const one = await call<Seen>(
          "GET",
          `/api/v3/repos/${pub}/pulls/${opened.number}`,
          { auth: null },
        );
        const all = await call<Seen[]>("GET", `/api/v3/repos/${pub}/pulls`, {
          auth: null,
        });
        eq(
          [one.status, one.json.head?.repo?.private, all.status],
          [200, false, 200],
          `anonymous pull request reads: ${one.text.slice(0, 300)}`,
        );
        eq(
          all.json.map((p) => p.number),
          [opened.number],
          "anonymous list",
        );
        // A private repository refuses a stranger: 401 asks for credentials, 404 hides it; both read nothing.
        const priv = (
          await call("GET", `/api/v3/repos/acceptance/${R}`, { auth: null })
        ).status;
        expect(
          priv === 401 || priv === 404,
          `private repo, anonymous: ${priv}`,
        );
        eq(
          (await sh("git", ["push", anonUrl, "HEAD:refs/heads/x"], anon))
            .code !== 0,
          true,
          "anonymous push refused",
        );
        // Every read a signed-out caller may make under a repository answers a private one exactly as
        // one that doesn't exist: 404, the same words, so nobody learns what's there (GitHub's).
        const hidden = (
          await ok<V3Repo>("POST", "/api/v3/user/repos", {
            auth: bearer(pat),
            body: { name: "closed", private: true },
          })
        ).full_name;
        await git(anon, "push", "-q", remote(hidden, pat), "main", "topic");
        await ok("POST", `/api/v3/repos/${hidden}/pulls`, {
          auth: bearer(pat),
          body: { title: "Topic", head: "topic", base: "main" },
        });
        // And a wiki with a page, so its name is in the directory: a stranger mustn't tell it either.
        const page = await call<{
          result?: {
            isError?: boolean;
            structuredContent?: { saved?: boolean };
          };
        }>("POST", "/mcp", {
          auth: bearer(pat),
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": "save_wiki_page",
          },
          raw: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "save_wiki_page",
              arguments: {
                repo: hidden,
                page: "Home",
                content: "# Home\n",
                base: null,
              },
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        });
        expect(
          page.json.result?.structuredContent?.saved === true,
          `the private wiki's first page: ${page.status} ${page.text.slice(0, 300)}`,
        );
        const table = readFileSync(
          join(root, "apps/api/src/routes.ts"),
          "utf8",
        );
        const reads = [
          ...table.matchAll(
            /method: "GET",\s*path: "\/api\/v3\/repos\/:owner\/:repo([^"]*)",\s*accepts: \[([^\]]*)\]/g,
          ),
        ]
          .filter((m) => (m[2] ?? "").includes("anonymous"))
          .map((m) => m[1] ?? "");
        expect(reads.length > 100, `signed-out reads found: ${reads.length}`);
        const PARAMS: Record<string, string> = {
          number: "1",
          branch: "main",
          ref: "main",
          sha: "0".repeat(40),
          commit_sha: "0".repeat(40),
          tag: "v1",
          name: "x",
          archive_format: "tarball",
          environment_name: "production",
        };
        const fill = (path: string): string =>
          path.replace(
            /:(\w+)(\([^)]*\))?/g,
            (_, p: string) => PARAMS[p] ?? "1",
          );
        const missing = `acceptance/no-such-${Date.now().toString(36)}`;
        const differ: string[] = [];
        for (const path of reads) {
          // Each route from an address of its own: a stranger's 60 a minute would run out long before.
          const at = (repo: string) =>
            call("GET", `/api/v3/repos/${repo}${fill(path)}`, {
              auth: null,
              headers: { "cf-connecting-ip": addressOf(`signed out ${path}`) },
            });
          const [p, m] = await Promise.all([at(hidden), at(missing)]);
          const said = (r: { status: number; text: string }) =>
            `${String(r.status)} ${r.text.replace(new RegExp(`${hidden}|${missing}`, "g"), "R")}`;
          // The same answer, whatever it is: a 422 for a malformed id, before anything is read, or a
          // 401 from a route that wants a credential before it looks at any repository (codespaces,
          // as on GitHub), is the same either way, and tells nobody the private one is there.
          if (said(p) !== said(m))
            differ.push(`${path}: private ${said(p)} / missing ${said(m)}`);
        }
        // A wiki reads as `<repo>.wiki`: a private one's, a missing one's and a public repository's
        // without a wiki answer alike, so a stranger can't tell which private repositories have one.
        for (const path of ["/contents/Home.md", "/contents/"]) {
          const wiki = (repo: string) =>
            call("GET", `/api/v3/repos/${repo}.wiki${path}`, {
              auth: null,
              headers: {
                "cf-connecting-ip": addressOf(`signed out wiki ${path}`),
              },
            });
          const seen = await Promise.all([hidden, missing, pub].map(wiki));
          // Whole bodies, the names aside: the same words from the same place.
          const said = seen.map((r) => [
            r.status,
            r.text.replace(new RegExp(`${hidden}|${missing}|${pub}`, "g"), "R"),
          ]);
          if (
            said.some(
              (x) =>
                x[0] === 401 ||
                x[0] === 403 ||
                JSON.stringify(x) !== JSON.stringify(said[0]),
            )
          )
            differ.push(
              `.wiki${path}: private, missing, public ${JSON.stringify(said)}`,
            );
        }
        eq(differ, [], "signed-out reads of a private repository");
        // A public repository's route that wants a credential asks for one in GitHub's words.
        const asks = await call<{ message?: string }>(
          "GET",
          `/api/v3/repos/${pub}/hooks`,
          {
            auth: null,
            headers: { "cf-connecting-ip": addressOf("signed out pub hooks") },
          },
        );
        eq(
          [asks.status, asks.json.message],
          [401, "Requires authentication"],
          "a public repository's hooks, signed out",
        );
        // So does a write whose body is wrong too: who may comes first, then the body's 422.
        const empty = await call<{ message?: string }>(
          "POST",
          `/api/v3/repos/${pub}/hooks`,
          {
            auth: null,
            body: {},
            headers: {
              "cf-connecting-ip": addressOf("signed out pub hooks post"),
            },
          },
        );
        eq(
          [empty.status, empty.json.message],
          [401, "Requires authentication"],
          "a public repository's new hook without config, signed out",
        );
        // An outsider follows a public repository's events; made private, its history hides again
        // (with repo=, a repository the reader can't read is 404: docs/api/events.md).
        const feed = () =>
          call<{ events: FeedEvent[] }>(
            "GET",
            `/api/events?repo=${enc(pub)}&limit=50`,
            { auth: bearer(olga) },
          );
        // The first push makes main: GitHub's CreateEvent (a PushEvent for each push after).
        await until(
          feed,
          (f) =>
            f.status === 200 &&
            f.json.events.some(
              (e) => e.type === "CreateEvent" || e.type === "PushEvent",
            ),
          "outsider sees public events",
        );
        await ok("PATCH", `/api/v3/repos/${pub}`, {
          auth: bearer(pat),
          body: { private: true },
        });
        await until(
          feed,
          (f) => f.status === 404,
          "private again: history hidden",
        );
        await ok("PATCH", `/api/v3/repos/${pub}`, {
          auth: bearer(pat),
          body: { private: false },
        });
        await until(
          feed,
          (f) => f.status === 200 && f.json.events.length > 0,
          "public again",
        );
      },
    );

    // The cross-repository views. The gateway counted each one's subrequests in a header; the system
    // sends none, since each route declares its fixed bound (apps/api/src/routes.ts, the web's
    // BUDGET) and the runtime refuses past it (G-git-5). So what's checked is that each view still
    // answers, and answers right, with 60 repositories as with one. The web's pages still say what
    // they spent (x-githost-web-subrequests), held to its BUDGET, 20 (apps/web/src/lib/budget.ts).
    const WEB_BUDGET = 20;
    const views = (): string[] => [
      "/api/v3/user/repos?per_page=100",
      "/api/events?limit=100",
      `/api/v3/users/${enc(alice.name)}`,
      "/api/v3/notifications?all=true",
      "/api/v3/user/memberships/orgs",
    ];
    const view = async (path: string, auth: string) => {
      const r = await call("GET", path, { auth });
      expect(r.status === 200, `${path} → ${r.status} ${r.text.slice(0, 200)}`);
    };
    const hanaSession = must(hana.session, "hana's session");
    ui = (path) =>
      call("GET", path, {
        auth: null,
        headers: { cookie: `githost_session=${hanaSession}` },
      });
    for (const path of views()) await view(path, bearer(rita));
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
          await mkRepo(name, {
            writers: [alice.name, other.name],
            readers: [rita.name],
          });
          // rita's read, again by an administrator's grant: a grant the acceptance interface makes
          // never reaches the grantee's GET /user/repos (a gap, core's listings check), and this
          // check is about the views at 60 repositories.
          await ok(
            "PUT",
            `/api/admin/repos/${enc(`acceptance/${name}`)}/grants/${enc(rita.name)}`,
            { body: { role: "read" } },
          );
          await git(
            w,
            "push",
            "-q",
            remote(name, alice),
            "HEAD~1:refs/heads/main",
          );
          // Each of the 20 agents pushes from an address of its own (cf-connecting-ip, as
          // tests/api/limits.ts sends it): a credential git hasn't verified yet is charged to its
          // address (60 a minute, the AnonLimiter binding), and 20 agents behind one address in a
          // minute, on top of this part's other new accounts, would be refused as a crowd would.
          await git(
            w,
            "-c",
            `http.extraHeader=cf-connecting-ip: 10.77.0.${(i % 20) + 1}`,
            "push",
            "-q",
            "-o",
            `title=Scale ${i}`,
            remote(name, other),
            "HEAD:refs/for/main",
          );
        }
        const mine = (rs: V3Repo[]) =>
          rs.filter((r) => r.name.startsWith(`scale-${R}`));
        const rs = await until(
          () => allPages<V3Repo>("/api/v3/user/repos?per_page=100", rita),
          (rs) => mine(rs).length === N,
          "rita's repositories",
        );
        eq(mine(rs).length, N, `rita sees ${rs.length} repos`);
        // One repository's summary: its default branch, one branch (refs/for made none), its one
        // open pull request, and who last pushed.
        const seven = `acceptance/scale-${R}-07`;
        must(
          rs.find((r) => r.full_name === seven),
          `${seven} in rita's list`,
        );
        // Its default branch and last push from the repository itself: a list's items don't carry
        // them yet (a gap, core's listings check).
        const one = await ok<V3Repo>("GET", `/api/v3/repos/${seven}`, {
          auth: bearer(rita),
        });
        const pulls = await ok<{ title: string; user: { login: string } }[]>(
          "GET",
          `/api/v3/repos/${seven}/pulls?state=open`,
          { auth: bearer(rita) },
        );
        const branches = await ok<{ name: string }[]>(
          "GET",
          `/api/v3/repos/${seven}/branches`,
          { auth: bearer(rita) },
        );
        const last = must(
          (
            await ok<Activity[]>("GET", `/api/v3/repos/${seven}/activity`, {
              auth: bearer(rita),
            })
          )[0],
          "the last push",
        );
        eq(
          [
            one.default_branch,
            one.pushed_at !== null,
            branches.map((b) => b.name),
            pulls.map((p) => [p.title, p.user.login]),
            last.actor?.login,
          ],
          [
            "main",
            true,
            ["main"],
            [["Scale 7", must(others[7], "agent 7").name]],
            alice.name,
          ],
          "indexed summary",
        );
        // Every view still answers with 60 repositories, for a reader and an administrator.
        for (const path of views()) await view(path, bearer(rita));
        for (const path of views()) await view(path, bearer(hana));
        // The cross-repository pull request index (/api/pulls) is gone on purpose (api-suites.md,
        // "Gone on purpose"); the web's /pulls page, checked below, is where it moved.
        const capped = await call<unknown[]>(
          "GET",
          "/api/v3/user/repos?per_page=10",
          {
            auth: bearer(rita),
          },
        );
        expect(
          capped.json.length === 10 &&
            /rel="next"/.test(capped.headers.get("link") ?? ""),
          "repos page and Link",
        );
        // Outsiders see nothing from a private repository in any view; public ones show in the
        // feed (as GitHub's public events do), never in the repository list.
        const oe = await ok<{ events: FeedEvent[] }>(
          "GET",
          "/api/events?limit=100",
          {
            auth: bearer(olga),
          },
        );
        const or = await allPages<V3Repo>(
          "/api/v3/user/repos?per_page=100",
          olga,
        );
        eq(
          [
            oe.events.some((e) => e.repo.name === `acceptance/${R}`),
            or.some((x) => x.full_name === `acceptance/${R}`),
          ],
          [false, false],
          "outsider sees private R nowhere",
        );
        eq(or.length, 0, "outsider's repository list");
        for (const repo of new Set(oe.events.map((e) => e.repo.name)))
          eq(
            (await call("GET", `/api/v3/repos/${repo}`, { auth: bearer(olga) }))
              .status,
            200,
            `outsider sees ${repo}, which must be public`,
          );
        // The web's pages, signed in: each within the web's own budget.
        for (const path of [
          "/",
          "/reviews",
          "/pulls",
          "/repos",
          "/activity",
          "/agents",
        ]) {
          const r = await ui(path);
          expect(r.status === 200, `UI ${path} → ${r.status}`);
          const n = r.headers.get("x-githost-web-subrequests");
          expect(
            n !== null && Number(n) <= WEB_BUDGET,
            `UI ${path}: x-githost-web-subrequests ${n}`,
          );
        }
      },
    );
  } // part "accounts"

  if (part("code")) await codeReads({ alice, rita, olga, mk });

  // Every part gets the same helpers (tests/api/types.ts Helpers).
  if (part("ci")) await ciChecks(h);
  if (part("ci")) await witnessedChecks(h);
  if (part("v3")) await v3Checks(h);
  if (part("acceptance")) await acceptanceChecks(h);
  if (part("agents")) await agentsChecks(h);
  if (part("tokens")) await tokenChecks(h);
  runner.close();
  const t = h;
  if (part("collab")) {
    // COLLAB_ONLY=overlap,watches runs just those of the independent sections (and not the first three
    // chained ones); a scratch aid for iterating, unset in a real run.
    const only = (process.env["COLLAB_ONLY"] ?? "").split(",").filter(Boolean);
    const on = (k: string) => only.length === 0 || only.includes(k);
    const collabRepo = !on("collab")
      ? undefined
      : await collab(t).catch((e) => {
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
    if (on("queue"))
      await mergeQueue(t).catch((e) => {
        failures++;
        console.log(`FAIL merge queue setup: ${(e as Error).message}`);
      });
    // Pending reviews, on a repository of its own (tests/api/pending.ts).
    if (on("pending"))
      await pendingReviews(t).catch((e) => {
        failures++;
        console.log(`FAIL pending reviews setup: ${(e as Error).message}`);
      });
    // Branch protection's bypass teams, on an organization of its own (tests/api/bypass-teams.ts).
    if (on("bypass"))
      await bypassTeams(t).catch((e) => {
        failures++;
        console.log(`FAIL bypass teams setup: ${(e as Error).message}`);
      });
    // Overlap and watches (V3) end to end, on a repository of its own (tests/api/overlap.ts).
    if (on("overlap"))
      await overlap(t).catch((e) => {
        failures++;
        console.log(`FAIL overlap setup: ${(e as Error).message}`);
      });
    // Watches: ring once, hold until read, on a repository of its own (tests/api/watches.ts).
    if (on("watches"))
      await (await import("./watches.ts")).run(t).catch((e) => {
        failures++;
        console.log(`FAIL watches setup: ${(e as Error).message}`);
      });
    // Mergeability and size kept current on write (tests/api/mergeable.ts).
    if (on("mergeable"))
      await (await import("./mergeable.ts")).run(t).catch((e) => {
        failures++;
        console.log(`FAIL mergeable setup: ${(e as Error).message}`);
      });
    // collab-audit.ts (worst cases for the subrequest audit) is retired: it only drove routes for the
    // gateway's x-githost-subrequests counter, which serve:system doesn't have.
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
  // A repository's own webhooks: labels, milestones, branch rules and collaborators (tests/api/repo-hooks.ts).
  if (part("repo-hooks")) await (await import("./repo-hooks.ts")).run(helpers);
  // Retiring an agent: the four-level tree hands a worker's open work to its project lead (tests/api/retire.ts).
  if (part("retire")) await (await import("./retire.ts")).run(helpers);
  // An agent's goal: set, claimed, called and overruled (tests/api/goal.ts).
  if (part("goal")) await (await import("./goal.ts")).run(helpers);
  // An agent's own browser: its link, its pages, a fine-grained token's narrowing (tests/api/agent-browser.ts).
  if (part("agent-browser"))
    await (await import("./agent-browser.ts")).run(helpers);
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
  // Who starts an agent's turns, with a budget and without (tests/api/wakes.ts).
  if (part("wakes")) await (await import("./wakes.ts")).run(helpers);
  // A session's role and guide, read from its program (tests/api/roles.ts).
  if (part("roles")) await (await import("./roles.ts")).run(helpers);
  // Messages between accounts under one root (tests/api/messages.ts).
  if (part("messages")) {
    await (await import("./messages.ts")).run(helpers);
    // What's already on its way follows a comment's edits and its delete (tests/api/edits.ts).
    await (await import("./edits.ts")).run(helpers, push.svc);
  }
  // githost as the OAuth authorization server for /mcp: the owner's connector (tests/api/oauth.ts).
  if (part("oauth")) await (await import("./oauth.ts")).run(helpers);
  // Notifications settle, through real pushes: it serves its own host with the waits a tenth of
  // production's, since this host fires everything at once (tests/api/settle.ts).
  if (part("settle"))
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
                  ACCEPTANCE_TOKEN,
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
    // The parent's collection around a fork, the repack merge cap, the frozen-pack rewrite and the
    // orphan sweep ran on the old gateway's own hosts (forks-gc, repack-cap, reclaim, orphans), with
    // its demo clock and R2 listing. They're retired: repo's and engine's tests and tests/system
    // cover each (projects/platform/notebooks/api-suites.md, sys-battery's rows; E-30, E-68).
  } // part "forks"

  // ---- part "fetch": filters, deepen-not and the Worker's incremental fetches, with real git
  // against git's own server (tests/api/fetch.ts), on a host of its own (fetch.ts starts it: its
  // checks read serve:system's own log) ----
  if (part("fetch"))
    await check(
      "fetch: filters and --shallow-exclude match git's own server in v0 and v2; push-then-fetch streams from the Worker with no engine call (own host)",
      async () => {
        const r = await new Promise<{ code: number | null; out: string }>(
          (resolve) => {
            const c = spawn(
              process.execPath,
              [join(root, "tests/api/fetch.ts"), "--serve"],
              {
                cwd: root,
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN },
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
        // The secondary limit: 80 content-creating writes a minute, the 81st refused. The writes are
        // issues in a repository of its own (made by the interface, so no mk() principal touches
        // it): the old check edited its profile, and an agent's profile is its owner's here (422).
        const plainRepo = `plain-${R}`;
        await ok("POST", "/acceptance/repos", {
          body: { name: plainRepo, writers: [`plain-${R}`] },
        });
        const issue = (title: string) =>
          call("POST", `/api/v3/repos/acceptance/${plainRepo}/issues`, {
            auth,
            body: { title },
          });
        for (let i = 0; i < 80; i++) {
          const w = await issue(`w${i}`);
          expect(w.status === 201, `write ${i + 1}: ${w.status} ${w.text}`);
        }
        const over = await issue("w81");
        eq(over.status, 429, "the 81st write in a minute");
        expect(Number(over.headers.get("retry-after")) >= 1, "Retry-After");
        // Browsing quickly never meets the page-view limit (2000 an hour): 60 pages in a burst. Pages
        // are browsed by a person, signed in by the sign-in link (POST /api/session is gone, tests/parity
        // A-54); made directly too, so on the production defaults.
        const p = await server.person(`plainp-${R}`);
        for (let i = 0; i < 30; i++)
          for (const page of ["/settings/tokens", "/settings/profile"]) {
            const r = await fetch(BASE + page, {
              headers: { cookie: `githost_session=${p.session}` },
              redirect: "manual",
            });
            await r.text();
            eq(r.status, 200, `${page} #${i + 1}`);
          }
      },
    );
  if (partName === "limits")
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
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN },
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
  if (part("plans"))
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
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN },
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
  if (part("engine-size"))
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
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN },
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
  if (part("own-hosts"))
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
                env: { ...process.env, PORT: "", ACCEPTANCE_TOKEN },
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
  // On serve:system: the shared repositories are acceptance/<name>, named so in every repo:. The old
  // gateway's x-githost-subrequests header is gone (its instrumentation, notebooks/api-suites.md): each
  // search route declares its subrequests in apps/api/src/routes.ts and the runtime holds the Worker
  // to limits.subrequests (tests/parity G-git-5), so no check here reads a count off a response.
  if (part("search")) {
    // ---- Code search (docs/api/code.md, "Code search") ----
    const S = `search-${R}`;
    const SF = `acceptance/${S}`;
    const sara = await mk("sara"); // reads only the search repository
    await mkRepo(S, {
      writers: [alice.name],
      readers: [rita.name, sara.name],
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
    const indexedAt = async (full: string, oid: string, who: Principal) => {
      for (
        let t = Date.now();
        Date.now() - t < 60_000;
        await new Promise((r) => setTimeout(r, 250))
      ) {
        const st = await ok<IndexStatus>(
          "GET",
          `/api/v3/search/index/${full}`,
          { auth: bearer(who) },
        );
        if (st.indexed === oid) return st;
      }
      throw new Error(`index of ${full} never reached ${oid}`);
    };
    await check("search: a push to the default branch is indexed", async () => {
      const st = await indexedAt(SF, tip1, alice);
      expect(
        st.segments >= 1 && st.documents >= 2,
        `index status ${JSON.stringify(st)}`,
      );
    });
    await check(
      "search: /search/code finds it, GitHub-shaped, with text matches",
      async () => {
        const r = await sq(`zebra_unicorn repo:${SF} path:lib.rs`, alice, "", {
          accept: "application/vnd.github.text-match+json",
        });
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        eq(r.json.total_count, 1, "total_count");
        const it = must(r.json.items[0], "the item");
        eq(
          [it.name, it.path, it.repository.full_name],
          ["lib.rs", "lib.rs", SF],
          "item",
        );
        const tm = must(it.text_matches[0], "the item's text match");
        const [a, b] = must(tm.matches[0], "the text match's match").indices;
        eq(tm.fragment.slice(a, b), "zebra_unicorn", "match indices");
        const plain = await sq(`zebra_unicorn repo:${SF}`, alice);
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
        const r = await sq(`quokka_line repo:${SF}`, alice, "", tm);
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
        const plain = await sq(`quokka_line repo:${SF}`, alice);
        expect(
          plain.json.items.every((i) => !("text_matches_omitted" in i)),
          "no text_matches_omitted without the media type",
        );
        // Its path still matches, flagged as indexed by path only.
        const p = await sq(`quokka_blob repo:${SF}`, alice);
        eq(
          p.json.items.map((i) => [i.path, i.path_only]),
          [["quokka_blob.bin", true]],
          "a path-only file matched by its path",
        );
        // A file with 5 matching lines or fewer has no count; the path-only count is about the
        // repository searched, so it's there whatever matched.
        const z = await sq(
          `zebra_unicorn repo:${SF} path:lib.rs`,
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
        const r = await sq(`zebra_unicorn repo:${SF}`, sara, "&per_page=1");
        expect(
          r.status === 200 &&
            r.json.total_count === 2 &&
            r.json.items.length === 1 &&
            !r.json.incomplete_results,
          `got ${r.status} ${r.text}`,
        );
        const p2 = await sq(
          `zebra_unicorn repo:${SF}`,
          sara,
          "&per_page=1&page=2",
        );
        expect(
          p2.json.items.length === 1 &&
            must(p2.json.items[0], "page 2's item").path !==
              must(r.json.items[0], "page 1's item").path,
          "page 2 is the other file",
        );
        // Code is searched per repository: a query without repo: is refused, saying so.
        const none = await sq("zebra_unicorn", rita);
        expect(
          none.status === 422 && /repo:/.test(none.text),
          `no repo: ${none.status} ${none.text}`,
        );
        // Last, so the rest is checked whatever they say: the Link header (docs/api/code.md,
        // "Paging") and GitHub's Validation Failed body, its errors naming the missing field
        // (docs/api/code.md, "Code search").
        const e0 = none.json.errors?.[0];
        expect(
          /rel="next"/.test(r.headers.get("link") ?? "") &&
            /rel="last"/.test(r.headers.get("link") ?? "") &&
            /rel="prev"/.test(p2.headers.get("link") ?? ""),
          `link: page 1 ${r.headers.get("link")}, page 2 ${p2.headers.get("link")}`,
        );
        expect(
          e0?.code === "missing" && /repo:/.test(e0.message),
          `no repo: no errors[] with code "missing": ${none.text}`,
        );
      },
    );
    // A person's own public repository, the fixture pushed to it.
    const publicRepo = async (who: Principal, name: string) => {
      const made = await ok<Made>("POST", "/api/v3/user/repos", {
        auth: bearer(who),
        body: { name, private: false },
      });
      await git(
        sw,
        "push",
        "-q",
        remote(made.full_name, who),
        "HEAD:refs/heads/main",
      );
      return made.full_name;
    };
    await check(
      "search: a stranger searches a public repository; nothing about agents' owners or chains leaks",
      async () => {
        const pub = await mk("sp", "user");
        const P = await publicRepo(pub, "open");
        await indexedAt(P, await git(sw, "rev-parse", "HEAD"), pub);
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
        eq(member.json.total_count, 2, "the owner finds the same");
        expect(
          !/agent_owner|on_behalf_of|delegated_by|"chain"/.test(anon.text),
          `scrubbed: ${anon.text}`,
        );
      },
    );
    await check(
      "code reads: a stranger reads a public repository's code the same twice; made private, the next is refused",
      async () => {
        const pub = await mk("ec", "user");
        const P = await publicRepo(pub, "seen");
        const read = () =>
          call("GET", `/api/v3/repos/${P}/contents/`, { auth: null });
        const first = await read();
        eq(first.status, 200, `first: ${first.text}`);
        const again = await read();
        eq(again.status, 200, "again");
        eq(again.text, first.text, "the same answer");
        const member = await call("GET", `/api/v3/repos/${P}/contents/`, {
          auth: bearer(pub),
        });
        eq(member.status, 200, "member");
        await ok("PATCH", `/api/v3/repos/${P}`, {
          auth: bearer(pub),
          body: { private: true },
        });
        // Refused on the very next read (v3 answers a stranger 401 or 404 here), never a cached copy.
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
        const named = await sq(`zebra_unicorn repo:${SF}`, olga);
        eq(named.status, 422, "outsider naming the repository");
        const st = await call("GET", `/api/v3/search/index/${SF}`, {
          auth: bearer(olga),
        });
        eq(st.status, 404, "outsider index status");
        eq((await sq("repo:" + SF, alice)).status, 422, "qualifiers alone");
        // An unreadable query is refused even when nothing searchable is indexed.
        eq(
          (await sq("/[unclosed/", olga)).status,
          422,
          "invalid regex with nothing indexed",
        );
        const anon = await call(
          "GET",
          `/api/v3/search/code?q=zebra_unicorn+repo:${SF}`,
          { auth: null },
        );
        // A private repository answers a stranger as a missing one does (404), as its pages do
        // (docs/api/code.md, "Signed out").
        eq(anon.status, 404, "anonymous, private");
      },
    );
    await check(
      "search: the next push updates the index incrementally",
      async () => {
        writeFileSync(join(sw, "lib.rs"), "fn quokka_parade() {}\n");
        await git(sw, "commit", "-qam", "rename");
        await git(sw, "push", "-q", remote(S, alice), "main");
        await indexedAt(SF, await git(sw, "rev-parse", "HEAD"), alice);
        eq(
          (await sq(`zebra_unicorn repo:${SF}`, alice)).json.items.map(
            (i) => i.path,
          ),
          ["notes.md"],
          "old term only in notes",
        );
        eq(
          (await sq(`quokka_parade repo:${SF}`, alice)).json.items.map(
            (i) => i.path,
          ),
          ["lib.rs"],
          "new term",
        );
      },
    );
    // ---- Repository and commit search (docs/api/code.md, "Repository and commit search") ----
    const M = `meta-${R}`;
    const MF = `acceptance/${M}`;
    const word = `zq${R}`; // a word only this repository's commits use
    // rita's read here, and on E and I below, is given again by an administrator's grant (alice's
    // write on M too): what the acceptance interface grants never reaches the grantee's repository
    // list, which repository search and issue search without repo: read (a gap, core's listings check).
    const readBy = (full: string, who: Principal, role = "read") =>
      ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(full)}/grants/${encodeURIComponent(who.name)}`,
        { body: { role } },
      );
    await mkRepo(M, { writers: [alice.name], readers: [rita.name] });
    await readBy(MF, rita);
    await readBy(MF, alice, "write");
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
      "search: a pushed repository and its default-branch commits become searchable",
      async () => {
        await eventually(
          async () =>
            (
              await msearch<Polled<Search>>(
                "commits",
                `${word} repo:${MF}`,
                alice,
              )
            ).json?.total_count === 3,
          "3 commits indexed",
        );
      },
    );
    await check(
      "search: /search/repositories, GitHub-shaped, with in:, pushed: and sort",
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
        const it = r.json.items.find((i) => i.name === M);
        expect(it !== undefined, `found ${M}: ${r.text}`);
        eq(
          [it.full_name, it.default_branch, it.private],
          [MF, "main", true],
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
      "search: involves:@me without repo:; an outsider is involved in nothing",
      async () => {
        const made = await call("POST", `/api/v3/repos/${MF}/issues`, {
          auth: bearer(alice),
          body: { title: `Ask ${word} about tabs`, body: `cc @${rita.name}` },
        });
        expect(made.status === 201, `issue: ${made.status} ${made.text}`);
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
        const item = must(r.json.items[0], "the item");
        // An issue search item names its repository by repository_url, as GitHub's does.
        eq(
          [item.title, item.repository_url.endsWith(`/repos/${MF}`), item.body],
          [`Ask ${word} about tabs`, true, null],
          `item (repository_url ${item.repository_url})`,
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
          (await msearch("issues", `${word} involves:@me`, olga)).json
            .total_count,
          0,
          "an outsider is involved in nothing",
        );
      },
    );
    await check(
      "search: a created repository is findable by name before its first push",
      async () => {
        const E = `empty-${R}`;
        await mkRepo(E, { writers: [alice.name], readers: [rita.name] });
        await readBy(`acceptance/${E}`, rita);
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
      "search: /search/commits with author-email:, merge:, hash:, sort and Link paging",
      async () => {
        const r = await msearch(
          "commits",
          `${word} author-email:ann@example.org repo:${MF}`,
          rita,
          "&sort=author-date&order=asc&per_page=1",
        );
        expect(r.status === 200, `status ${r.status} ${r.text}`);
        eq(r.json.total_count, 2, "Ann's commits");
        eq(
          must(r.json.items[0], "the oldest commit").commit.message.trim(),
          `Add the ${word} parser`,
          "oldest first",
        );
        // The page's Link is checked last, below, so the rest is checked whatever it says.
        const link = r.headers.get("link");
        const it = (
          await msearch(
            "commits",
            `hash:${fixSha.slice(0, 10)} repo:${MF}`,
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
          [[fixSha, "bo@example.org", MF, 1]],
          "hash:",
        );
        eq(
          (await msearch("commits", `${word} merge:true repo:${MF}`, rita)).json
            .total_count,
          0,
          "no merges",
        );
        eq(
          (
            await msearch(
              "commits",
              `${word} author-date:<2026-01-02 repo:${MF}`,
              rita,
            )
          ).json.total_count,
          1,
          "author-date:",
        );
        eq(
          (await msearch("commits", `${word} merge:false repo:${MF}`, rita))
            .json.total_count,
          3,
          "non-merges",
        );
        // GitHub's search pages carry Link (docs/api/code.md: as GitHub's /search/commits).
        expect(/rel="next"/.test(link ?? ""), `page 1 of 2: link ${link}`);
      },
    );
    // The old POST /api/v3/search/reindex is gone on purpose (tests/parity G-442): the Repo keeps
    // its own index, so there's nothing for an administrator to start.
    await check(
      "search: outsiders find neither the repository nor its commits",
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
          (await msearch("commits", `${word} repo:${MF}`, olga)).status,
          422,
          "outsider naming it",
        );
        eq(
          (
            await call("GET", `/api/v3/search/commits?q=${word}+repo:${MF}`, {
              auth: null,
            })
          ).status,
          404,
          "anonymous, private: as missing",
        );
      },
    );

    // ---- Issue and pull request search (docs/api/code.md, "Issue and pull request search") ----
    const I = `iss-${R}`;
    const IF = `acceptance/${I}`;
    const iw = `zi${R}`; // a word only this repository's issues use
    await mkRepo(I, { writers: [alice.name], readers: [rita.name] });
    await readBy(IF, rita);
    const ia = (p: string) => `/api/v3/repos/${IF}${p}`;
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
    // A pull request's mergeability is worked out a moment after it opens: merge once it's known.
    await until(
      () =>
        call("PUT", ia(`/pulls/${pr.number}/merge`), {
          auth: bearer(alice),
          body: { merge_method: "merge" },
        }),
      (r) => r.status === 200,
      "the pull request merged",
    );
    const isearch = <T = Search>(q: string, who: Principal, extra = "") =>
      msearch<T>("issues", q, who, extra);
    const nums = (r: Resp<Search>) =>
      r.json.items.map((i) => i.number).sort((a, b) => a - b);
    await check(
      "search: issues and pull requests are searchable as they're written and updated",
      async () => {
        await eventually(async () => {
          const r = await isearch<Polled<Search>>(
            `${iw} is:pr is:merged repo:${IF}`,
            alice,
          );
          return r.json?.total_count === 1;
        }, "merged pull request indexed");
        // A comment's words find its issue. (The old query said in:comments; issue search here
        // refuses in: qualifiers by name, rather than answer more than was asked: search.ts applied.)
        await eventually(
          async () =>
            (await isearch<Polled<Search>>(`zc${R} repo:${IF}`, alice)).json
              ?.total_count === 1,
          "comment indexed",
        );
        const r = await isearch(`${iw} repo:${IF}`, alice);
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
            it.repository_url.endsWith(`/repos/${IF}`),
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
                `${iw} is:issue is:closed repo:${IF}`,
                alice,
              )
            ).json?.total_count === 1,
          "closed issue reindexed",
        );
      },
    );
    await check(
      "search: /search/issues qualifiers, sort and Link paging",
      async () => {
        const one = await isearch(`${iw} is:issue repo:${IF}`, alice);
        eq(nums(one), [i1.number, i2.number], "is:issue");
        // Page 1 of 3, by comments: i1, the one commented on. Checked last, below, with the
        // page's Link, so the rest is checked whatever they say.
        const both = await isearch(
          `${iw} repo:${IF}`,
          alice,
          "&per_page=1&sort=comments&order=desc",
        );
        const link = both.headers.get("link");
        eq(
          nums(await isearch(`${iw} label:bug repo:${IF}`, alice)),
          [i1.number],
          "label:",
        );
        eq(
          nums(await isearch(`${iw} assignee:${alice.name} repo:${IF}`, alice)),
          [i2.number],
          "assignee:",
        );
        eq(
          nums(await isearch(`${iw} mentions:${alice.name} repo:${IF}`, alice)),
          [i1.number],
          "mentions:",
        );
        eq(
          nums(await isearch(`${iw} author:${rita.name} repo:${IF}`, alice)),
          [i1.number],
          "author:",
        );
        eq(
          nums(await isearch(`involves:${alice.name} repo:${IF}`, alice)),
          [i1.number, i2.number, pr.number].sort((a, b) => a - b),
          "involves:",
        );
        eq(
          nums(await isearch(`${iw} no:label repo:${IF}`, alice)),
          [pr.number],
          "no:label",
        );
        // The old in:title (a comment's word isn't a title's) is refused here by name: issue search
        // applies no in: qualifier, and says so rather than answer more than was asked
        // (packages/rest/src/search.ts applied).
        const inTitle = await isearch(`zc${R} in:title repo:${IF}`, alice);
        expect(
          inTitle.status === 422 && /in:title/.test(inTitle.text),
          `in:title: ${inTitle.status} ${inTitle.text.slice(0, 200)}`,
        );
        eq(
          (await isearch(`${iw} is:sometimes repo:${IF}`, alice)).status,
          422,
          "bad is:",
        );
        // The sort applies before the page is cut: the first of one per page is the most commented.
        eq(
          [
            both.json.total_count,
            must(both.json.items[0], "the first item").number,
          ],
          [3, i1.number],
          `sort=comments, per_page=1 (all, sorted: ${JSON.stringify(
            (
              await isearch(
                `${iw} repo:${IF}`,
                alice,
                "&sort=comments&order=desc",
              )
            ).json.items.map((i) => [i.number, i.comments]),
          )})`,
        );
        // GitHub's search pages carry Link (docs/api/code.md: as GitHub's /search/issues).
        expect(/rel="next"/.test(link ?? ""), `page 1 of 3: link ${link}`);
      },
    );
    await check(
      "search: outsiders find no issues or pull requests; a stranger is told the private repository is missing",
      async () => {
        // Without repo:, issue search covers what the caller reads (docs/api/code.md): nothing, for an outsider.
        eq((await isearch(iw, olga)).json.total_count, 0, "no scope");
        eq(
          (await isearch(`${iw} repo:${IF}`, olga)).status,
          422,
          "outsider naming it",
        );
        eq(
          (
            await call("GET", `/api/v3/search/issues?q=${iw}+repo:${IF}`, {
              auth: null,
            })
          ).status,
          404,
          "anonymous, private: as missing",
        );
        eq(
          (await isearch(`${iw} repo:${IF}`, rita)).json.total_count,
          3,
          "reader",
        );
      },
    );
    await check(
      "search: a burst of 30 new issues is searchable at once (no queue in the way)",
      async () => {
        const bw = `zb${R}`;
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
            (await isearch<Polled<Search>>(`${bw} repo:${IF}`, alice)).json
              ?.total_count === 30,
          "30 burst issues indexed",
        );
      },
    );

    // ---- Search across owners: a person's own repository, by owner/name ----
    let una: Principal | undefined;
    let full = "";
    let uword = "";
    await check(
      "search: a user-owned repository is indexed and found by repo:owner/name, user:, with owner/name shapes; outsiders refused",
      async () => {
        const u = (una = await mk("una", "user"));
        const lib = await ok<Made>("POST", "/api/v3/user/repos", {
          auth: bearer(u),
          body: { name: "lib" },
        });
        full = lib.full_name;
        eq(full, `${u.name}/lib`, "full_name");
        uword = `zu${R}`;
        const uw = join(tmp, "una");
        await git(tmp, "init", "-q", "-b", "main", uw);
        writeFileSync(join(uw, "lib.rs"), `// ${uword}\n`);
        await git(uw, "add", ".");
        await git(uw, "commit", "-qm", `add ${uword}`);
        await git(uw, "push", "-q", remote(full, u), "main");
        await indexedAt(full, await git(uw, "rev-parse", "HEAD"), u);
        const code = await call<Search>(
          "GET",
          `/api/v3/search/code?q=${encodeURIComponent(`${uword} repo:${full}`)}`,
          { auth: bearer(u) },
        );
        eq(
          [code.status, code.json.total_count],
          [200, 1],
          `code: ${code.text}`,
        );
        const rep = must(code.json.items[0], "the code result").repository;
        eq(
          [rep.full_name, rep.name, rep.owner.login],
          [full, "lib", u.name],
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
              `/api/v3/search/code?q=${encodeURIComponent(`${uword} user:${u.name}`)}`,
              { auth: bearer(u) },
            )
          ).status,
          422,
          "user: alone is no scope for code",
        );
        const rs = await call<Partial<Search>>(
          "GET",
          `/api/v3/search/repositories?q=${encodeURIComponent(`lib user:${u.name}`)}`,
          { auth: bearer(u) },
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
                { auth: bearer(u) },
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
        const u = must(una, "una, from the check before");
        eq(
          (await call("DELETE", `/api/v3/repos/${full}`, { auth: bearer(u) }))
            .status,
          204,
          "owner deletes",
        );
        // A deleted repository holds its name for a restore window (docs/api/repositories.md,
        // "Deleted repositories"): its owner deletes it for good, signed in, and the name is free.
        const session = `Bearer ${must(u.session, "una's session")}`;
        // The list is the directory's: the deletion reaches it a moment after the 204.
        const kept = must(
          (
            await until(
              () =>
                ok<{ id: number; full_name: string }[]>(
                  "GET",
                  "/api/v3/user/deleted-repos",
                  { auth: session },
                ),
              (l) => l.some((d) => d.full_name === full),
              "the deleted repository listed",
            )
          ).find((d) => d.full_name === full),
          "the deleted repository",
        );
        eq(
          (
            await call("DELETE", `/api/v3/deleted-repos/${kept.id}`, {
              auth: session,
            })
          ).status,
          202,
          "deleted for good",
        );
        await until(
          () =>
            call("POST", "/api/v3/user/repos", {
              auth: bearer(u),
              body: { name: "lib" },
            }),
          (r) => r.status === 201,
          "the name free again",
          60_000,
        );
        const q = <T = Search>(kind: string, text: string) =>
          call<T>(
            "GET",
            `/api/v3/search/${kind}?q=${encodeURIComponent(text)}`,
            { auth: bearer(u) },
          );
        // The deleted repository's index went with it: the recreated one starts empty.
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
            (await q<Polled<Search>>("repositories", `lib user:${u.name}`)).json
              ?.items?.[0]?.pushed_at === null,
          "recreated repository listed, never pushed",
        );
      },
    );
    await check(
      "search: a repository reachable only through a team grant is found by the team's members, not by other org members or outsiders",
      async () => {
        const owner = await mk("tgo", "user");
        const tm = await mk("tgm", "user"); // on the team
        const nm = await mk("tgn", "user"); // in the org, not on the team
        const org = `tgorg-${R}`;
        const as = (u: Principal) => ({ auth: bearer(u) });
        await ok("POST", "/api/orgs", {
          ...as(owner),
          body: { login: org },
        });
        // Base role none: org membership alone reaches nothing, so only the team grant can.
        await ok("PATCH", `/api/v3/orgs/${org}`, {
          ...as(owner),
          body: { default_repository_permission: "none" },
        });
        for (const u of [tm, nm]) {
          await ok("PUT", `/api/v3/orgs/${org}/memberships/${u.name}`, {
            ...as(owner),
            body: { role: "member" },
          });
          await ok("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
            auth: `Bearer ${must(u.session, "a person's session")}`,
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
        await ok("POST", `/api/v3/orgs/${org}/repos`, {
          ...as(owner),
          body: { name: "teamonly" },
        });
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/teams/searchers/repos/${org}/teamonly`,
          { ...as(owner), body: { permission: "pull" } },
        );
        const rq = <T = Search>(who: Principal, text: string) =>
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
          (await rq(olga, `teamonly org:${org}`)).json.total_count,
          0,
          "outsider",
        );
      },
    );
    // The web's search page: each page's calls counted by the web Worker itself (its
    // x-githost-web-subrequests, apps/web/src/middleware.ts), held to fixed ceilings. The API's own
    // per-route ceilings are declared in apps/api/src/routes.ts and enforced by the runtime, so they
    // aren't read here (tests/parity G-git-5).
    await check(
      "search: the web's search pages, code and issues, within fixed subrequest ceilings",
      async () => {
        const viewer = await mk("sv", "user");
        await ok(
          "PUT",
          `/api/admin/repos/${encodeURIComponent(SF)}/grants/${encodeURIComponent(viewer.name)}`,
          { body: { role: "read" } },
        );
        await ok(
          "PUT",
          `/api/admin/repos/${encodeURIComponent(IF)}/grants/${encodeURIComponent(viewer.name)}`,
          { body: { role: "read" } },
        );
        // Involving you on the web: the shell, your repositories (its repo: scope, the five most recent), the search.
        const CEILINGS: Record<string, number> = {
          "GET /search (web, code)": 3,
          "GET /search (web, issues)": 4,
        };
        const costs: Record<string, number> = {};
        for (const [route, path] of [
          ["GET /search (web, code)", `/search?q=zebra_unicorn&type=code`],
          ["GET /search (web, issues)", `/search?q=${iw}&type=issues`],
        ] as const) {
          const r = await call("GET", path, {
            auth: null,
            headers: {
              cookie: `githost_session=${must(viewer.session, "a person's session")}`,
            },
          });
          expect(r.status === 200, `${path}: ${r.status}`);
          const h = r.headers.get("x-githost-web-subrequests");
          expect(
            h !== null && /^\d+$/.test(h),
            `${route}: no x-githost-web-subrequests header (${r.status})`,
          );
          costs[route] = Number(h);
        }
        console.log(`  web search subrequests: ${JSON.stringify(costs)}`);
        for (const [route, n] of Object.entries(costs))
          expect(
            n <= must(CEILINGS[route], route),
            `${route}: ${n} subrequests, ceiling ${CEILINGS[route]}`,
          );
      },
    );
  } // part "search"
  part(null);

  await check(
    "serve:system: stopping it leaves no state directory behind (nothing writes there after it's removed)",
    async () => {
      const state = /state in (\S+?)\)/.exec(
        readFileSync(join(tmp, "serve.log"), "utf8"),
      )?.[1];
      expect(state !== undefined, "serve didn't say where its state is");
      // serve's group (serve and what it started) is gone once stop() returns.
      await server.stop();
      await push.close();
      expect(!existsSync(state), `left ${state} behind`);
      await new Promise((r) => setTimeout(r, 1000));
      expect(
        !existsSync(state),
        `${state} came back after serve stopped (a child still writing)`,
      );
    },
  );
  // Retired: the three audits that ran here (the Durable Object audit from GITHOST_AUDIT's lines in
  // serve's log, collab's per-route audit, and budget's every-route audit) read the old gateway's
  // instrumentation, which serve:system doesn't have by design (api-suites.md, "Moving tests/api
  // onto serve:system"). The system bounds subrequests where they're made, before a request runs:
  // each Worker's route table declares its count and limits.subrequests holds the runtime to it
  // (tests/parity G-5 [G-git-5] for git, A-587 for the Repo Durable Object, A-588 for GraphQL).
  rmSync(tmp, { recursive: true, force: true });
  for (const [what, xs] of Object.entries(lags)) {
    xs.sort((a, b) => a - b);
    console.log(
      `lag ${what} (ms, write returned → visible): n=${xs.length} median=${xs[xs.length >> 1]} max=${xs[xs.length - 1]}`,
    );
  }
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}
/** GET …/blame/*path: each range of lines and the commit that last changed it. */
interface Blame {
  ranges: { lines: number; commit: string }[];
  commits: Record<string, { message: string }>;
  lines: number;
  cached?: boolean;
}
/** GitHub's compare (GET …/compare/base...head). */
interface Compare {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  merge_base_commit: { sha: string };
  commits: { commit: { message: string } }[];
  files: {
    filename: string;
    status: string;
    previous_filename?: string;
    hl?: unknown;
  }[];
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
  pushed_by?: { agent: string } | null;
  files: { filename: string; status: string; previous_filename?: string }[];
}
/** GitHub's contents file (a README is one). */
interface V3File {
  name: string;
  path: string;
  size: number;
  encoding: string;
  content: string;
  html_url: string;
}
/** The `rel="next"` of a Link header, as a path on this host, or null. */
function nextOf(link: string | null): string | null {
  const u = /<([^>]+)>; rel="next"/.exec(link ?? "")?.[1];
  return u === undefined ? null : u.replace(/^https?:\/\/[^/]+/, "");
}
// Code reads (docs/api/repositories.md, docs/api/v3.md): history by path, blame, compare,
// archives, contents, git trees and blobs, READMEs, branches and revalidation, in GitHub's v3
// shapes, checked against git itself on a repo with edits, a rename, a branch and a merge. The old
// /api/repos/<R>/{commits,blame,compare,archive,blob,raw,readme,branches,refs,highlight} shapes
// aren't served (tests/parity G-464): web reads repo's /code directly, and its own shapes (compare's
// hl tokens, a branch's ahead/behind/pull/account, blame's accounts) are apps/web/test/code-reads.test.ts's.
// The gateway's per-response x-githost-subrequests header is gone too: each route declares its
// subrequests in apps/api/src/routes.ts and the runtime holds limits.subrequests (G-git-5).
async function codeReads({
  alice,
  rita,
  olga,
  mk,
}: {
  alice: Principal;
  rita: Principal;
  olga: Principal;
  mk: Helpers["mk"];
}) {
  const R = `code${Date.now().toString(36)}`;
  // A person who reads it, signed in, for the pages web serves (raw bytes).
  const cora = await mk("cora", "user");
  await mkRepo(R, { writers: [alice.name], readers: [rita.name, cora.name] });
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
  const V = `/api/v3/repos/acceptance/${R}`;
  const as = { auth: bearer(rita) };
  const subjects = async (...args: string[]) =>
    (await git(w, "log", "--format=%s", ...args)).split("\n").filter(Boolean);

  await check("code: history by path matches git log -- <path>", async () => {
    for (const p of ["a.txt", "d", "c.txt", "d/renamed.txt"]) {
      const r = await call<V3Commit[]>(
        "GET",
        `${V}/commits?sha=main&path=${encodeURIComponent(p)}`,
        as,
      );
      expect(r.status === 200, `history of ${p}: ${r.status} ${r.text}`);
      eq(
        r.json.map((c) => c.commit.message.trim()),
        await subjects("main", "--", p),
        `history of ${p}`,
      );
    }
    // Paging: one commit per page, following Link.
    const seen: string[] = [];
    let next: string | null = `${V}/commits?sha=main&path=a.txt&per_page=1`;
    while (next !== null) {
      const r: Resp<V3Commit[]> = await call("GET", next, as);
      expect(r.status === 200, `${next}: ${r.status} ${r.text}`);
      seen.push(...r.json.map((c) => c.commit.message.trim()));
      next = nextOf(r.headers.get("link"));
    }
    eq(seen, await subjects("main", "--", "a.txt"), "paged history");
  });
  await check(
    "code: blame matches git blame, cached, with ranges",
    async () => {
      const r = await call<Blame>("GET", `${V}/blame/a.txt?ref=main`, as);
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
      // The old check read `cached: true` off the second answer. That field is the engine's own,
      // not the API's (docs/api/code.md doesn't name it): the Repo keeps the engine's first answer
      // in its code cache and replays it whole (apps/repo/src/code/code-cache.ts cachedRead), so
      // a cached answer says what the first did. What a reader can see is the same answer again.
      eq(
        (await call("GET", `${V}/blame/a.txt?ref=main`, as)).text,
        r.text,
        "second blame, the same answer",
      );
      const part = await ok<Blame>(
        "GET",
        `${V}/blame/a.txt?ref=main&ranges=2-3`,
        as,
      );
      eq(
        part.ranges.reduce((n, h) => n + h.lines, 0),
        2,
        "ranged blame lines",
      );
      eq(
        (await call("GET", `${V}/blame/nope?ref=main`, as)).status,
        404,
        "blame of a missing file",
      );
      // v3 answers a malformed range as GitHub answers bad input, 422 (routes.ts blame).
      eq(
        (await call("GET", `${V}/blame/a.txt?ref=main&ranges=3-1`, as)).status,
        422,
        "bad ranges",
      );
    },
  );
  await check(
    "code: compare between refs (status, counts, commits oldest first, files)",
    async () => {
      const c = await ok<Compare>(
        "GET",
        `${V}/compare/${await git(w, "rev-parse", "feat~1")}...feat`,
        as,
      );
      eq(
        [
          c.status,
          c.ahead_by,
          c.behind_by,
          c.commits.map((x) => x.commit.message.trim()),
          c.files.map((f) => [f.filename, f.status]),
        ],
        ["ahead", 1, 0, ["f1 adds c"], [["c.txt", "added"]]],
        "ahead",
      );
      const d = await ok<Compare>(
        "GET",
        `${V}/compare/feat...${await git(w, "rev-parse", "main^1")}`,
        as,
      );
      eq([d.status, d.ahead_by, d.behind_by], ["diverged", 2, 1], "diverged");
      eq(
        d.commits.map((x) => x.commit.message.trim()),
        ["c4 edits a", "c5 renames b"],
        "oldest first",
      );
      eq(
        d.files.map((f) => [f.filename, f.status, f.previous_filename ?? null]),
        [
          ["a.txt", "modified", null],
          ["d/renamed.txt", "renamed", "d/b.txt"],
        ],
        "files",
      );
      eq(
        (await ok<Compare>("GET", `${V}/compare/main...main`, as)).status,
        "identical",
        "identical",
      );
    },
  );
  await check("code: archives stream and unpack to the tree", async () => {
    for (const [kind, ext] of [
      ["tarball", "tar.gz"],
      ["zipball", "zip"],
    ] as const) {
      const r = await fetch(`${BASE}${V}/${kind}/v1`, {
        headers: { authorization: bearer(rita) },
      });
      expect(r.status === 200, `${ext}: ${r.status}`);
      expect(
        (r.headers.get("content-disposition") ?? "").includes(`${R}-v1.${ext}`),
        `filename: ${r.headers.get("content-disposition")}`,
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
    eq((await call("GET", `${V}/zipball/nope`, as)).status, 404, "unknown ref");
  });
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
      // The engine writes the body and the Worker streams it: byte for byte what the Worker's own
      // JSON.stringify wrote before (oldTreeBody), flat and recursive.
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
      // control character and non-ASCII, which serde_json must escape as JSON.stringify does)
      // truncate in the engine's walk order. GitHub's caps are 100,000 entries or 7 MB of them, and
      // here 7 MB comes first: every entry with its URL is over 70 bytes, so 100,000 can't fit
      // (the old gateway kept only the count). oldTreeBody keeps both, as the engine does.
      const big = `${R}-big`;
      await mkRepo(big, { writers: [alice.name], readers: [rita.name] });
      const bw = join(tmp, "big-tree");
      await git(tmp, "init", "-q", "-b", "main", bw);
      const files = Array.from(
        { length: 100_000 },
        (_, i) => `M 100644 :1 d/f${String(i).padStart(6, "0")}\n`,
      ).join("");
      const stream = `blob\nmark :1\ndata 2\nx\ncommit refs/heads/main\ncommitter T <t@x> 0 +0000\ndata 3\nbig\nM 100644 :1 a.txt\nM 100644 :1 "w/q\\"b\\\\s\\tt\\001é\u{1F600}"\n${files}done\n`;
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
        [bt.status, (bt.json?.tree.length ?? 0) < 100_000, bt.json?.truncated],
        [200, true, true],
        "recursive tree at the 7 MB cap",
      );
      // G-447's bound is bytes: the entries, each with its comma, fit in 7,000,000 bytes, and it's
      // that cap, not the count, that stopped the walk (the next entry wouldn't have fit). The
      // envelope (sha, url, truncated) is outside the cap, so the whole body is a little over.
      const entries = bt.text.slice(
        bt.text.indexOf(`"tree":[`) + `"tree":[`.length,
        bt.text.lastIndexOf(`],"truncated"`),
      );
      const entryBytes = Buffer.byteLength(entries) + 1;
      const longest = Math.max(
        ...(bt.json?.tree ?? []).map(
          (e) => Buffer.byteLength(JSON.stringify(e)) + 1,
        ),
      );
      expect(
        entryBytes <= 7_000_000 && 7_000_000 - entryBytes < longest,
        `recursive tree at the cap: entries take ${entryBytes} bytes (longest ${longest}), want at most 7,000,000 and within one entry of it`,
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
        const r: Resp<V3Commit[]> = await call("GET", next, as);
        expect(r.status === 200, `commits ${r.status} ${r.text}`);
        got.push(...r.json.map((c) => c.commit.message));
        next = nextOf(r.headers.get("link"));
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
      // Highlight tokens are the compare page's (web), never v3's.
      eq(
        cmp.files.some((f) => "hl" in f),
        false,
        "no hl on v3",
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
    "code: a file over 1 MiB has its size and no content; raw has every byte",
    async () => {
      await git(w, "checkout", "-qb", "big");
      const big = "0123456789abcdef\n".repeat(96 * 1024); // 1.5 MiB of text
      put("big.txt", big);
      await commit("big file");
      await git(w, "push", "-q", remote(R, alice), "big");
      await git(w, "checkout", "-q", "main");
      // GitHub's contents past 1 MiB: encoding "none", no content.
      const r = await call<V3File>("GET", `${V}/contents/big.txt?ref=big`, as);
      eq(
        [r.status, r.json.size, r.json.content, r.json.encoding],
        [200, big.length, "", "none"],
        "large file",
      );
      const small = await ok<V3File>("GET", `${V}/contents/a.txt?ref=big`, as);
      eq(
        [Buffer.from(small.content, "base64").toString(), small.encoding],
        [await git(w, "show", "big:a.txt").then((t) => t + "\n"), "base64"],
        "small file inline",
      );
      const raw = await fetch(`${BASE}${V}/contents/big.txt?ref=big`, {
        headers: {
          authorization: bearer(rita),
          accept: "application/vnd.github.raw",
        },
      });
      eq((await raw.arrayBuffer()).byteLength, big.length, "raw bytes");
    },
  );
  // A stranger signed out is told no more than an outsider: a private repository is 404 to both.
  await check("v3: outsiders and anonymous get 404", async () => {
    eq(
      (await call("GET", `${V}/contents/a.txt`, { auth: bearer(olga) })).status,
      404,
      "outsider",
    );
    eq(
      (await call("GET", `${V}/contents/a.txt`, { auth: null })).status,
      404,
      "anonymous",
    );
    eq(
      (await call("GET", `${V}/blame/a.txt`, { auth: bearer(olga) })).status,
      404,
      "outsider blame",
    );
  });
  await check(
    "code: README rendered and sanitized, relative links to this host's pages; raw bytes never run",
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
      await commit("docs: readme");
      await git(w, "push", "-q", remote(R, alice), "docs");
      await git(w, "checkout", "-q", "main");
      const html = {
        ...as,
        headers: { accept: "application/vnd.github.html" },
      };
      const r = await call("GET", `${V}/readme?ref=docs`, html);
      expect(r.status === 200, `readme ${r.status} ${r.text}`);
      const h = r.text;
      // This host's pages for the repository: where its contents' html_url points.
      const v = await ok<V3File>("GET", `${V}/readme?ref=docs`, as);
      const page = new URL(v.html_url).origin + `/acceptance/${R}`;
      const at = page.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      eq(
        [v.name, v.path, v.encoding],
        ["README.md", "README.md", "base64"],
        "v3 readme",
      );
      expect(
        Buffer.from(v.content, "base64").toString().startsWith("# Title"),
        "v3 readme content",
      );
      expect(
        h.startsWith('<div id="readme" class="markdown-body"><h1'),
        `v3 html: ${h.slice(0, 80)}`,
      );
      expect(h.includes('<h1 id="user-content-title">'), `heading id: ${h}`);
      expect(
        new RegExp(`href="${at}/blob\\?ref=docs&amp;path=a\\.txt"`).test(h),
        `blob link: ${h}`,
      );
      expect(
        new RegExp(`href="${at}/tree\\?ref=docs&amp;path=d"`).test(h),
        `tree link: ${h}`,
      );
      expect(h.includes('href="#user-content-title"'), `fragment link: ${h}`);
      expect(
        new RegExp(`src="${at}/raw\\?ref=docs&amp;path=img\\.png"`).test(h),
        `image: ${h}`,
      );
      expect(!/<script|onerror|javascript:/.test(h), `sanitized: ${h}`);
      const t = await call("GET", `${V}/readme/d?ref=docs`, html);
      expect(
        t.status === 200 &&
          t.text.includes("<pre>plain &lt;b&gt;text&lt;/b&gt;\n</pre>"),
        `text README: ${t.status} ${t.text}`,
      );
      eq(
        (await call<V3File>("GET", `${V}/readme/d?ref=docs`, as)).json.name,
        "README.txt",
        "v3 readme in a directory",
      );
      eq(
        (await call("GET", `${V}/readme?ref=main`, as)).status,
        404,
        "no README on main",
      );
      eq((await call("GET", `${V}/readme`, as)).status, 404, "v3 no README");
      // The README's image link is the raw page (web), which a signed-in reader fetches: it keeps
      // its own sandboxing policy, never the pages'. Text shows as text whatever its extension
      // (never runs); a NUL in the first 8000 bytes makes a file binary, as git decides.
      const RAW_CSP =
        "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
      const rawPage = (path: string) =>
        fetch(`${BASE}/acceptance/${R}/raw?ref=docs&path=${path}`, {
          headers: {
            cookie: `githost_session=${must(cora.session, "cora's session")}`,
          },
        });
      const img = await rawPage("img.png");
      await img.arrayBuffer();
      eq(
        [
          img.status,
          img.headers.get("content-type"),
          img.headers.get("x-content-type-options"),
          img.headers.get("cross-origin-resource-policy"),
          img.headers.get("content-security-policy"),
        ],
        [200, "image/png", "nosniff", "same-origin", RAW_CSP],
        "raw image headers: its own sandboxing policy",
      );
      for (const [path, type, body] of [
        ["run.sh", "text/plain; charset=utf-8", "#!/bin/sh\necho hi\n"],
        [
          "page.html",
          "text/plain; charset=utf-8",
          "<script>alert(1)</script>\n",
        ],
        ["blob.dat", "application/octet-stream", "a\0b\n"],
      ] as const) {
        const r = await rawPage(path);
        eq(
          [
            r.status,
            r.headers.get("content-type"),
            r.headers.get("x-content-type-options"),
            r.headers.get("content-security-policy"),
            await r.text(),
          ],
          [200, type, "nosniff", RAW_CSP, body],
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
      // A page: the site-wide policy (Astro's, with its script hashes), and no framing. The old
      // gateway said that with frame-ancestors 'none'; web says it with X-Frame-Options: DENY on
      // every page, as strong (tests/parity A-619).
      const home = await fetch(`${BASE}/`, { headers: { cookie: "" } });
      const meta =
        /<meta http-equiv="content-security-policy" content="([^"]*)"/.exec(
          await home.text(),
        );
      const policy = `${home.headers.get("content-security-policy") ?? ""}; ${meta?.[1] ?? ""}`;
      eq(home.headers.get("x-frame-options"), "DENY", "a page can't be framed");
      expect(
        [
          "object-src 'none'",
          "base-uri 'none'",
          "img-src 'self' data: blob:",
        ].every((d) => policy.includes(d)) &&
          /script-src 'self'( 'sha256-[^']+')*/.test(policy),
        `a page's policy: ${policy}`,
      );
    },
  );
  await check(
    "code: v3 branches: every branch once, paged with Link",
    async () => {
      const heads = (await git(w, "ls-remote", "--heads", remote(R, alice)))
        .split("\n")
        .filter(Boolean)
        .map((l) =>
          must(l.split("\t")[1], "a head").slice("refs/heads/".length),
        )
        .sort();
      const seen: string[] = [];
      let next: string | null = `${V}/branches?per_page=1`;
      while (next !== null) {
        const p: Resp<{ name: string }[]> = await call("GET", next, as);
        expect(p.status === 200, `${next}: ${p.status} ${p.text}`);
        seen.push(...p.json.map((b) => b.name));
        next = nextOf(p.headers.get("link"));
      }
      eq([...seen].sort(), heads, "paged branches");
      eq(
        (await call("GET", `${V}/branches`, { auth: bearer(olga) })).status,
        404,
        "outsider branches",
      );
    },
  );
  await check(
    "v3 code reads revalidate: 304 for If-None-Match, a new ETag once the ref moves",
    async () => {
      const reval = async (
        path: string,
        headers: Record<string, string> = {},
      ) => {
        const a = await call("GET", path, { ...as, headers });
        eq(a.status, 200, `${path} first`);
        const etag = a.headers.get("etag");
        expect(etag !== null, `${path}: no ETag`);
        const b = await call("GET", path, {
          ...as,
          headers: { ...headers, "if-none-match": etag },
        });
        eq(b.status, 304, `${path} revalidated`);
        return etag;
      };
      const tree = await ok<V3Tree>("GET", `${V}/git/trees/main`, as);
      const blob = must(
        tree.tree.find((e) => e.path === "a.txt"),
        "a.txt in the tree",
      ).sha;
      const failed: string[] = [];
      for (const p of [
        `${V}/contents/a.txt?ref=main`,
        `${V}/git/trees/main`,
        `${V}/git/trees/${tree.sha}`,
        `${V}/git/blobs/${blob}`,
        `${V}/commits/main`,
        `${V}/compare/feat...main`,
        `${V}/readme?ref=docs`,
      ])
        await reval(p).catch((e) => failed.push((e as Error).message));
      expect(failed.length === 0, failed.join("; "));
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
      // Authorization comes first (docs/api/v3.md, "Conditional requests"): the tag is checked
      // against the body the caller would get. The old host tagged per caller; here it's the body's
      // hash, so another reader of the same body gets 304, and one who may not read it gets no 304.
      eq(
        (
          await call("GET", `${V}/contents/a.txt?ref=main`, {
            auth: bearer(alice),
            headers: { "if-none-match": json },
          })
        ).status,
        304,
        "another reader of the same body",
      );
      eq(
        (
          await call("GET", `${V}/contents/a.txt?ref=main`, {
            auth: bearer(olga),
            headers: { "if-none-match": json },
          })
        ).status,
        404,
        "an outsider with the tag",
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
