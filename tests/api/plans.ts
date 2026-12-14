#!/usr/bin/env node
// Plans end to end (apps/gateway/src/plans; docs/api/billing.md "Plan and usage"): pushes are never
// charged or refused for time (their engine minutes are the operator's figure); CI minutes are
// each job's own time rounded up, warned at 80% and 100%, refused past the grace (110%) at
// dispatch with a failed check run that says why; storage is warned on every push past 80% and
// refused past 110% (at discovery, or a pack too big, whole); repositories and agents at their
// counts; inbox notices; a month rolls over; a plan change lifts a limit; deleting a repository
// frees its storage; and the counters stay exact under concurrent pushes.
// (That nothing changes without PLANS is run.ts's "accounts" part: the plan routes are 404s,
// and every other part runs without PLANS.)
//
// It serves its own host with tiny plans (GITHOST_PLANS), a 2-minute engine idle time
// (GITHOST_ENGINE_IDLE_MS) and the dev clock (GITHOST_DEV_CLOCK, to move time), and a fake runner.
//   node tests/api/plans.ts --serve        (or PORT=… against a host served with those settings)
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { auditCheck, installRecorder } from "./budget.ts";
import {
  must,
  type CallOpts,
  type Helpers,
  type Resp,
  type ShResult,
} from "./types.ts";

/** A principal made through POST /api/users: its name and token. */
interface Account {
  name: string;
  token: string;
}
/** A warning in GET /user/plan. */
interface PlanWarning {
  code: string;
  level: number;
}
/** What an administrator set (or a restore put back) for an account's plan. */
interface Assignment {
  plan: string;
  source: string;
  reason: string;
  changed_at: string;
}
/** GET /user/plan (and /orgs/:org/plan). */
interface PlanView {
  account: string;
  plan: { name: string };
  ci_minutes: { used: number };
  storage: { used_bytes: number };
  agents: { count: number; included: number };
  warnings: PlanWarning[];
  assignment?: Assignment | null;
}
/** GET /admin/accounts/:login/plan: the operator's view. */
interface AdminPlanView {
  assignment: Assignment | null;
  engine_minutes: number;
}
/** An inbox notice (GET /user/notices). */
interface Notice {
  subject: { type: string; title: string };
  repository: unknown;
}
/** An error body that may carry a plan_limit (403) and where to go (hint). */
interface PlanLimitBody {
  message: string;
  hint?: string;
  documentation_url?: string;
  plan_limit?: { code: string; included: number };
}
/** A repository as GET /repos/:o/:r answers: its id, and the header's plan warning. */
interface RepoView {
  id: number;
  plan_warnings?: PlanWarning[];
  plan_page?: string;
}
/** A workflow run and a job (their ids and conclusions), a check run's output. */
interface WorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
}
/** What the runner's internal door answers when a run is registered. */
interface Registered {
  runId: number;
  jobIds: Record<string, number>;
}
import type { FakeRunner } from "./fake-runner.ts";
import { startFakeRunner } from "./fake-runner.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

export const PLANS = {
  default: "free",
  plans: {
    free: {
      label: "Free",
      limits: { ciMinutes: 10, storage: 300_000, repositories: 3, agents: 2 },
    },
    paid: {
      label: "Paid",
      price: "$10 a month",
      stripePrice: "price_test_paid",
      limits: { ciMinutes: 1000, storage: 10_000_000_000 },
    },
    tiny: { label: "Tiny", limits: { storage: 1 } },
  },
};
const IDLE_MIN = 2;

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8793);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
installRecorder(BASE);
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-plans-"),
);
console.log(`scratch: ${tmp}`);
let failures = 0;
let server: ChildProcess | null = null;
process.on("exit", () => {
  if (server !== null)
    try {
      process.kill(-server.pid!, "SIGTERM");
    } catch {}
  rmSync(tmp, { recursive: true, force: true });
});
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as [NodeJS.Signals, number][])
  process.once(sig, () => process.exit(code));

const expect: Helpers["expect"] = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq: Helpers["eq"] = (a, b, what) =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
async function check(name: string, fn: () => unknown) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd: string, args: string[], cwd?: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 1 << 26,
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
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

