#!/usr/bin/env node
// githostd's edge against a served githost (MECHANISMS.md §7, §8): what githostd reports of an
// agent's run, and when, as people and agents meet it through the API, with the rows each use
// writes counted (a counting serve, tests/system/rows.ts).
//   node tests/runner/githostd-edge.ts --serve    (serves its own counting host on a free port)
//
// The same person, agent and runner as tests/runner/githostd.ts, with the fake `claude`
// (crates/githostd/tests/fake-claude.ts). Checks:
// - a transcript is uploaded when a turn ends (a long turn also every 30 s, as the live view, until
//   githost carries live chunks in memory), not per line;
// - a runner with nothing changing sends no report, and writes no rows, between keepalives;
// - a turn refused at the agent's budget is a hold: asleep (waiting, budget), and funding the
//   agent wakes it;
// - a turn that ended on a usage limit sleeps at once, and githost wakes it when the limit resets,
//   or a minute later if that has already passed;
// - a renewal its computer refuses (its Claude Code is too old) leaves the old session running;
// - a renewal githostd hasn't answered doesn't end the old session; once answered, the old one has
//   ended and the new one runs;
// - a turn the computer stopped under (githostd and Claude Code killed at once) carries on in the same
//   conversation when githostd starts again, told that its machine stopped.
// Prints rows per use. Exit 0 iff every check passes.
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { servePort } from "../port.ts";
import { readRows, traceNow, useKey, type Use } from "../system/rows.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fake = join(root, "crates", "githostd", "tests", "fake-claude.ts");
const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
const R = `ge${Date.now().toString(36)}`;
const OWNER = `owner-${R}`;
const CLAIM = randomBytes(24).toString("hex");
const idp = await claimIdp(BASE, ["ada", OWNER]);
const tmp = mkdtempSync(join(tmpdir(), "githostd-served-"));
// githostd's home: short, for its socket path (the test uses the TCP helper anyway).
const shortBase = (() => {
  try {
    mkdirSync("/tmp/claude", { recursive: true });
    return "/tmp/claude";
  } catch {
    return tmp;
  }
})();
const home = mkdtempSync(join(shortBase, "gd-"));

let failed = 0;
const children: ChildProcess[] = [];

async function check(name: string, f: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await f();
    console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function must(cond: boolean, what: string): void {
  if (!cond) throw new Error(what);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

interface Answer<T> {
  status: number;
  json: T;
  headers: Headers;
  text: string;
}

async function call<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<Answer<T>> {
  const init: RequestInit = {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(`${BASE}${path}`, init);
  const text = await r.text();
  let json = {} as T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    // ndjson or empty: the text is kept.
  }
  return { status: r.status, json, headers: r.headers, text };
}

async function ok<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const r = await call<T>(method, path, token, body);
  must(
    r.status >= 200 && r.status < 300,
    `${method} ${path} → ${r.status}: ${r.text.slice(0, 300)}`,
  );
  return r.json;
}

async function until<T>(
  what: string,
  secs: number,
  f: () => Promise<T | undefined>,
): Promise<T> {
  // `undefined` is "not yet" and is asked again; anything `f` throws (a refused request, a 5xx, a
  // dropped connection) fails at once with its own message rather than as a timeout.
  const deadline = Date.now() + secs * 1000;
  while (Date.now() < deadline) {
    const v = await f();
    if (v !== undefined) return v;
    await sleep(500);
  }
  throw new Error(`timed out after ${secs} s waiting for ${what}`);
}

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: randomBytes(16).toString("hex"),
      ADMIN_CLAIM: CLAIM,
      GITHOST_COUNT_SUBREQUESTS: "1",
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error("no ready line")),
      3 * 3_600_000,
    );
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(
        new Error(`serve exited ${String(c)}; see ${join(tmp, "serve.log")}`),
      ),
    );
  });
  return child;
}

/** Whether any process is left in the group `pid` leads. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop a detached child and everything in its process group, with time to clean up. The group,
 * not the child: pnpm can exit while the workerd it started is still running, so this waits for
 * the whole group to go, and kills what's left after 20 s.
 */
async function stopGroup(c: ChildProcess): Promise<void> {
  const pid = c.pid;
  if (pid === undefined || !groupAlive(pid)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Gone between the check and the signal.
  }
  for (let i = 0; i < 40 && groupAlive(pid); i++) await sleep(500);
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
}

