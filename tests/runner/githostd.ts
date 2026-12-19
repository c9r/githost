#!/usr/bin/env node
// githostd against a served githost: the local runner end to end, through the public API only.
//   node tests/runner/githostd.ts --serve    (serves its own host on a free port)
//
// The host is serve:system, claimed by ada, who makes the person and hands them a sign-in link.
// The person isn't an administrator: everything below is what an owner may do. A person makes an agent and a repository, registers this machine as a runner with
// `githostd register`, and starts the agent (the start act). The session is a fake `claude`
// (crates/githostd/tests/fake-claude.ts, as Claude Code's docs describe it): it clones and pushes
// through githostd's credential helper with the agent's session token, calls githost's /mcp with
// the headers githostd's headersHelper gives it, leaves a file uncommitted and a process running,
// and goes idle. Then: githost sees it asleep and its transcript; the person wakes it (the act),
// then mentions the agent and githost wakes it on its own; the person stops it, and the agent's
// unpushed work is on ended/<agent>/<time> in its repository, the leftover process is gone, and
// the transcript is closed. Exit 0 iff every check passes.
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
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fake = join(root, "crates", "githostd", "tests", "fake-claude.ts");
const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
const R = `gd${Date.now().toString(36)}`;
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

function git(cwd: string, ...args: string[]): string {
  // stderr is kept on the error (a refusal is expected in places), not printed.
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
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
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 900_000);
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
  const { token, session: webSession } = await signInByLink(
    BASE,
    link.url,
    OWNER,
    OWNER,
  );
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
    report_secs: 5,
    min_free_bytes: 0,
    pass_env: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
    // githost's plugin, as the person's config names it: the fake takes deliveries as it does.
    plugin_dir: join(root, "plugins", "githost"),
    // A mode githostd replaces on a person's computer: the computer's page says so while it stands.
    permission_mode: "auto",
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
      leave: ["sleep", "600"],
      probeMcp: true,
      takesDeliveries: true,
      idleMs: 2500,
    }),
  );
  // The computer's network, for its socket alone: it can go silent or be cut.
  const net = await network(PORT);
  const log = createWriteStream(join(tmp, "githostd.log"));
  // On Linux githostd starts no agent unless Claude Code's sandbox can run, and the fake has none. So
  // these stand in for its two programs, and the walk runs on a computer without them.
  const stand = join(tmp, "stand-ins");
  mkdirSync(stand, { recursive: true });
  for (const program of ["bwrap", "socat"])
    writeFileSync(join(stand, program), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const startGithostd = (): ChildProcess => {
    const proc = spawn(githostd, ["run", "--home", home], {
      env: {
        ...process.env,
        PATH: `${stand}:${process.env.PATH ?? ""}`,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GITHOSTD_CHANNEL: `ws://127.0.0.1:${net.port}/api/runner/channel`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    proc.stdout.pipe(log, { end: false });
    proc.stderr.pipe(log, { end: false });
    children.push(proc);
    return proc;
  };
  const runnerProc = startGithostd();
  // The githostd running now: the last check before `leave` starts it again.
  let current = runnerProc;
  // The computer's page in settings, as the person sees it signed in.
  const computerPage = async (): Promise<string> => {
    const r = await fetch(new URL(`/settings/runners/${runner.id}`, BASE), {
      headers: { cookie: `githost_session=${webSession}` },
      redirect: "manual",
    });
    const text = await r.text();
    must(r.status === 200, `the computer's page → ${r.status}`);
    return text;
  };
  const SAYS = "githostd on this computer says";

  let session = "";
  const state = async (): Promise<Sessions> =>
    ok<Sessions>("GET", sessionsPath, person.token);
  // To its end: a page holds one stored part, and `Link` names the next. A transcript githost hasn't
  // got yet is "not yet" to the caller; githost failing is an error.
  const readTranscript = async (path: string): Promise<Answer<unknown>> => {
    let text = "";
    let at = path;
    for (let n = 0; n < 50; n++) {
      const a = await call("GET", at, person.token);
      must(a.status < 500, `GET ${at} → ${a.status}: ${a.text.slice(0, 300)}`);
      text += a.text;
      const next = /<([^>]+)>; rel="next"/.exec(a.headers.get("link") ?? "");
      if (next?.[1] === undefined) return { ...a, text };
      const to = new URL(next[1], BASE);
      at = to.pathname + to.search;
    }
    throw new Error(`more than 50 pages at ${path}`);
  };
  const transcript = async (): Promise<Answer<unknown>> =>
    readTranscript(`${sessionsPath}/${session}/transcript?offset=0`);

  await check(
    "start: the start act runs a session on githostd, and it goes running",
    async () => {
      const s = await ok<Session>("POST", sessionsPath, person.token, {
        runner: runner.id,
        repos: [repo.full_name],
        message: "Push a topic branch.",
      });
      session = s.id;
      await until("running", 120, async () =>
        (await state()).sessions[0]?.state === "running" ? true : undefined,
      );
    },
  );

  // The runner's own view of itself, with its credential (MECHANISMS.md §8).
  const runnerToken = readFileSync(join(home, "runner-token"), "utf8").trim();
  interface RunnerView {
    readonly asked_at: number | null;
    readonly online: boolean;
    readonly left_at: number | null;
    readonly left_how: string | null;
  }
  const runnerView = async (): Promise<RunnerView> =>
    ok<RunnerView>("GET", "/api/runner", runnerToken);

  await check(
    "conditions: the computer's page says githostd uses acceptEdits in place of the auto it was set to",
    async () => {
      await until("the condition on the page", 30, async () => {
        const page = await computerPage();
        return page.includes(SAYS) &&
          page.includes("acceptEdits, not the auto this computer was set to")
          ? true
          : undefined;
      });
    },
  );

  await check(
    "socket: the computer took its start down its socket, online, and never asked for work over HTTP",
    async () => {
      const v = await runnerView();
      must(v.online, `online is ${String(v.online)}`);
      must(v.asked_at === null, `it took over HTTP at ${String(v.asked_at)}`);
      must(v.left_at === null, `it left at ${String(v.left_at)}`);
    },
  );

  await check(
    "the session pushed with its session token through githostd's credential helper",
    async () => {
      const line = await until("refs/heads/topic", 60, async () => {
        const l = git(tmp, "ls-remote", authed(url, agent), "refs/heads/topic");
        return l !== "" ? l : undefined;
      });
      // A push with a session token records the session as its commits' provenance.
      const sha = line.split(/\s+/)[0] ?? "";
      const p = await ok<{ sessions: { url: string }[] }>(
        "GET",
        `/api/v3/repos/${repo.full_name}/provenance/${sha}`,
        person.token,
      );
      const want = `/agents/${agent.login}/sessions/${session}`;
      must(
        p.sessions.some((x) => x.url.endsWith(want)),
        `the push's provenance doesn't name the session (${want}): ${JSON.stringify(p.sessions)}`,
      );
    },
  );

  await check(
    "idle: githost sees it asleep, and its transcript shows the MCP accepted the session token",
    async () => {
      await until("asleep", 60, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
      const t = await until("transcript", 30, async () => {
        const r = await transcript();
        return r.status === 200 && r.text.includes("mcp_probe") ? r : undefined;
      });
      must(
        /"type":"mcp","server":"githost","ok":true/.test(t.text),
        `no helper headers: ${t.text.slice(0, 400)}`,
      );
      must(
        /"type":"mcp_probe","server":"githost","status":200/.test(t.text),
        `/mcp didn't take the token: ${grep(t.text, "mcp_probe")}`,
      );
      must(
        /"status":0/.test(grep(t.text, "git push")),
        `the push failed: ${grep(t.text, "git push")}`,
      );
    },
  );

  await check(
    "the process the session left running was stopped when it slept, with a record",
    async () => {
      const rec = readFileSync(join(home, "records.jsonl"), "utf8");
      must(
        /"state":"asleep".*"swept":\[\{[^\]]*sleep 600/.test(rec),
        `no sweep recorded: ${grep(rec, "asleep")}`,
      );
    },
  );

  await check(
    "wake (the act): resumed with its conversation, then asleep again",
    async () => {
      // The conversation it was in before the wake (Claude Code's own session id).
      const before =
        (await state()).sessions.find((x) => x.id === session)?.native_id ?? "";
      must(before !== "", "the session has no native id before the wake");
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(r.status === 202, `wake → ${r.status} ${r.text}`);
      await until("running", 60, async () =>
        (await state()).state === "running" ? true : undefined,
      );
      await until("asleep again", 90, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
      // A wake with nothing to say takes no turn and writes nothing: what shows it resumed is the
      // same conversation afterwards, with the first turn's lines still in its transcript.
      const after =
        (await state()).sessions.find((x) => x.id === session)?.native_id ?? "";
      must(after === before, `woke into ${after}, not ${before}`);
      const t = await transcript();
      must(
        t.text.includes("done for now"),
        "the transcript lost the first turn's lines",
      );
    },
  );

  await check(
    "wake (a mention from its person): githost wakes it on its own",
    async () => {
      await ok("POST", `/api/v3/repos/${repo.full_name}/issues`, person.token, {
        title: "Over to you",
        body: `@${agent.login} please look`,
      });
      await until("running after the mention", 180, async () =>
        (await state()).state === "running" ? true : undefined,
      );
      await until("asleep after the mention", 90, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a dropped connection: silent, then cut, with a session running, which goes on running",
    async () => {
      // A long turn, so the session runs throughout.
      const script = join(folder, ".fake-claude.json");
      const was = readFileSync(script, "utf8");
      const busy = JSON.parse(was) as Record<string, unknown>;
      writeFileSync(script, JSON.stringify({ ...busy, busyMs: 150_000 }));
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(r.status >= 200 && r.status < 300, `wake → ${r.status} ${r.text}`);
      const mine = async () =>
        (await state()).sessions.find((x) => x.id === session);
      await until("running", 60, async () =>
        (await mine())?.state === "running" ? true : undefined,
      );
      const native = (await mine())?.native_id;
      const still = async (when: string): Promise<void> => {
        const s = await mine();
        if (s === undefined) throw new Error(`${when}: no such session`);
        must(s.state === "running", `${when}: githost says ${String(s.state)}`);
        must(s.native_id === native, `${when}: another conversation`);
        must((await runnerView()).online, `${when}: githost says it's offline`);
      };
      // Undisturbed until now, it has never asked for work over HTTP.
      const quiet = await runnerView();
      must(
        quiet.asked_at === null,
        `it took over HTTP at ${String(quiet.asked_at)}`,
      );
      // As a laptop that slept or changed networks: nothing passes, and nobody is told. githostd
      // pings each minute, and gives up on one not answered.
      let before = net.opened();
      net.silence();
      await until("a new socket after the silence", 100, async () =>
        net.opened() > before ? true : undefined,
      );
      await until("online after the silence", 30, async () =>
        (await runnerView()).online ? true : undefined,
      );
      await still("after the silence");
      before = net.opened();
      net.cut();
      await until("gone as it's cut", 30, async () =>
        (await runnerView()).left_at !== null ? true : undefined,
      );
      await until("a new socket after the cut", 60, async () =>
        net.opened() > before && (await runnerView()).online ? true : undefined,
      );
      await still("after the cut");
      // And work still comes down it: the turn ends, the session sleeps.
      writeFileSync(script, was);
      await until("asleep", 180, async () =>
        (await mine())?.state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "stop: ended, by the person, with the unpushed work on ended/<agent>/<time>",
    async () => {
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/cancel`,
        person.token,
      );
      must(r.status === 202, `stop → ${r.status} ${r.text}`);
      const s = await until("ended", 120, async () => {
        const x = (await state()).sessions.find((y) => y.id === session);
        return x?.state === "ended" ? x : undefined;
      });
      must(s.ended_by === person.name, `ended_by ${String(s.ended_by)}`);
      const refs = git(
        tmp,
        "ls-remote",
        authed(url, agent),
        `refs/heads/ended/${agent.login}/*`,
      );
      const ref = refs.split(/\s+/)[1] ?? "";
      must(ref !== "", "no ended branch");
      const check = join(tmp, "check");
      git(tmp, "clone", "-q", authed(url, agent), check);
      git(check, "fetch", "-q", "origin", `${ref}:refs/e2e/kept`);
      must(
        git(check, "show", "refs/e2e/kept:scratch.txt") === "not committed",
        "scratch.txt isn't on the ended branch",
      );
      // Authored as the agent's own commits are (githost's git identity for it, from the job).
      const fmt = "--format=%an <%ae>";
      const author = git(check, "log", "-1", fmt, "refs/e2e/kept");
      const own = git(check, "log", "-1", fmt, "origin/topic");
      must(
        author === own &&
          author.includes(`+${agent.login.replace("/", ".")}@noreply.`),
        `the ended commit's author is ${author}; the agent's own commit's is ${own}`,
      );
      must(
        git(check, "log", "-1", "--format=%cn", "refs/e2e/kept") === "githostd",
        "the ended commit's committer isn't githostd",
      );
      // Create-only: the agent can't move or delete its ended work, even with the same ref name.
      const topic = git(check, "rev-parse", "origin/topic");
      for (const spec of [`+${topic}:${ref}`, `:${ref}`]) {
        let refused = false;
        try {
          git(check, "push", "-q", authed(url, agent), spec);
        } catch {
          refused = true;
        }
        must(refused, `the agent's push ${spec} wasn't refused`);
      }
      must(
        git(tmp, "ls-remote", authed(url, agent), ref).startsWith(
          git(check, "rev-parse", "refs/e2e/kept"),
        ),
        "the ended branch moved",
      );
      // Its grant still holds outside ended/: another branch is refused.
      let outside = false;
      try {
        git(
          check,
          "push",
          "-q",
          authed(url, agent),
          `${topic}:refs/heads/elsewhere`,
        );
      } catch {
        outside = true;
      }
      must(outside, "a push outside the agent's grant wasn't refused");
    },
  );

  await check("the transcript is closed at the end", async () => {
    const t = await until("complete", 30, async () => {
      const r = await transcript();
      return r.headers.get("x-githost-transcript-complete") === "true"
        ? r
        : undefined;
    });
    must(
      t.text.includes("done for now"),
      "the transcript is missing the session's lines",
    );
  });

  await check(
    "the session heard who started it, and githostd cloned the repository the start named",
    async () => {
      const t = await transcript();
      must(
        t.text.includes(`From ${person.name}, who started you`),
        "the prompt doesn't name the starter",
      );
      const sh = t.text.split("\n").find((l) => l.includes("git clone"));
      must(
        sh !== undefined && sh.includes('"status":0'),
        `the clone step: ${String(sh)}`,
      );
      must(
        readFileSync(join(folder, dir, ".git", "config"), "utf8").includes(
          `/${repo.full_name}`,
        ),
        "no clone in the folder",
      );
    },
  );

  await check(
    "started again after the stop: it resumes the same conversation, with its memory",
    async () => {
      const old = (await state()).sessions.find((x) => x.id === session);
      const native = old?.native_id ?? "";
      must(native !== "", "the stopped session has no native id");
      const s2 = await ok<Session>("POST", sessionsPath, person.token, {
        runner: runner.id,
        repos: [repo.full_name],
        message: "What did you do last time?",
      });
      must(
        s2.resumes === session,
        `resumes ${String(s2.resumes)}, not ${session}`,
      );
      const r = await until("the runner's answer", 120, async () => {
        const x = (await state()).sessions.find((y) => y.id === s2.id);
        return typeof x?.resumed === "boolean" ? x : undefined;
      });
      must(r.resumed === true, `started fresh: ${String(r.fresh_why)}`);
      must(
        r.native_id === native,
        `native ${String(r.native_id)}, not ${native}`,
      );
      // Its transcript on githost starts at the resume: the new prompt, not the old lines.
      const t = await until("its transcript", 60, async () => {
        const a = await readTranscript(
          `${sessionsPath}/${s2.id}/transcript?offset=0`,
        );
        return a.text.includes("done for now") ? a : undefined;
      });
      must(
        t.text.includes("You were stopped, and you're started again") &&
          t.text.includes(`From ${person.name}, who started you again`),
        `the resume's prompt: ${t.text.slice(0, 400)}`,
      );
      must(
        !t.text.includes("Push a topic branch."),
        "the stopped session's lines were sent again",
      );
      // Its memory: the conversation it continues holds the first session's words.
      const projects = join(home, "claude", "projects");
      const convo = readdirSync(projects, { recursive: true })
        .map(String)
        .find((f) => f.endsWith(`${native}.jsonl`));
      must(convo !== undefined, "no conversation file");
      const text = readFileSync(join(projects, convo ?? ""), "utf8");
      must(
        text.includes("Push a topic branch.") &&
          text.includes("who started you again"),
        "the conversation didn't continue",
      );
      // Stop it again: a second ended branch.
      const st = await call(
        "POST",
        `${sessionsPath}/${s2.id}/cancel`,
        person.token,
      );
      must(st.status === 202, `stop → ${st.status} ${st.text}`);
      await until("ended", 120, async () => {
        const x = (await state()).sessions.find((y) => y.id === s2.id);
        return x?.state === "ended" ? true : undefined;
      });
    },
  );

  await check(
    "retire: the agent's folder is reclaimed, with a record",
    async () => {
      const r = await call(
        "POST",
        `/api/v3/users/${agent.login}/retire`,
        person.token,
      );
      must(r.status >= 200 && r.status < 300, `retire → ${r.status} ${r.text}`);
      await until("the folder gone", 90, async () => {
        try {
          readFileSync(join(folder, ".fake-claude.json"));
          return undefined;
        } catch {
          return true;
        }
      });
      // The record follows the removal: wait for it.
      await until("the reclaim record", 30, async () =>
        readFileSync(join(home, "records.jsonl"), "utf8").includes(
          '"why":"retired"',
        )
          ? true
          : undefined,
      );
    },
  );

  await check(
    "silent death: githostd killed without a word, githost sees the computer gone (failed), with no heartbeat",
    async () => {
      const pid = runnerProc.pid;
      if (pid === undefined) throw new Error("githostd has no pid");
      process.kill(-pid, "SIGKILL");
      await until("failed", 60, async () => {
        const v = await runnerView();
        return !v.online && v.left_how === "failed" ? true : undefined;
      });
    },
  );

  await check(
    "conditions: with the mode taken out and githostd started again, the page no longer says it",
    async () => {
      const cfgNow = JSON.parse(
        readFileSync(join(home, "config.json"), "utf8"),
      ) as Record<string, unknown>;
      delete cfgNow.permission_mode;
      writeFileSync(join(home, "config.json"), JSON.stringify(cfgNow, null, 2));
      current = startGithostd();
      await until("back online", 60, async () =>
        (await runnerView()).online ? true : undefined,
      );
      await until("the condition gone from the page", 30, async () =>
        (await computerPage()).includes(SAYS) ? undefined : true,
      );
    },
  );

  // `githostd leave`, last, since it takes the computer off. A second agent, since the first is
  // retired, with a session at work and something not committed in its folder.
  const made2 = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    person.token,
    {
      name: `second-${R}`,
      display_name: "Second",
      grant: {
        permissions: { contents: "write", metadata: "read" },
        repositories: [repo.full_name],
        refs: ["refs/heads/second"],
      },
    },
  );
  await ok(
    "PUT",
    `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(made2.login)}`,
    person.token,
    { permission: "push" },
  );
  const second: Agent = { login: made2.login };
  // The first agent is retired by now, and its token with it: the person reads the repository.
  const owner: Agent = { login: person.name, token: person.token };
  const secondPath = `/api/v3/users/${second.login}/sessions`;
  const secondFolder = join(home, "agents", second.login);
  mkdirSync(secondFolder, { recursive: true });
  writeFileSync(
    join(secondFolder, ".fake-claude.json"),
    JSON.stringify({
      sh: [
        `[ -d ${dir} ] || git clone -q ${url} ${dir}`,
        `echo left behind > ${dir}/unsaved.txt`,
      ],
      leave: ["sleep", "600"],
      idleMs: 600_000,
    }),
  );
  const leaveEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const leave = (...more: string[]) =>
    spawnSync(githostd, ["leave", "--home", home, ...more], {
      env: leaveEnv,
      encoding: "utf8",
      timeout: 180_000,
    });
  let secondSession = "";

  await check(
    "leave: refused while githostd runs with the same folder, and nothing changes",
    async () => {
      const s = await ok<Session>("POST", secondPath, person.token, {
        runner: runner.id,
        repos: [repo.full_name],
        message: "Leave something behind.",
      });
      secondSession = s.id;
      await until("running", 120, async () =>
        (await ok<Sessions>("GET", secondPath, person.token)).sessions[0]
          ?.state === "running"
          ? true
          : undefined,
      );
      await until("its file", 60, async () => {
        try {
          return readFileSync(
            join(secondFolder, dir, "unsaved.txt"),
            "utf8",
          ) !== ""
            ? true
            : undefined;
        } catch {
          return undefined;
        }
      });
      const r = leave();
      must(
        r.status === 2 && r.stderr.includes("githostd is running with"),
        `leave beside a running githostd: ${String(r.status)} ${r.stderr}`,
      );
      must(
        (await runnerView()).online,
        "the computer went offline after a refused leave",
      );
    },
  );

  await check(
    "leave: the session ended with its work saved, the computer removed itself, and what githostd put here is gone",
    async () => {
      await stopGroup(current);
      const r = leave();
      must(
        r.status === 0 && r.stdout.includes(`took this computer off ${BASE}`),
        `leave: ${String(r.status)}\n${r.stdout}\n${r.stderr}`,
      );
      must(
        r.stdout.includes(`ended ${second.login}'s session, and saved`),
        `leave didn't say it saved the work: ${r.stdout}`,
      );
      // githost: the session ended, saying why.
      const ended = (
        await ok<Sessions>("GET", secondPath, person.token)
      ).sessions.find((x) => x.id === secondSession);
      must(
        ended?.state === "ended" &&
          (ended.ended_why ?? "").includes("its computer left githost"),
        `the session: ${JSON.stringify(ended)}`,
      );
      // Its work, on its ended branch.
      const refs = git(
        tmp,
        "ls-remote",
        authed(url, owner),
        `refs/heads/ended/${second.login}/*`,
      );
      const ref = refs.split(/\s+/)[1] ?? "";
      must(ref !== "", "no ended branch for the second agent");
      const look = join(tmp, "check-leave");
      git(tmp, "clone", "-q", authed(url, owner), look);
      git(look, "fetch", "-q", "origin", `${ref}:refs/e2e/left`);
      must(
        git(look, "show", "refs/e2e/left:unsaved.txt") === "left behind",
        "unsaved.txt isn't on the ended branch",
      );
      // The computer: removed, by itself, and its credential refused.
      const list = await ok<{
        runners: Runner[];
        removed: { id: string; removed_by: string }[];
      }>("GET", "/api/v3/user/runners", person.token);
      must(
        !list.runners.some((x) => x.id === runner.id),
        "the computer is still listed",
      );
      must(
        list.removed.some((x) => x.id === runner.id && x.removed_by === "self"),
        `not removed by itself: ${JSON.stringify(list.removed)}`,
      );
      const view = await call("GET", "/api/runner", runnerToken);
      must(view.status === 401, `its credential → ${view.status}`);
      const sock = await upgrade(BASE, runnerToken);
      must(sock !== 101, "its socket opened after it left");
      // Nothing more is handed to it: a start on it is refused.
      const again = await call("POST", secondPath, person.token, {
        runner: runner.id,
        message: "Again.",
      });
      must(
        again.status >= 400 && again.status < 500,
        `a start on the removed computer → ${again.status} ${again.text}`,
      );
      // What githostd put here: its credential and settings, and Claude Code's trust of the folder.
      for (const f of ["runner-token", "config.json", "state.json"]) {
        let there = true;
        try {
          readFileSync(join(home, f));
        } catch {
          there = false;
        }
        must(!there, `${f} is still there`);
      }
      const claude = JSON.parse(
        readFileSync(join(home, "claude", ".claude.json"), "utf8"),
      ) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
      must(
        !Object.values(claude.projects ?? {}).some(
          (p) => p.hasTrustDialogAccepted === true,
        ),
        "Claude Code still trusts the agents' folder",
      );
      // The agents' folders stay, and it says where.
      must(
        readFileSync(join(secondFolder, dir, "unsaved.txt"), "utf8").includes(
          "left behind",
        ) && r.stdout.includes("The agents' folders are still in"),
        "the agent's folder, or where it is, wasn't kept",
      );
      const twice = leave();
      must(
        twice.status === 2 && twice.stderr.includes("nothing to leave"),
        `leave again: ${String(twice.status)} ${twice.stderr}`,
      );
    },
  );

  console.log(
    failed === 0
      ? "all checks passed"
      : `${failed} check(s) failed; logs in ${tmp}`,
  );
}

/** The status a WebSocket upgrade to the runner's socket gets with `token`: 101 when it opens. */
function upgrade(base: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(new URL("/api/runner/channel", base), {
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

/** A proxy to `to` on a port of its own, whose open connections can go silent or be cut. */
async function network(to: number): Promise<{
  readonly port: number;
  /** How many connections it has carried. */
  opened(): number;
  /** Nothing more passes on those open now, and neither end is told. */
  silence(): void;
  /** Those open now end. */
  cut(): void;
}> {
  let count = 0;
  let open: (readonly [Socket, Socket])[] = [];
  const server = createServer((near) => {
    count++;
    const far = connect(to, "127.0.0.1");
    near.pipe(far).pipe(near);
    for (const s of [near, far]) s.on("error", () => undefined);
    open.push([near, far]);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return {
    port: (server.address() as AddressInfo).port,
    opened: () => count,
    silence() {
      for (const [near, far] of open) {
        near.unpipe(far);
        far.unpipe(near);
        // Read and dropped, so writes into it go on succeeding, as into a dead connection.
        near.resume();
        far.resume();
      }
      open = [];
    },
    cut() {
      for (const [near, far] of open) {
        near.destroy();
        far.destroy();
      }
      open = [];
    },
  };
}

function must1<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

function authed(url: string, a: Agent): string {
  // A scoped login has a `/`, which a URL's user part can't hold as is.
  return url.replace(
    "://",
    `://${encodeURIComponent(a.login)}:${encodeURIComponent(a.token ?? "")}@`,
  );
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