async function call<T = unknown>(
  method: string,
  path: string,
  { auth = `Bearer ${TOKEN}`, body, headers = {} }: CallOpts = {},
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(auth !== null && auth !== "" ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    status: res.status,
    json: json as T,
    text,
    headers: res.headers,
    sub: Number(res.headers.get("x-githost-subrequests")),
  } satisfies Resp<T> & { sub: number };
}
async function ok<T = unknown>(
  method: string,
  path: string,
  opts?: CallOpts,
): Promise<T> {
  const r = await call<T>(method, path, opts);
  if (r.status >= 300)
    throw new Error(`${method} ${path} → ${r.status} ${r.text}`);
  return r.json;
}

async function serve(runner: FakeRunner) {
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      RUNNER_URL: runner.url,
      INTERNAL_SECRET: runner.secret,
      GITHOST_PLANS: JSON.stringify(PLANS),
      GITHOST_ENGINE_IDLE_MS: String(IDLE_MIN * 60_000),
      GITHOST_DEV_CLOCK: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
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
    child.on("exit", (c) =>
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
    );
  });
  return child;
}

async function main() {
  const runner = await startFakeRunner();
  if (process.argv.includes("--serve")) server = await serve(runner);
  const R = `pl${Date.now().toString(36)}`;
  const v3 = (p: string) => `/api/v3${p}`;
  const bearer = (a: Account) => `Bearer ${a.token}`;
  const person = async (n: string) =>
    ok<Account>("POST", "/api/users", { body: { login: `${n}-${R}` } });
  const clock = (at: string | null) =>
    ok("PUT", "/api/dev/clock", { body: { at } });
  const plan = async (a: Account) =>
    ok<PlanView>("GET", v3("/user/plan"), { auth: bearer(a) });
  const setPlan = (login: string, p: string) =>
    ok("PUT", v3(`/admin/accounts/${login}/plan`), {
      body: { plan: p, reason: "test" },
    });
  const newRepo = async (a: Account, name: string) =>
    call<PlanLimitBody>("POST", v3("/user/repos"), {
      auth: bearer(a),
      body: { name },
    });
  const remote = (a: Account, repo: string) =>
    `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${a.name}/${repo}.git`;
  /** A work tree with one commit holding `bytes` of incompressible data. */
  let n = 0;
  const work = async (bytes: number, branch = "main") => {
    const dir = join(tmp, `w${n++}`);
    await git(tmp, "init", "-q", "-b", branch, dir);
    writeFileSync(join(dir, "blob.bin"), randomBytes(bytes));
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", `c${n}`);
    return dir;
  };
  const push = (dir: string, url: string, ref = "HEAD:refs/heads/main") =>
    sh("git", ["push", "-q", url, ref], dir);
  /** The bytes R2 holds under a repository's packs (the dev R2 listing). */
  const packBytes = async (a: Account, repo: string) => {
    const id = (
      await ok<RepoView>("GET", v3(`/repos/${a.name}/${repo}`), {
        auth: bearer(a),
      })
    ).id;
    const l = await ok<{ sizes: number[] }>(
      "GET",
      `/api/dev/r2?prefix=${encodeURIComponent(`packs/r${id}/`)}`,
    );
    return l.sizes.reduce((x, y) => x + y, 0);
  };
  /**
   * The bytes of the repository's live packs: R2 also holds a repack's merged packs through their
   * grace (ARCHITECTURE.md "Repack"), which storage no longer counts.
   */
  const liveBytes = async (a: Account, repo: string) => {
    const { packs } = await ok<{ packs: string[] }>(
      "GET",
      v3(`/repos/${a.name}/${repo}/forks/network`),
    );
    const id = (
      await ok<RepoView>("GET", v3(`/repos/${a.name}/${repo}`), {
        auth: bearer(a),
      })
    ).id;
    const l = await ok<{ keys: string[]; sizes: number[] }>(
      "GET",
      `/api/dev/r2?prefix=${encodeURIComponent(`packs/r${id}/`)}`,
    );
    return l.keys.reduce(
      (sum, k, i) =>
        packs.includes(k.slice("packs/".length))
          ? sum + (l.sizes[i] ?? 0)
          : sum,
      0,
    );
  };

  const adminPlan = (login: string) =>
    ok<AdminPlanView>("GET", v3(`/admin/accounts/${login}/plan`));
  /** The account's notices in its inbox (githost's GET /user/notices), waiting for the queue to deliver. */
  const notices = async (a: Account, want: number) => {
    let got: Notice[] = [];
    for (let i = 0; i < 40; i++) {
      got = await ok<Notice[]>("GET", v3("/user/notices?all=true"), {
        auth: bearer(a),
      });
      if (got.length >= want) break;
      await sleep(250);
    }
    return got;
  };
  /** A commit on top of `w`'s HEAD (a few bytes). */
  const commit = async (w: string, text: string) => {
    writeFileSync(join(w, "more.txt"), text);
    await git(w, "add", ".");
    await git(w, "commit", "-qm", text);
  };

  await clock("2031-03-10T12:00:00Z");

  await check(
    "plan and usage: GET /user/plan shows the default plan, empty usage, this month (UTC), and where refusing starts",
    async () => {
      const a = await person("pv");
      const p = await plan(a);
      eq(
        p,
        {
          account: a.name,
          plan: { name: "free", label: "Free", description: null, price: null },
          period: {
            name: "2031-03",
            start: "2031-03-01T00:00:00.000Z",
            end: "2031-04-01T00:00:00.000Z",
          },
          ci_minutes: { used: 0, included: 10, refused_at: 11 },
          storage: {
            used_bytes: 0,
            included_bytes: 300_000,
            refused_at_bytes: 330_000,
          },
          repositories: { included: 3 },
          agents: { count: 0, included: 2 },
          warnings: [],
        },
        "plan",
      );
      eq(
        (await call("GET", v3("/user/plan"), { auth: null })).status,
        401,
        "anonymous",
      );
      eq(
        (await call("GET", v3("/orgs/nobody-here/plan"), { auth: bearer(a) }))
          .status,
        404,
        "no such org",
      );
      eq(
        (
          await call("PUT", v3(`/admin/accounts/${a.name}/plan`), {
            auth: bearer(a),
            body: { plan: "paid" },
          })
        ).status,
        404,
        "only administrators set plans",
      );
      eq(
        (
          await call("GET", v3(`/admin/accounts/${a.name}/plan`), {
            auth: bearer(a),
          })
        ).status,
        404,
        "only administrators see the operator's view",
      );
      eq(
        (
          await call("PUT", v3(`/admin/accounts/${a.name}/plan`), {
            body: { plan: "gold" },
          })
        ).status,
        422,
        "an unconfigured plan",
      );
    },
  );

  await check(
    "the operator's view says which plan was set (null: the default), and a restore sets it back as it was (scripts/backup.ts)",
    async () => {
      const a = await person("pa");
      eq((await adminPlan(a.name)).assignment, null, "the default");
      await setPlan(a.name, "paid");
      const set = (await adminPlan(a.name)).assignment!;
      eq(
        [set.plan, set.source, set.reason, typeof set.changed_at],
        ["paid", "admin", "test", "string"],
        "set by an administrator",
      );
      eq(
        (await plan(a)).assignment,
        undefined,
        "the account's own view doesn't say",
      );
      // What a backup recorded, put back with its source and time.
      const was = {
        plan: "tiny",
        source: "stripe",
        reason:
          "customer.subscription.updated evt_1: subscription sub_1 active",
        changed_at: "2031-02-01T00:00:00.000Z",
      };
      await ok("PUT", v3(`/admin/accounts/${a.name}/plan`), { body: was });
      eq((await adminPlan(a.name)).assignment, was, "restored as it was");
      eq(
        (
          await call("PUT", v3(`/admin/accounts/${a.name}/plan`), {
            body: { plan: "free", source: "billing" },
          })
        ).status,
        422,
        "a source that isn't one",
      );
      eq(
        (
          await call("PUT", v3(`/admin/accounts/${a.name}/plan`), {
            body: { plan: "free", changed_at: "yesterday" },
          })
        ).status,
        422,
        "a time that isn't one",
      );
    },
  );

  await check(
    "org plan: members and the org's agents see it; outsiders get 404",
    async () => {
      const uma = await person("uma");
      const out = await person("out");
      const org = `org-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(uma),
        body: { login: org },
      });
      const p = await ok<PlanView>("GET", v3(`/orgs/${org}/plan`), {
        auth: bearer(uma),
      });
      eq(
        [p.account, p.plan.name, p.ci_minutes.used],
        [org, "free", 0],
        "owner sees it",
      );
      eq(
        (await call("GET", v3(`/orgs/${org}/plan`), { auth: bearer(out) }))
          .status,
        404,
        "outsider",
      );
      eq(
        (await ok<PlanView>("GET", v3(`/orgs/${org}/plan`))).account,
        org,
        "administrator",
      );
    },
  );

  await check(
    "repositories: the plan's 3 are allowed, the 4th is refused (403, GitHub-shaped, plan_limit with a stable code); deleting one frees a place",
    async () => {
      const a = await person("rp");
      for (const i of [1, 2, 3])
        eq((await newRepo(a, `r${i}`)).status, 201, `repository ${i}`);
      const r = await newRepo(a, "r4");
      eq(
        [r.status, r.json.plan_limit],
        [
          403,
          {
            code: "repositories_limit",
            account: a.name,
            plan: "free",
            used: 3,
            included: 3,
            refused_at: 3,
          },
        ],
        "refused",
      );
      expect(
        /owns 3 repositories, as many as the Free plan allows/.test(
          r.json.message,
        ),
        `message: ${r.json.message}`,
      );
      expect(
        r.json.hint?.endsWith("/settings/billing") === true &&
          r.json.documentation_url !== undefined &&
          r.json.documentation_url !== "",
        `hint ${r.json.hint}`,
      );
      expect(r.sub <= 16, `subrequests ${r.sub}`);
      eq(
        (await call("DELETE", v3(`/repos/${a.name}/r1`), { auth: bearer(a) }))
          .status,
        204,
        "delete one",
      );
      eq((await newRepo(a, "r4")).status, 201, "then the 4th fits");
    },
  );

  await check(
    "agents: the plan's 2 are allowed, the 3rd is refused (403, plan_limit)",
    async () => {
      const a = await person("ag");
      for (const i of [1, 2])
        eq(
          (
            await call("POST", v3("/user/agents"), {
              auth: bearer(a),
              body: { login: `ag${i}-${R}` },
            })
          ).status,
          201,
          `agent ${i}`,
        );
      const r = await call<PlanLimitBody>("POST", v3("/user/agents"), {
        auth: bearer(a),
        body: { login: `ag3-${R}` },
      });
      eq(
        [r.status, r.json.plan_limit?.code, r.json.plan_limit?.included],
        [403, "agents_limit", 2],
        `refused: ${r.text}`,
      );
      eq(
        (await plan(a)).agents,
        { count: 2, included: 2 },
        "agents in the plan",
      );
    },
  );

  await check(
    "pushes are never charged or refused for time; their engine minutes (min(gap, idle), at least 1) are the operator's figure only",
    async () => {
      const a = await person("gm");
      eq((await newRepo(a, "g")).status, 201, "repo");
      const url = remote(a, "g");
      const w = await work(1000);
      eq((await push(w, url)).code, 0, "first push");
      eq(
        (await adminPlan(a.name)).engine_minutes,
        IDLE_MIN,
        "a cold engine: the idle time",
      );
      await commit(w, "second");
      eq((await push(w, url)).code, 0, "second push at once");
      eq(
        (await adminPlan(a.name)).engine_minutes,
        IDLE_MIN + 1,
        "a warm engine: 1 minute",
      );
      await clock("2031-03-10T12:30:00Z");
      for (let i = 0; i < 8; i++) {
        await commit(w, `burst ${i}`);
        eq((await push(w, url)).code, 0, `push ${i} of a burst`);
      }
      eq(
        (await adminPlan(a.name)).engine_minutes,
        2 * IDLE_MIN + 1 + 7,
        "cold again, then warm",
      );
      const p = await plan(a);
      eq(
        [p.ci_minutes.used, p.warnings, "engine_minutes" in p],
        [0, [], false],
        "the account is charged nothing and never sees engine minutes",
      );
      await clock("2031-03-10T12:00:00Z");
    },
  );

  await check(
    "storage: under 80% quiet; a pack past 110% refused whole in git's words; past 80% every push warns, the inbox is told once, the repository's header shows it; at 110% discovery refuses; deleting frees it",
    async () => {
      const a = await person("st");
      eq((await newRepo(a, "s")).status, 201, "repo");
      const url = remote(a, "s");
      const w1 = await work(200_000);
      const p1 = await push(w1, url);
      eq(p1.code, 0, "200 kB of 300 kB");
      expect(!/githost:/.test(p1.stderr), `no warning under 80%: ${p1.stderr}`);
      const used1 = (await plan(a)).storage.used_bytes;
      eq(used1, await packBytes(a, "s"), "storage is the repository's packs");
      const w2 = join(tmp, "st-2");
      await git(tmp, "clone", "-q", url, w2);
      writeFileSync(join(w2, "big.bin"), randomBytes(150_000));
      await git(w2, "add", ".");
      await git(w2, "commit", "-qm", "big");
      const r = await push(w2, url);
      expect(r.code !== 0, "refused");
      expect(
        /storage limit/.test(r.stderr) &&
          /githost: This push would add .* past 330 kB, where the Free plan \(300 kB\) refuses new storage/.test(
            r.stderr,
          ),
        `git's words: ${r.stderr}`,
      );
      expect(
        /largest: .*\/s /.test(r.stderr) &&
          /\/settings\/billing/.test(r.stderr),
        `what to do: ${r.stderr}`,
      );
      eq((await plan(a)).storage.used_bytes, used1, "nothing kept");
      eq(await packBytes(a, "s"), used1, "nothing left in R2");
      await git(w2, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(w2, "more.bin"), randomBytes(50_000));
      await git(w2, "add", ".");
      await git(w2, "commit", "-qm", "more");
      const p2 = await push(w2, url);
      eq(p2.code, 0, "50 kB more fits");
      const p = await plan(a);
      eq(p.storage.used_bytes, await packBytes(a, "s"), "both packs counted");
      eq(
        p.warnings.map((x) => [x.code, x.level]),
        [["storage_warning", 80]],
        "past 80%",
      );
      await commit(w2, "warned");
      const p3 = await push(w2, url);
      eq(p3.code, 0, "pushes go on");
      expect(
        /remote: githost: storage \d+ kB of 300 kB \(8\d%\) on the Free plan\. Over 330 kB, pushes and uploads are refused\. Free space or upgrade\. http.*\/settings\/billing/.test(
          p3.stderr,
        ),
        `a remote: warning: ${p3.stderr}`,
      );
      const n = await notices(a, 1);
      eq(
        n.map((x) => [x.subject.type, x.repository]),
        [["AccountNotice", null]],
        "one notice in the inbox",
      );
      const notice = must(n[0], "the notice");
      expect(
        /storage .* \(8\d%\) on the Free plan/.test(notice.subject.title),
        `notice: ${notice.subject.title}`,
      );
      const gh = await ok<{ repository: { full_name: string } | null }[]>(
        "GET",
        v3("/notifications?all=true"),
        { auth: bearer(a) },
      );
      expect(
        gh.every((t) => t.repository !== null),
        "GitHub's list has no repo-less threads",
      );
      const detail = await ok<RepoView>(
        "GET",
        `/api/repos/${encodeURIComponent(`${a.name}/s`)}`,
        { auth: bearer(a) },
      );
      eq(
        [detail.plan_warnings?.[0]?.code, detail.plan_page],
        ["storage_warning", "/settings/billing"],
        "the header's warning, for the admin",
      );
      await setPlan(a.name, "tiny");
      await commit(w2, "tiny");
      const t = await push(w2, url);
      expect(
        t.code !== 0 &&
          /remote: githost: .*'s storage is .* of the 1 kB the Tiny plan includes .*so pushes and uploads are refused\. To push again, free space by deleting repositories, releases, artifacts or caches you no longer need \(largest: /.test(
            t.stderr,
          ),
        `discovery refuses: ${t.stderr}`,
      );
      eq(
        (await call("DELETE", v3(`/repos/${a.name}/s`), { auth: bearer(a) }))
          .status,
        204,
        "delete the repository",
      );
      eq((await plan(a)).storage.used_bytes, 0, "its storage is freed");
    },
  );

  await check(
    "concurrent pushes: storage and the engine minutes are exact",
    async () => {
      const a = await person("cc");
      await setPlan(a.name, "paid");
      const names = ["c1", "c2", "c3", "c4"];
      for (const r of names) eq((await newRepo(a, r)).status, 201, r);
      const firsts = await Promise.all(names.map(() => work(30_000)));
      const pushed = await Promise.all(
        firsts.map((w, i) => push(w, remote(a, must(names[i], `repo ${i}`)))),
      );
      eq(
        pushed.map((p) => p.code),
        [0, 0, 0, 0],
        "four first pushes at once",
      );
      eq(
        (await adminPlan(a.name)).engine_minutes,
        4 * IDLE_MIN,
        "each a cold engine",
      );
      const ws = [];
      for (let i = 0; i < 4; i++) {
        const w = join(tmp, `cc-${i}`);
        await git(tmp, "clone", "-q", remote(a, "c1"), w);
        writeFileSync(join(w, `b${i}.bin`), randomBytes(25_000));
        await git(w, "add", ".");
        await git(w, "commit", "-qm", `b${i}`);
        ws.push(w);
      }
      const same = await Promise.all(
        ws.map((w, i) => push(w, remote(a, "c1"), `HEAD:refs/heads/b${i}`)),
      );
      eq(
        same.map((p) => p.code),
        [0, 0, 0, 0],
        `four pushes to one repository at once: ${same.map((p) => p.stderr).join(" | ")}`,
      );
      eq(
        (await adminPlan(a.name)).engine_minutes,
        4 * IDLE_MIN + 4,
        "each a warm engine: 1 minute",
      );
      // Repacks run on their alarms meanwhile, swapping a repository's packs and its storage in
      // one step each: read until a moment between them, up to 30 s.
      let sum = -1;
      let used = 0;
      for (const end = Date.now() + 30_000; sum !== used && Date.now() < end;) {
        if (sum !== -1) await sleep(250);
        sum = 0;
        for (const r of names) sum += await liveBytes(a, r);
        used = (await plan(a)).storage.used_bytes;
      }
      eq(used, sum, "storage is every pack, once");
    },
  );

  await check(
    "CI minutes: each job's own time rounded up; warned at 80% and 100% (inbox, once each); refused past 110% with a failed check run that says why; a new month or a larger plan runs again",
    async () => {
      const a = await person("ci");
      eq((await newRepo(a, "w")).status, 201, "repo");
      const w = join(tmp, "ci-w");
      await git(tmp, "init", "-q", "-b", "main", w);
      mkdirSync(join(w, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(w, ".github/workflows/ci.yml"),
        "name: CI\non: [workflow_dispatch]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
      );
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "ci");
      eq((await push(w, remote(a, "w"))).code, 0, "push");
      const sha = await git(w, "rev-parse", "HEAD");
      const V = v3(`/repos/${a.name}/w`);
      const internal = async <T = unknown>(
        method: string,
        path: string,
        body: unknown,
      ): Promise<T> => {
        const res = await fetch(BASE + path, {
          method,
          headers: {
            "x-githost-secret": runner.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        expect(res.status < 300, `${path} → ${res.status} ${text}`);
        return JSON.parse(text) as T;
      };
      /**
       * A workflow_dispatch, and the runner's copy of it once it arrives (it's sent after the 204,
       * so it's waited for; a push's own dispatch never counts). `ms`: how long to wait for one that
       * shouldn't come.
       */
      const dispatch = async (ms = 30_000) => {
        const before = runner.dispatches.length;
        eq(
          (
            await call("POST", `${V}/actions/workflows/ci.yml/dispatches`, {
              auth: bearer(a),
              body: { ref: "main" },
            })
          ).status,
          204,
          "dispatch (GitHub answers 204)",
        );
        for (
          const t0 = Date.now();
          ;
          await new Promise((r) => setTimeout(r, 100))
        ) {
          const d = runner.dispatches
            .slice(before)
            .find(
              (x) =>
                x.repo === `${a.name}/w` && x.event === "workflow_dispatch",
            );
          if (d !== undefined || Date.now() - t0 > ms) return d ?? null;
        }
      };
      /** A run whose jobs take `secs` seconds each, run to completion through the runner's API. */
      const run = async (secs: number[]) => {
        const d = await dispatch();
        expect(d !== null, "the runner got it");
        const jobs = secs.map((_, i) => ({
          key: `j${i}`,
          name: `j${i}`,
          needs: [],
        }));
        const reg = await internal<Registered>("POST", "/internal/ci/runs", {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs,
        });
        const t0 = Date.parse("2031-03-10T12:00:00Z");
        for (const [i, s] of secs.entries()) {
          const J = `/internal/ci/jobs/${a.name}/w/${reg.jobIds[`j${i}`]}`;
          await internal("POST", J, {
            status: "in_progress",
            startedAt: new Date(t0).toISOString(),
            steps: [],
          });
          await internal("POST", J, {
            status: "completed",
            conclusion: "success",
            startedAt: new Date(t0).toISOString(),
            completedAt: new Date(t0 + s * 1000).toISOString(),
            steps: [],
          });
        }
        return reg.runId;
      };
      await run([150, 30]);
      eq(
        (await plan(a)).ci_minutes.used,
        3 + 1,
        "2.5 minutes → 3 and 0.5 → 1, per job; no runner tail",
      );
      await run([270]);
      const p8 = await plan(a);
      eq(
        [p8.ci_minutes.used, p8.warnings.map((x) => [x.code, x.level])],
        [9, [["ci_minutes_warning", 80]]],
        "90%: warned",
      );
      eq((await notices(a, 1)).length, 1, "one notice at 80%");
      await run([60]);
      eq(
        (await plan(a)).warnings.map((x) => x.level),
        [100],
        "100%: warned, not refused",
      );
      eq((await notices(a, 2)).length, 2, "a second notice at 100%");
      expect((await dispatch()) !== null, "at 10 of 10 a run still starts");
      // That run is left registered-not-run; one more minute (to 11) through a fresh run passes the grace.
      await run([60]);
      eq((await plan(a)).ci_minutes.used, 11, "11 of 10");
      expect(
        (await dispatch(3_000)) === null,
        "past 110%: never sent to a runner",
      );
      // The refusal is recorded where the dispatch would have been sent: after the 204, so waited for.
      let runs: WorkflowRun[] = [];
      let refused: WorkflowRun | undefined;
      for (
        const t0 = Date.now();
        refused === undefined && Date.now() - t0 < 30_000;
        await new Promise((r) => setTimeout(r, 250))
      ) {
        runs = (
          await ok<{ workflow_runs: WorkflowRun[] }>(
            "GET",
            `${V}/actions/runs`,
            { auth: bearer(a) },
          )
        ).workflow_runs;
        refused = runs.find(
          (r) => r.status === "completed" && r.conclusion === "failure",
        );
      }
      expect(
        refused !== undefined,
        `a failed run: ${JSON.stringify(runs.map((r) => [r.status, r.conclusion]))}`,
      );
      const jobs = (
        await ok<{ jobs: { id: number }[] }>(
          "GET",
          `${V}/actions/runs/${refused.id}/jobs`,
          { auth: bearer(a) },
        )
      ).jobs;
      const why = (
        await ok<{ output: { title: string; summary: string } }>(
          "GET",
          `${V}/check-runs/${jobs[0]!.id}`,
          { auth: bearer(a) },
        )
      ).output;
      expect(
        why.title === "Not started: CI minutes used up",
        `title: ${why.title}`,
      );
      expect(
        /githost: .* has used 11 CI minutes in March, past 11 \(the Free plan includes 10\), so new CI runs are refused until April 1 \(UTC\)\. Upgrade to run sooner\..*\/settings\/billing/.test(
          why.summary,
        ),
        `why: ${why.summary}`,
      );
      eq(
        (await plan(a)).ci_minutes.used,
        11,
        "a refused dispatch costs nothing",
      );
      // A new month (UTC) starts again; so does a larger plan.
      await clock("2031-04-01T00:00:05Z");
      eq((await plan(a)).ci_minutes.used, 0, "April");
      expect((await dispatch()) !== null, "April: runs again");
      await clock("2031-03-31T23:00:00Z");
      expect((await dispatch(3_000)) === null, "back in March: refused");
      await setPlan(a.name, "paid");
      expect((await dispatch()) !== null, "on Paid: runs again at once");
      await clock("2031-04-10T12:00:00Z");
    },
  );

  await check(
    "storage is one figure for everything kept (M6): release assets, CI artifacts and caches count with packs, and each upload is refused at reservation past 110%, in the same words",
    async () => {
      const a = await person("m6");
      eq((await newRepo(a, "k")).status, 201, "repo");
      const w = join(tmp, "m6-w");
      await git(tmp, "init", "-q", "-b", "main", w);
      mkdirSync(join(w, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(w, ".github/workflows/ci.yml"),
        "name: CI\non: [workflow_dispatch]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
      );
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "ci");
      eq((await push(w, remote(a, "k"))).code, 0, "push");
      const packs = (await plan(a)).storage.used_bytes;
      const V = v3(`/repos/${a.name}/k`);
      const rel = await ok<{ id: number }>("POST", `${V}/releases`, {
        auth: bearer(a),
        body: { tag_name: "v1", target_commitish: "main" },
      });
      const asset = (name: string, bytes: number) =>
        fetch(`${BASE}${V}/releases/${rel.id}/assets?name=${name}`, {
          method: "POST",
          headers: {
            authorization: bearer(a),
            "content-type": "application/octet-stream",
          },
          body: randomBytes(bytes),
        }).then(async (r) => ({
          status: r.status,
          json: (await r.json()) as PlanLimitBody & { id: number },
        }));
      const big = await asset("big.bin", 200_000);
      eq(big.status, 201, `a 200 kB asset: ${JSON.stringify(big.json)}`);
      eq(
        (await plan(a)).storage.used_bytes,
        packs + 200_000,
        "the asset counts",
      );
      const over = await asset("more.bin", 150_000);
      eq(
        [over.status, over.json.plan_limit?.code],
        [403, "storage_limit"],
        `refused past 330 kB: ${JSON.stringify(over.json)}`,
      );
      expect(
        /This release asset upload would add 150 kB .* past 330 kB/.test(
          over.json.message,
        ) && /\/settings\/billing/.test(over.json.hint!),
        `words: ${over.json.message}`,
      );
      eq(
        (await plan(a)).storage.used_bytes,
        packs + 200_000,
        "nothing reserved for the refused one",
      );
      // CI: a running job's artifact and cache entry, through the runner's door.
      const sha = await git(w, "rev-parse", "HEAD");
      const before = runner.dispatches.length;
      eq(
        (
          await call("POST", `${V}/actions/workflows/ci.yml/dispatches`, {
            auth: bearer(a),
            body: { ref: "main" },
          })
        ).status,
        204,
        "dispatch",
      );
      const d = runner.dispatches
        .slice(before)
        .find((x) => x.repo === `${a.name}/k`);
      expect(d !== undefined, "the runner got it");
      const door = async <T = unknown>(
        method: string,
        path: string,
        body: unknown,
      ) => {
        const res = await fetch(BASE + path, {
          method,
          headers: {
            "x-githost-secret": runner.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {}
        return { status: res.status, json: json as T, text };
      };
      const reg = (
        await door<Registered>("POST", "/internal/ci/runs", {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs: [{ key: "build", name: "build", needs: [] }],
        })
      ).json;
      const job = reg.jobIds.build;
      eq(
        (
          await door("POST", `/internal/ci/jobs/${a.name}/k/${job}`, {
            status: "in_progress",
            startedAt: new Date().toISOString(),
            steps: [],
          })
        ).status,
        200,
        "job running",
      );
      const art = await door(
        "POST",
        `/internal/ci/artifacts/${a.name}/k/${job}`,
        { name: "bin", size: 100_000 },
      );
      eq(art.status, 201, `an artifact that fits: ${art.text}`);
      eq(
        (await plan(a)).storage.used_bytes,
        packs + 300_000,
        "its reservation counts at once",
      );
      const cache = (size: number) =>
        door("POST", `/internal/ci/caches/${a.name}/k/${job}`, {
          key: `k${size}`,
          version: "ab".repeat(32),
          size,
        });
      const c1 = await cache(50_000);
      expect(
        c1.status === 403 &&
          /githost: This cache entry upload would add 50 kB/.test(c1.text),
        `a cache entry past 330 kB: ${c1.status} ${c1.text}`,
      );
      const a2 = await door(
        "POST",
        `/internal/ci/artifacts/${a.name}/k/${job}`,
        { name: "bin2", size: 50_000 },
      );
      expect(
        a2.status === 403 &&
          /githost: This artifact upload would add 50 kB/.test(a2.text),
        `an artifact past 330 kB: ${a2.status} ${a2.text}`,
      );
      eq(
        (
          await call("DELETE", `${V}/releases/assets/${big.json.id}`, {
            auth: bearer(a),
          })
        ).status,
        204,
        "delete the asset",
      );
      eq(
        (await plan(a)).storage.used_bytes,
        packs + 100_000,
        "deleting frees it",
      );
      eq((await cache(50_000)).status, 201, "then the cache entry fits");
    },
  );

  await check(
    "subrequests: a push's discovery with plans on (held, with the rest of this run, by the audit below)",
    async () => {
      const a = await person("au");
      eq((await newRepo(a, "x")).status, 201, "repo");
      const r = await fetch(
        `${BASE}/${a.name}/x.git/info/refs?service=git-receive-pack`,
        { headers: { authorization: `Basic ${btoa(`${a.name}:${a.token}`)}` } },
      );
      eq(r.status, 200, "a push's discovery");
      await r.arrayBuffer();
    },
  );
  await auditCheck({ check, expect, plans: true });
  await clock(null);
}

try {
  await main();
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${(e as Error).stack}`);
}
console.log(failures > 0 ? `${failures} failed` : "all passed");
process.exit(failures > 0 ? 1 : 0);