/**
 * The fake's sessions and what they left running lead groups of their own (as Claude Code's
 * daemon's do, outliving githostd), so stopping githostd leaves them: the fake kills each.
 */
function reapFakes(): void {
  spawnSync(process.execPath, [fake, "reap"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") },
    stdio: "ignore",
    timeout: 10_000,
  });
}

// Killed from outside (a timeout, Ctrl-C): nothing async runs, so kill every group at once.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(sig, () => {
    for (const c of children) {
      if (c.pid !== undefined) {
        try {
          process.kill(-c.pid, "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
    reapFakes();
    process.exit(130);
  });
}

interface Person {
  name: string;
  token: string;
}
interface Agent {
  login: string;
  token?: string;
}
interface Repo {
  full_name: string;
  clone_url: string;
}
interface Runner {
  id: string;
}
interface Session {
  id: string;
  state: string;
  ended_why: string | null;
  ended_by: string | null;
  native_id: string | null;
  resumes?: string | null;
  resumed?: boolean | null;
  fresh_why?: string | null;
}
interface Sessions {
  state: string;
  sessions: Session[];
}

async function main(): Promise<void> {
  children.push(await serve());

  // githostd, as the person will have built it.
  execFileSync("cargo", ["build", "--offline", "-q", "-p", "githostd"], {
    cwd: root,
    stdio: "inherit",
  });
  const githostd = join(root, "target", "debug", "githostd");

  // The person, as an administrator hands one in: made, then signed in once through their link.
  // A sign-in link is made in the administrator's signed-in session, never with a token.
  const { token: admin, session: adminSession } = await claimFirstAdminSession(
    BASE,
    CLAIM,
    "ada",
  );
  await ok("POST", "/api/v3/admin/users", admin, { login: OWNER });
  const link = await ok<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    adminSession,
    { login: OWNER },
  );
  const { token } = await signInByLink(BASE, link.url, OWNER, OWNER);
  const person: Person = { name: OWNER, token };
  // The person's agent, with a token of its own for this test's checks (the session never sees it).
  const repo = await ok<Repo>("POST", "/api/v3/user/repos", person.token, {
    name: `work-${R}`,
  });
  // The person's agent, made as the owner makes one, with a grant that reaches one repository
  // and one branch: its ended work goes outside that, under the ended/ rule.
  const made = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    person.token,
    {
      name: `pilot-${R}`,
      display_name: "Pilot",
      grant: {
        permissions: { contents: "write", issues: "write", metadata: "read" },
        repositories: [repo.full_name],
        refs: ["refs/heads/topic"],
      },
    },
  );
  await ok(
    "PUT",
    `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(made.login)}`,
    person.token,
    {
      permission: "push",
    },
  );
  // A token of the agent's own for this test's checks (the session never sees it).
  const minted = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${made.login}/tokens`,
    person.token,
    {
      name: "e2e checks",
      permissions: { contents: "write", metadata: "read" },
      repositories: [repo.full_name],
      // Given on the person's token, it ends no later than that one does: a day is plenty.
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    },
  );
  const agent: Agent = { login: made.login, token: minted.token };
  const url =
    repo.clone_url !== "" ? repo.clone_url : `${BASE}/${repo.full_name}.git`;
  const dir = repo.full_name.split("/")[1] ?? "work";
  const sessionsPath = `/api/v3/users/${agent.login}/sessions`;

  // Register this machine (the person's token, as the owner's run does), then point githostd at
  // the fake claude. This sandbox refuses Unix sockets, so the helpers listen on loopback.
  // A Claude Code login that has run once: register marks the agents' folder trusted in it
  // (the fake, like `claude --bg`, refuses an untrusted folder).
  mkdirSync(join(home, "claude"), { recursive: true });
  writeFileSync(join(home, "claude", ".claude.json"), '{"numStartups": 1}');
  execFileSync(
    githostd,
    [
      "register",
      "--home",
      home,
      "--host",
      BASE,
      "--name",
      `test-${R}`,
      "--capacity",
      "2",
    ],
    {
      env: {
        ...process.env,
        GITHOST_TOKEN: person.token,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
      },
      stdio: "inherit",
    },
  );
  const cfg = JSON.parse(
    readFileSync(join(home, "config.json"), "utf8"),
  ) as Record<string, unknown>;
  Object.assign(cfg, {
    claude: fake,
    helper: "tcp:127.0.0.1:0",
    tick_secs: 1,
    // The keepalive as githostd ships it: between keepalives, only a change sends a report.
    report_secs: 240,
    // Well past the 5 s a hold takes, so a sleep for a hold is told from one for idleness.
    idle_sleep_secs: 25,
    min_free_bytes: 0,
    pass_env: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    // githost's plugin, as the person's config names it: the fake takes deliveries as it does.
    plugin_dir: join(root, "plugins", "githost"),
  });
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg, null, 2));
  const runners = await ok<{ runners: Runner[] }>(
    "GET",
    "/api/v3/user/runners",
    person.token,
  );
  const runner = must1(
    runners.runners[0],
    "the registered runner isn't listed",
  );

  // What the session does, in its folder.
  const folder = join(home, "agents", agent.login);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, ".fake-claude.json"),
    JSON.stringify({
      // Run again on every resume, so each step is idempotent. githost may already have cloned it.
      sh: [
        `[ -d ${dir} ] || git clone -q ${url} ${dir}`,
        `cd ${dir} && if ! git rev-parse -q --verify refs/heads/topic >/dev/null; then git checkout -qb topic && echo pushed > new.txt && git add new.txt && git commit -qm topic && git push -q origin topic; fi`,
        `echo not committed > ${dir}/scratch.txt`,
      ],
      probeMcp: true,
      takesDeliveries: true,
      // A long turn whose transcript grows as it runs, then idle and alive, as Claude Code keeps
      // a finished background session until githostd's idle timeout puts it to sleep.
      busyMs: 10_000,
      busyLines: 4,
      stayAlive: true,
    }),
  );
  const log = createWriteStream(join(tmp, "githostd.log"));
  /** githostd, as the computer starts it: in a group of its own, its output to the log. */
  const startRunner = (): ChildProcess => {
    const c = spawn(githostd, ["run", "--home", home], {
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    c.stdout.pipe(log, { end: false });
    c.stderr.pipe(log, { end: false });
    children.push(c);
    return c;
  };
  let runnerProc = startRunner();

  let session = "";
  const state = async (): Promise<Sessions> =>
    ok<Sessions>("GET", sessionsPath, person.token);
  // A transcript githost hasn't got yet is "not yet" to the caller; githost failing is an error.
  const readTranscript = async (path: string): Promise<Answer<unknown>> => {
    const a = await call("GET", path, person.token);
    must(a.status < 500, `GET ${path} → ${a.status}: ${a.text.slice(0, 300)}`);
    return a;
  };
  /** What githost has of it, to the end: a page holds one stored part, and `Link` names the next. */
  const transcript = async (): Promise<Answer<unknown>> => {
    let page = await readTranscript(
      `${sessionsPath}/${session}/transcript?offset=0`,
    );
    let text = page.text;
    for (let n = 0; n < 50; n++) {
      const next = /<([^>]+)>; rel="next"/.exec(page.headers.get("link") ?? "");
      if (next?.[1] === undefined) return { ...page, text };
      const at = new URL(next[1], BASE);
      page = await readTranscript(at.pathname + at.search);
      text += page.text;
    }
    throw new Error("the transcript had more than 50 pages");
  };

  /** Every use the counting serve traced since `t`. */
  const usesSince = async (t: number): Promise<Use[]> =>
    (await readRows(BASE, t)).filter((u) => u.start >= t);
  const written = (us: Use[]): number => us.reduce((n, u) => n + u.written, 0);
  const read = (us: Use[]): number => us.reduce((n, u) => n + u.read, 0);
  const table: string[] = [];
  const measure = (what: string, us: Use[]): void => {
    // Each route's share, so a write says whose it is.
    const keys = [...new Set(us.map(useKey))]
      .sort()
      .map((k) => {
        const of = us.filter((u) => useKey(u) === k);
        return `${k} ×${of.length} (${written(of)} W)`;
      })
      .join("; ");
    table.push(
      `| ${what} | ${us.length} | ${read(us)} | ${written(us)} | ${keys} |`,
    );
  };
  const setScript = (s: Record<string, unknown>): void => {
    writeFileSync(join(folder, ".fake-claude.json"), JSON.stringify(s));
  };
  const mine = (s: Sessions): Session | undefined =>
    s.sessions.find((x) => x.id === session);

  await check(
    "a turn's transcript is uploaded when the turn ends, not as it's written",
    async () => {
      const t0 = await traceNow(BASE);
      const s = await ok<Session>("POST", sessionsPath, person.token, {
        runner: runner.id,
        repos: [repo.full_name],
        message: "Build it.",
      });
      session = s.id;
      await until("running", 120, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      // While the turn runs (10 s, a line every 2 s, under the live tail's 30 s), githost
      // doesn't follow it line by line.
      const during: number[] = [];
      const turnEnds = Date.now() + 7_000;
      while (Date.now() < turnEnds) {
        const r = await transcript();
        during.push(r.status === 200 ? r.text.length : 0);
        await sleep(500);
      }
      // At most one upload: the live view's, which goes every 30 s while a run counts as watched
      // (every run does, until githost says which ones someone has open).
      const sizes = new Set(during.filter((n) => n > 0));
      must(sizes.size <= 1, `uploaded as it was written: ${during.join(",")}`);
      // Then the turn ends (the session stays running, idle) and it's all there.
      const t = await until("transcript at the turn's end", 30, async () => {
        const r = await transcript();
        return r.status === 200 && r.text.includes("done for now")
          ? r
          : undefined;
      });
      must(
        t.text.includes("step 4"),
        "the turn's lines aren't in the transcript",
      );
      const uses = await usesSince(t0);
      const puts = uses.filter((u) => /transcript/.test(useKey(u)));
      measure("start, one long turn, its transcript", uses);
      measure("transcript saved at the turn's end", puts);
      must(
        puts.length > 0,
        `no transcript upload traced: ${[...new Set(uses.map(useKey))].join("; ")}`,
      );
    },
  );

  await check(
    "asleep at the idle timeout, then a runner with nothing changing writes nothing",
    async () => {
      await until("asleep", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
      // Let the sleep's own report and save settle, then watch half a minute of nothing.
      await sleep(5_000);
      const t0 = await traceNow(BASE);
      await sleep(30_000);
      const uses = await usesSince(t0);
      measure("idle runner, 30 s, nothing changing", uses);
      const reports = uses.filter((u) => /report/.test(useKey(u)));
      // The job take's poll writes when it last asked, and its credential's check when that was last used, until a computer's jobs are pushed to it
      // (runner/own-1): measured above, and not the report's.
      const others = uses.filter(
        (u) => !/take|\/runner\/verify/.test(useKey(u)),
      );
      must(
        reports.length === 0 && written(others) === 0,
        `${reports.length} report(s), ${written(others)} rows written besides the take's: ${[...new Set(others.map(useKey))].join("; ")}`,
      );
    },
  );

  await check(
    "a turn the model door refused at the budget is a hold: asleep, not failed",
    async () => {
      // As Claude Code writes the model door's 400 in a container.
      setScript({
        answer: {
          isApiErrorMessage: true,
          apiErrorStatus: 400,
          message: {
            model: "<synthetic>",
            content: [
              {
                type: "text",
                text: "API Error: 400 This agent's budget is spent, so the call wasn't made: whoever is above it can raise it",
              },
            ],
          },
        },
      });
      const t0 = await traceNow(BASE);
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(r.status === 202, `wake → ${r.status} ${r.text}`);
      await until("running", 60, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      const s = await until("asleep", 60, async () => {
        const x = mine(await state());
        return x?.state === "asleep" ? x : undefined;
      });
      must(
        s.ended_why === null,
        `it carries a failure: ${String(s.ended_why)}`,
      );
      const rec = readFileSync(join(home, "records.jsonl"), "utf8");
      must(
        rec.includes('"asleep":"budget"'),
        `githostd didn't read a budget hold: ${grep(rec, "asleep")}`,
      );
      measure("wake, a turn held at the budget, asleep", await usesSince(t0));
      // And funding it is what wakes it, with nothing else sent.
      setScript({ idleMs: 500 });
      const f = await ok<{ resumed: boolean }>(
        "POST",
        `/api/v3/users/${agent.login}/budget`,
        person.token,
        { amount_usd: 5 },
      );
      must(f.resumed, "funding it didn't say it goes on");
      await until("running once funded", 60, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      await until("asleep again", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a turn that ended on a limit sleeps at once, and githost wakes it when the limit resets",
    async () => {
      const resets = Date.now() + 45_000;
      // As Claude Code 2.1.3xx writes it; its process then stays up, idle.
      setScript({
        stayAlive: true,
        answer: {
          isApiErrorMessage: true,
          apiErrorStatus: 429,
          error: "rate_limit",
          apiError: "usage_limit_reached",
          quotaLimits: { status: "rejected", resetsAt: resets },
          message: {
            model: "<synthetic>",
            content: [{ type: "text", text: "You've hit your weekly limit" }],
          },
        },
      });
      const t0 = await traceNow(BASE);
      const w = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(w.status === 202, `wake → ${w.status} ${w.text}`);
      await until("running", 30, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      const ran = Date.now();
      await until("asleep for the limit", 30, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
      const took = Date.now() - ran;
      must(
        took < 20_000,
        `asleep after ${took} ms: the idle timeout, not the hold`,
      );
      const rec = readFileSync(join(home, "records.jsonl"), "utf8");
      must(
        rec.includes('"asleep":"limit"'),
        `no limit read: ${grep(rec, "asleep")}`,
      );
      measure("wake, a turn ended on a limit, asleep", await usesSince(t0));
      setScript({ idleMs: 500 });
      await until("woken by githost once the limit reset", 150, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      must(Date.now() >= resets - 1_000, "woken before the limit reset");
      await until("asleep again", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a limit whose reset has already passed still has githost wake it, about a minute later",
    async () => {
      setScript({
        stayAlive: true,
        answer: {
          isApiErrorMessage: true,
          apiErrorStatus: 429,
          error: "rate_limit",
          apiError: "usage_limit_reached",
          quotaLimits: { status: "rejected", resetsAt: Date.now() - 60_000 },
          message: {
            model: "<synthetic>",
            content: [{ type: "text", text: "You've hit your weekly limit" }],
          },
        },
      });
      const w = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(w.status === 202, `wake → ${w.status} ${w.text}`);
      await until("running", 30, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      await until("asleep for the limit", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
      const slept = Date.now();
      setScript({ idleMs: 500 });
      await until("woken by githost", 180, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      const after = Math.round((Date.now() - slept) / 1000);
      console.log(`     woken ${after} s after it slept`);
      must(after >= 30, `woken after ${after} s: no floor against a loop`);
      await until("asleep again", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a renewal its computer refuses leaves the old session running, and githost says so",
    async () => {
      setScript({ stayAlive: true });
      const w = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(w.status === 202, `wake → ${w.status} ${w.text}`);
      await until("running", 60, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      // A Claude Code too old to keep an agent to its own files: no agent starts with it.
      const version = join(home, "claude", "fake", "version");
      mkdirSync(dirname(version), { recursive: true });
      writeFileSync(version, "2.1.0");
      const t0 = await traceNow(BASE);
      try {
        const r = await ok<{ id: string }>(
          "POST",
          `${sessionsPath}/${session}/renew`,
          person.token,
          { message: "Start over." },
        );
        const next = await until("the new session refused", 60, async () => {
          const x = (await state()).sessions.find((s) => s.id === r.id);
          return x?.state === "ended" ? x : undefined;
        });
        must(
          next.ended_why?.includes("2.1.0") === true,
          `the new session ended for ${String(next.ended_why)}`,
        );
        await until("the old one running again", 60, async () =>
          mine(await state())?.state === "running" ? true : undefined,
        );
        measure("renewal refused: the old one goes on", await usesSince(t0));
        // Past githostd's next look at its sessions, it still is.
        await sleep(10_000);
        const old = mine(await state());
        must(
          old?.state === "running",
          `the old session is ${String(old?.state)} (${String(old?.ended_why)})`,
        );
      } finally {
        rmSync(version, { force: true });
      }
    },
  );

  await check(
    "a renewal githostd hasn't answered doesn't end the old session; answered, the new one runs",
    async () => {
      setScript({ stayAlive: true });
      if (mine(await state())?.state !== "running") {
        const w = await call(
          "POST",
          `${sessionsPath}/${session}/wake`,
          person.token,
        );
        must(w.status === 202, `wake → ${w.status} ${w.text}`);
      }
      await until("running", 60, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      // githostd can't answer: stopped where it stands.
      const pid = runnerProc.pid ?? 0;
      process.kill(pid, "SIGSTOP");
      let renewed = "";
      try {
        const r = await call(
          "POST",
          `${sessionsPath}/${session}/renew`,
          person.token,
          { message: "Start over." },
        );
        must(
          r.status >= 200 && r.status < 300,
          `renew → ${r.status} ${r.text}`,
        );
        renewed = (r.json as { id?: string }).id ?? "";
        await sleep(15_000);
        const old = mine(await state());
        must(
          old !== undefined && old.state !== "ended",
          `the old session is ${String(old?.state)} (${String(old?.ended_why)}) with its renewal unanswered`,
        );
      } finally {
        process.kill(pid, "SIGCONT");
      }
      const t0 = await traceNow(BASE);
      await until("the old one ended for its renewal", 120, async () => {
        const x = mine(await state());
        return x?.state === "ended" ? x : undefined;
      });
      const all = await state();
      const next = all.sessions.find(
        (x) => x.id !== session && x.state === "running",
      );
      must(
        next !== undefined && (renewed === "" || next.id === renewed),
        `no new session running: ${JSON.stringify(all.sessions.map((x) => [x.id, x.state]))}`,
      );
      measure("renewal answered: old ended, new running", await usesSince(t0));
    },
  );

  await check(
    "a turn its computer stopped under carries on when githostd starts again, told so",
    async () => {
      const live = (await state()).sessions.find((x) => x.state === "running");
      if (live === undefined)
        throw new Error("no session running to stop under");
      session = live.id;
      // A long turn, begun by a wake once its idle timeout has put it to sleep.
      setScript({ busyMs: 600_000 });
      await until("asleep", 90, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
      const w = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(w.status === 202, `wake → ${w.status} ${w.text}`);
      await until("running", 60, async () =>
        mine(await state())?.state === "running" ? true : undefined,
      );
      await sleep(3_000);
      // The computer stops: githostd and every Claude Code process at once, with no word to githost.
      const pid = runnerProc.pid ?? 0;
      process.kill(-pid, "SIGKILL");
      reapFakes();
      // Back up, the agent answers its next turn at once and goes to sleep after it.
      setScript({ idleMs: 500 });
      const t0 = await traceNow(BASE);
      runnerProc = startRunner();
      const roster = join(home, "claude", "fake", "roster.json");
      const told = await until(
        "woken, told its machine stopped",
        90,
        async () => {
          let rows: { next?: string; runs?: number }[] = [];
          try {
            rows = JSON.parse(readFileSync(roster, "utf8")) as typeof rows;
          } catch {
            // Read as the fake writes it: asked again.
            return undefined;
          }
          return rows.find(
            (r) =>
              r.next?.startsWith("The machine you were working on stopped") ===
              true,
          );
        },
      );
      must(
        (told.runs ?? 0) >= 2,
        `the conversation didn't go on: ${JSON.stringify(told).slice(0, 300)}`,
      );
      await until("asleep after carrying on", 60, async () =>
        mine(await state())?.state === "asleep" ? true : undefined,
      );
      const s = mine(await state());
      must(
        s?.ended_why === null || s?.ended_why === undefined,
        `it was left failed: ${String(s?.ended_why)}`,
      );
      measure(
        "machine stopped mid-turn: woken to carry on",
        await usesSince(t0),
      );
    },
  );

  console.log("\n| use | invocations | R | W | where |\n|---|---|---|---|---|");
  for (const l of table) console.log(l);

  console.log(
    failed === 0
      ? "all checks passed"
      : `${failed} check(s) failed; logs in ${tmp}`,
  );
}

function must1<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

function grep(text: string, needle: string): string {
  return text
    .split("\n")
    .filter((l) => l.includes(needle))
    .join("\n")
    .slice(0, 600);
}

try {
  await main();
} catch (e) {
  failed++;
  console.log(
    `FAIL setup: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
  );
} finally {
  for (const c of children.reverse()) await stopGroup(c);
  await idp.close();
  reapFakes();
  if (failed === 0) {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  } else {
    console.log(`kept for a look: ${tmp} and ${home}`);
  }
}
process.exitCode = failed === 0 ? 0 : 1;
