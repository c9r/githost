#!/usr/bin/env node
// A stand-in for Claude Code's `claude` in githostd's tests, behaving as Claude Code's docs
// (code.claude.com/docs/en/cli-reference, agent-view, sessions; read 2026-12-13) describe the
// parts the runner uses. No `claude` is reachable from agents' sandboxes here.
//
// - `claude --bg "<prompt>" [--session-id <uuid>] [--name n] [--settings f] [--mcp-config f]
//   [--plugin-dir d] [--permission-mode m] [--no-chrome]`: starts a background session under a
//   supervisor (here, a detached process) and returns at once, printing
//   `backgrounded · <short id> · <name>` and the management commands.
// - `claude --resume <full id> --bg [flags]`: on a running session, configuration flags make it
//   exit 1 and send nothing; on an exited one it restarts the session with its launch flags carried
//   (or, with the `resumeCopy` knob, continues as a copy under a new id and prints a `note:` line).
// - `claude stop <id>`: stops it (state `stopped`).
// - `claude agents --json [--all]`: rows {id, sessionId, cwd, kind, state, status?, pid?, startedAt, name}.
// - `claude reap` (the fake's own, for tests' teardown): kills every process group it started.
//
// A session process writes its transcript to $CLAUDE_CONFIG_DIR/projects/<cwd, non-alphanumerics
// as '-'>/<sessionId>.jsonl, connects to its MCP server by running the config's headersHelper (as
// Claude Code does at session start), follows `.fake-claude.json` in its folder if present (files to
// write, git commands to run, a command to leave running), and exits after `idleMs`, as a
// background session's process exits when idle. Knobs in $CLAUDE_CONFIG_DIR/fake/knobs.json.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

type Flags = {
  model?: string;
  effort?: string;
  settings?: string;
  mcpConfig?: string;
  pluginDir?: string;
  permissionMode?: string;
  noChrome?: boolean;
  settingSources?: string;
  strictMcp?: boolean;
  /** `--remote-control <name>`: not kept by a resume, which has to say it again. */
  remoteControl?: string;
};
type Row = {
  id: string;
  sessionId: string;
  cwd: string;
  kind: "background";
  state: "working" | "done" | "stopped" | "failed";
  status?: "busy" | "idle";
  pid?: number;
  startedAt: number;
  name?: string;
  prompt: string;
  /** The prompt the latest resume brought, if any. */
  next?: string;
  flags: Flags;
  runs: number;
  /** A copy a resume made: with resumeQuiet, like the session it copied, it writes nothing. */
  copy?: boolean;
  /** Its Remote Control link, while it runs under Remote Control: new at each start and resume. */
  link?: string;
};
type Knobs = {
  /** `claude respawn` fails, as it does where the session's record in ~/.claude/jobs isn't. */
  failRespawn?: boolean;
  resumeCopy?: boolean;
  /** With resumeCopy: no `note:` line, as Claude Code 2.1.348 makes a copy for flags given again. */
  copyQuietly?: boolean;
  failStart?: boolean;
  skipMcp?: boolean;
  /** A resumed session writes nothing to its conversation: it has yet to begin a turn. */
  resumeQuiet?: boolean;
  /** `claude stop` fails and stops nothing. */
  failStop?: boolean;
  /** Every session is listed as running, whatever becomes of its process. */
  neverGone?: boolean;
  /**
   * The shared daemon's environment, which `claude --bg` sessions take theirs from: whoever first
   * started the daemon (another agent's session, on the owner's second run). Only the settings'
   * `env` goes over it.
   */
  daemonEnv?: Record<string, string>;
};
type Script = {
  /** Folders (relative to the session's) to wait for before anything else, as an agent waits for a clone githostd makes after launch. */
  waitFor?: string[];
  write?: Record<string, string>;
  git?: string[][];
  leave?: string[];
  idleMs?: number;
  /** Shell commands, run in order after `git` (as a Bash tool call would). */
  sh?: string[];
  /** Call each MCP server with the helper's headers, as a connection would (an initialize). */
  probeMcp?: boolean;
  /**
   * githost tools its first run calls as itself, with the helper's headers, in order. What each
   * answered is the transcript's (`githost_call`), and `.githost-calls.jsonl`'s in its folder.
   */
  calls?: { name: string; args: Record<string, unknown> }[];
  /** A long tool call before the turn ends: working and busy, the transcript quiet, this long. */
  busyMs?: number;
  /**
   * Lines the turn writes, one every `busyMs / (n + 1)`, while it's busy: a long turn whose
   * transcript keeps growing (a build's output, say). Needs `busyMs`.
   */
  busyLines?: number;
  /**
   * How the turn ends, in place of the plain answer: the record Claude Code writes, merged over
   * `{type: "assistant"}`. An API error (`isApiErrorMessage`, `apiErrorStatus`, its text in
   * `message.content[0].text`), or githost's plugin answering in the model's place at the budget.
   * Each later turn ends the same way until the script changes.
   */
  answer?: Record<string, unknown>;
  /**
   * After the turn, keep the process alive, `done` and idle, until stopped, as Claude Code's
   * supervisor does for about an hour with a finished, unattached background session.
   */
  stayAlive?: boolean;
  /** A command it starts when it's told to end, and leaves running. Needs `stayAlive`. */
  lastAct?: string[];
  /**
   * With `--plugin-dir`, take (and ack) a delivery through githost's MCP server at the turn's
   * start and end, as githost's plugin long-polls `take_delivery` while a session lives. githost
   * wakes only an agent whose deliveries have been taken from (notify's wake rule).
   */
  takesDeliveries?: boolean;
  /**
   * With `--plugin-dir`, what githost's plugin notes it hasn't reported, written where the settings'
   * `GITHOST_UNCOUNTED` says as the turn starts, as the plugin notes after each model request.
   */
  uncounted?: unknown;
};

// Never the person's real ~/.claude: the fake runs only with a config dir of the test's own.
const home = process.env.CLAUDE_CONFIG_DIR ?? "";
if (home === "") {
  process.stderr.write("fake claude: set CLAUDE_CONFIG_DIR\n");
  process.exit(2);
}
const dir = join(home, "fake");
mkdirSync(dir, { recursive: true });
const rosterPath = join(dir, "roster.json");
/** Every process group the fake started (sessions, what they left running), one per line. */
const groupsPath = join(dir, "groups");
function recordGroup(pid: number | undefined): void {
  if (pid !== undefined && pid > 0) appendFileSync(groupsPath, `${pid}\n`);
}

/**
 * `claude reap`, for tests' teardown: kill every process group the fake started, whatever state a
 * failed test left them in. Each leads its own group, so a pid reused since names no group, and
 * signalling it as one reaches nothing else.
 */
function reap(): number {
  let lines: string[] = [];
  try {
    lines = readFileSync(groupsPath, "utf8").split("\n");
  } catch {
    return 0;
  }
  let n = 0;
  for (const l of new Set(lines)) {
    const pid = Number(l);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(-pid, "SIGKILL");
      n++;
    } catch {
      // Gone already.
    }
  }
  process.stdout.write(`reaped ${n} process group(s)\n`);
  return 0;
}

function readJson<T>(path: string, fallback: T): T {
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as T)
    : fallback;
}

const knobs = readJson<Knobs>(join(dir, "knobs.json"), {});

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withRoster<T>(f: (rows: Row[]) => T): T {
  const lock = join(dir, "lock");
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (i > 400) throw new Error("roster lock");
      sleepMs(10);
    }
  }
  try {
    const rows = readJson<Row[]>(rosterPath, []);
    const r = f(rows);
    writeFileSync(rosterPath + ".tmp", JSON.stringify(rows, null, 2));
    renameSync(rosterPath + ".tmp", rosterPath);
    return r;
  } finally {
    rmdirSync(lock);
  }
}

/** A process that has exited isn't alive, even before its parent reaps it (a zombie): in a
 * container whose process 1 reaps nothing, the sessions' orphans stay zombies. */
function alive(pid: number | undefined): boolean {
  if (pid === undefined || pid === 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return !/^\s*Z/.test(stat.slice(stat.lastIndexOf(")") + 1));
  } catch {
    return true;
  }
}

function transcriptPath(row: Row): string {
  const p = join(home, "projects", row.cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(p, { recursive: true });
  return join(p, `${row.sessionId}.jsonl`);
}

/**
 * Claude Code's sandbox, as its docs describe it: with the sandbox on, a command's connection to a
 * host the settings don't allow fails at connect. A host on loopback also needs
 * `allowLocalBinding` on macOS. What a git command to githost sees, if it's refused.
 */
function sandboxRefuses(row: Row): string | undefined {
  if (row.flags.settings === undefined) return undefined;
  const st = readJson<{
    env?: Record<string, string>;
    sandbox?: {
      enabled?: boolean;
      network?: { allowedDomains?: string[]; allowLocalBinding?: boolean };
    };
  }>(row.flags.settings, {});
  if (st.sandbox?.enabled !== true) return undefined;
  const url = st.env?.GITHOST_URL;
  if (url === undefined) return undefined;
  const u = new URL(url);
  const port = u.port !== "" ? u.port : u.protocol === "https:" ? "443" : "80";
  const net = st.sandbox.network ?? {};
  const loopback = u.hostname === "localhost" || u.hostname.startsWith("127.");
  const ok =
    (net.allowedDomains ?? []).includes(`${u.hostname}:${port}`) &&
    (!loopback || net.allowLocalBinding === true);
  return ok
    ? undefined
    : `fatal: unable to access '${url}/': Failed to connect to ${u.hostname} port ${port} after 0 ms: Couldn't connect to server`;
}

/** Workspace trust, as `claude --bg` checks it: the folder or a parent trusted in .claude.json. */
function trusted(cwd: string): boolean {
  const j = readJson<{
    projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
  }>(join(home, ".claude.json"), {});
  const real = realpathSync(cwd);
  // A folder inside a git repository takes its trust from the repository, not from a folder above
  // it: as Claude Code did on run.githost.ai, refusing an agent's folder that had become a clone.
  let repo: string | undefined;
  for (let d = real; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      repo = d;
      break;
    }
    if (dirname(d) === d) break;
  }
  const within = (k: string, of: string): boolean =>
    of === k || of.startsWith(k.endsWith("/") ? k : `${k}/`);
  return Object.entries(j.projects ?? {}).some(
    ([k, v]) =>
      v.hasTrustDialogAccepted === true &&
      within(k, real) &&
      (repo === undefined || within(repo, k)),
  );
}

function launch(row: Row): number {
  // The session's environment: the dispatcher's, plus the settings' `env`, as Claude Code does.
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(knobs.daemonEnv ?? {}),
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: row.sessionId,
  };
  if (row.flags.settings !== undefined) {
    const settings = readJson<{ env?: Record<string, string> }>(
      row.flags.settings,
      {},
    );
    Object.assign(env, settings.env ?? {});
  }
  const child = spawn(
    process.execPath,
    [process.argv[1] ?? "", "__session", row.id],
    {
      cwd: row.cwd,
      env,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  recordGroup(child.pid);
  return child.pid ?? 0;
}

type Parsed = {
  prompt?: string;
  flags: Flags;
  sessionId?: string;
  name?: string;
  resume?: string;
  bg: boolean;
  print: boolean;
  configFlags: boolean;
};

function parse(argv: string[]): Parsed {
  const out: Parsed = {
    flags: {},
    bg: false,
    print: false,
    configFlags: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const v = (): string => argv[++i] ?? "";
    if (a === "--bg" || a === "--background") out.bg = true;
    else if (a === "-p" || a === "--print") out.print = true;
    else if (a === "--session-id") out.sessionId = v();
    else if (a === "--name" || a === "-n") out.name = v();
    else if (a === "--resume" || a === "-r") out.resume = v();
    else if (a === "--settings") {
      out.flags.settings = v();
      out.configFlags = true;
    } else if (a === "--mcp-config") {
      out.flags.mcpConfig = v();
      out.configFlags = true;
    } else if (a === "--plugin-dir") {
      out.flags.pluginDir = v();
      out.configFlags = true;
    } else if (a === "--model") {
      out.flags.model = v();
      out.configFlags = true;
    } else if (a === "--effort") {
      out.flags.effort = v();
      out.configFlags = true;
    } else if (a === "--permission-mode") {
      out.flags.permissionMode = v();
      out.configFlags = true;
    } else if (a === "--setting-sources") {
      out.flags.settingSources = v();
      out.configFlags = true;
    } else if (a === "--strict-mcp-config") {
      out.flags.strictMcp = true;
      out.configFlags = true;
    } else if (a === "--no-chrome") out.flags.noChrome = true;
    else if (a === "--remote-control") out.flags.remoteControl = v();
    else if (!a.startsWith("-") && out.prompt === undefined) out.prompt = a;
  }
  return out;
}

/** A `tools/call` with the helper's headers: the tool's structured result, or undefined. */
async function callTool(
  url: string,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
  refused?: (why: string) => void,
): Promise<Record<string, unknown> | undefined> {
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await r.text();
    // JSON, or one server-sent event carrying it.
    const body = text.trimStart().startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((l) => l.startsWith("data:"))
          ?.slice(5) ?? "");
    const msg = JSON.parse(body) as {
      result?: {
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      };
    };
    if (msg.result === undefined || msg.result.isError === true) {
      refused?.(`${String(r.status)} ${body.slice(0, 600)}`);
      return undefined;
    }
    return msg.result.structuredContent;
  } catch (e) {
    refused?.(String(e));
    return undefined;
  }
}

/** An MCP `initialize` with the helper's headers: the HTTP status the server answers. */
async function probe(
  url: string,
  headers: Record<string, string>,
): Promise<number> {
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fake-claude", version: "0" },
        },
      }),
    });
    await r.body?.cancel();
    return r.status;
  } catch {
    return 0;
  }
}

async function session(id: string): Promise<void> {
  const row = withRoster((rows) => rows.find((r) => r.id === id));
  if (row === undefined) return;
  const tp = transcriptPath(row);
  const line = (o: object): void => {
    if ((row.runs > 1 || row.copy === true) && knobs.resumeQuiet === true)
      return;
    appendFileSync(
      tp,
      JSON.stringify({
        ...o,
        timestamp: new Date().toISOString(),
        sessionId: row.sessionId,
      }) + "\n",
    );
  };
  line({
    type: "user",
    message: row.runs === 1 ? row.prompt : (row.next ?? "(resumed)"),
  });
  // Connecting to MCP servers runs each one's headersHelper.
  const connected: { url: string; headers: Record<string, string> }[] = [];
  if (row.flags.mcpConfig !== undefined && knobs.skipMcp !== true) {
    const mcp = readJson<{
      mcpServers?: Record<string, { headersHelper?: string; url?: string }>;
    }>(row.flags.mcpConfig, {});
    const probing =
      readJson<Script>(join(row.cwd, ".fake-claude.json"), {}).probeMcp ===
      true;
    for (const [name, s] of Object.entries(mcp.mcpServers ?? {})) {
      if (s.headersHelper === undefined) continue;
      const r = spawnSync("/bin/sh", ["-c", s.headersHelper], {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, CLAUDE_CODE_MCP_SERVER_NAME: name },
      });
      let headers: Record<string, string> = {};
      try {
        headers = JSON.parse(r.stdout) as Record<string, string>;
      } catch {
        headers = {};
      }
      const auth = typeof headers.Authorization === "string";
      line({ type: "mcp", server: name, ok: r.status === 0 && auth });
      if (auth && s.url !== undefined && name === "githost")
        connected.push({ url: s.url, headers });
      if (probing && auth && s.url !== undefined) {
        line({
          type: "mcp_probe",
          server: name,
          status: await probe(s.url, headers),
        });
      }
    }
  }
  const script = readJson<Script>(join(row.cwd, ".fake-claude.json"), {});
  for (const p of script.waitFor ?? []) {
    const until = Date.now() + 60_000;
    while (!existsSync(join(row.cwd, p)) && Date.now() < until)
      await new Promise((r) => setTimeout(r, 100));
  }
  // githost's plugin: one take (and its ack), as its long-poll loop does while the session lives.
  const plugin = async (): Promise<void> => {
    const g = connected.at(0);
    if (
      script.takesDeliveries !== true ||
      row.flags.pluginDir === undefined ||
      g === undefined
    )
      return;
    const took = await callTool(g.url, g.headers, "take_delivery", { wait: 0 });
    const d = took?.delivery as { id?: string } | null | undefined;
    if (typeof d?.id === "string")
      await callTool(g.url, g.headers, "ack_delivery", { id: d.id });
    line({
      type: "plugin_take",
      ok: took !== undefined,
      delivery: d?.id ?? null,
    });
  };
  await plugin();
  const uncounted = process.env.GITHOST_UNCOUNTED ?? "";
  if (
    script.uncounted !== undefined &&
    row.flags.pluginDir !== undefined &&
    uncounted !== ""
  ) {
    mkdirSync(dirname(uncounted), { recursive: true });
    writeFileSync(uncounted + ".part", JSON.stringify(script.uncounted));
    renameSync(uncounted + ".part", uncounted);
    line({ type: "plugin_uncounted", path: uncounted });
  }
  for (const [f, content] of Object.entries(script.write ?? {})) {
    writeFileSync(join(row.cwd, f), content);
  }
  const refused = sandboxRefuses(row);
  const network = /\bgit\b.*\b(clone|push|fetch|pull|ls-remote)\b/;
  for (const args of script.git ?? []) {
    if (refused !== undefined && network.test(["git", ...args].join(" "))) {
      line({
        type: "tool",
        tool: "Bash",
        command: ["git", ...args].join(" "),
        status: 128,
        stderr: refused,
      });
      continue;
    }
    const r = spawnSync("git", args, { cwd: row.cwd, encoding: "utf8" });
    line({
      type: "tool",
      tool: "Bash",
      command: ["git", ...args].join(" "),
      status: r.status,
      stderr: r.stderr.slice(-400),
    });
  }
  for (const command of script.sh ?? []) {
    if (refused !== undefined && network.test(command)) {
      line({
        type: "tool",
        tool: "Bash",
        command,
        status: 128,
        stderr: refused,
      });
      continue;
    }
    const r = spawnSync("/bin/sh", ["-c", command], {
      cwd: row.cwd,
      encoding: "utf8",
    });
    line({
      type: "tool",
      tool: "Bash",
      command,
      status: r.status,
      stderr: r.stderr.slice(-400),
    });
  }
  for (const c of row.runs === 1 ? (script.calls ?? []) : []) {
    const g = connected.at(0);
    let refused: string | null = g === undefined ? "not connected" : null;
    const answer =
      g === undefined
        ? undefined
        : await callTool(g.url, g.headers, c.name, c.args, (why) => {
            refused = why;
          });
    const said = { name: c.name, answer: answer ?? null, refused };
    line({ type: "githost_call", ...said });
    appendFileSync(
      join(row.cwd, ".githost-calls.jsonl"),
      JSON.stringify(said) + "\n",
    );
  }
  const leave = script.leave ?? [];
  const cmd = leave.at(0);
  const cmdArgs = leave.slice(1);
  if (cmd !== undefined) {
    // Something the session starts and never stops: a test server, say.
    const c = spawn(cmd, cmdArgs, {
      cwd: row.cwd,
      detached: true,
      stdio: "ignore",
    });
    c.unref();
    recordGroup(c.pid);
    line({ type: "tool", tool: "Bash", command: leave.join(" "), pid: c.pid });
  }
  if (script.busyMs !== undefined) {
    const n = script.busyLines ?? 0;
    const step = script.busyMs / (n + 1);
    for (let i = 0; i < n; i++) {
      sleepMs(step);
      line({
        type: "tool",
        tool: "Bash",
        command: "make",
        output: `step ${i + 1}`,
      });
    }
    sleepMs(step);
  }
  line(
    script.answer !== undefined
      ? { type: "assistant", ...script.answer }
      : answered(row.flags, line),
  );
  await plugin();
  if (script.stayAlive === true) {
    withRoster((rows) => {
      const r = rows.find((x) => x.id === id);
      if (r !== undefined && r.pid === process.pid) {
        r.state = "done";
        r.status = "idle";
      }
    });
    const [last = "", ...lastArgs] = script.lastAct ?? [""];
    if (last !== "")
      process.on("SIGTERM", () => {
        const c = spawn(last, lastArgs, {
          cwd: row.cwd,
          detached: true,
          stdio: "ignore",
        });
        c.unref();
        process.exit(0);
      });
    await new Promise<void>((r) => setTimeout(r, 3_600_000));
  }
  sleepMs(script.idleMs ?? 1500);
  withRoster((rows) => {
    const r = rows.find((x) => x.id === id);
    if (r !== undefined && r.pid === process.pid) {
      delete r.pid;
      delete r.status;
      r.state = "done";
    }
  });
}

/** Claude Code's effort levels: one it doesn't know runs at medium, and only its stderr says so. */
const LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/** The turn's plain answer, after the request it answers, which says what was asked of the API. */
function answered(flags: Flags, line: (o: object) => void): object {
  const id = randomUUID();
  const model = flags.model ?? "claude-opus-5-5";
  const effort = flags.effort ?? "medium";
  line({
    type: "api-request",
    id,
    querySource: "repl_main_thread",
    params: {
      model,
      output_config: { effort: LEVELS.includes(effort) ? effort : "medium" },
    },
  });
  return {
    type: "assistant",
    isSidechain: false,
    requestRef: id,
    requestedModel: model,
    message: { model, content: [{ type: "text", text: "done for now" }] },
  };
}

function agents(argv: string[]): number {
  const all = argv.includes("--all");
  const rows = withRoster((rows) => rows.map((r) => ({ ...r })));
  const out = rows
    .map((r) => {
      const live = alive(r.pid);
      const o: Record<string, unknown> = {
        id: r.id,
        sessionId: r.sessionId,
        cwd: r.cwd,
        kind: r.kind,
        state: r.state,
        startedAt: r.startedAt,
        name: r.name,
      };
      if (knobs.neverGone === true) o.pid = 1;
      else if (live) {
        o.pid = r.pid;
        o.status = r.status ?? "busy";
      }
      return { o, live, working: r.state === "working" };
    })
    .filter((x) => all || x.live || x.working)
    .map((x) => x.o);
  process.stdout.write(JSON.stringify(out) + "\n");
  return 0;
}

function stop(id: string): number {
  if (knobs.failStop === true) {
    process.stderr.write("the daemon didn't answer\n");
    return 1;
  }
  const pid = withRoster((rows) => {
    const r = rows.find((x) => x.id === id || x.sessionId === id);
    if (r === undefined) return -1;
    const p = r.pid ?? 0;
    delete r.pid;
    delete r.status;
    r.state = "stopped";
    return p;
  });
  if (pid < 0) {
    process.stderr.write(`No session ${id}\n`);
    return 1;
  }
  if (alive(pid)) process.kill(pid, "SIGTERM");
  process.stdout.write(`Stopped ${id}\n`);
  return 0;
}

/** What each launch ran on, in order, for a test to read. */
function ranOn(row: Row): void {
  appendFileSync(
    join(dir, "ran-on"),
    `${row.flags.model ?? "-"} ${row.flags.effort ?? "-"}\n`,
  );
}

function resume(a: Parsed, target: string): number {
  // What each resume was asked for, in order, for a test to read.
  appendFileSync(join(dir, "resumes"), `${target}\n`);
  const r0 = withRoster((rows) =>
    rows.find((x) => x.sessionId === target || x.id === target),
  );
  if (r0 === undefined) {
    process.stderr.write(`No conversation found with session ID: ${target}\n`);
    return 1;
  }
  if (!trusted(process.cwd())) {
    process.stderr.write(
      `Workspace not trusted. Run \`claude\` in ${process.cwd()} once and accept the trust prompt, then retry.\n`,
    );
    return 1;
  }
  if (alive(r0.pid)) {
    if (a.configFlags) {
      process.stderr.write(
        "This session is running in the background; configuration flags can't be applied to it. Nothing was sent.\n",
      );
      return 1;
    }
    process.stdout.write(
      `Sent your prompt to the background session (${r0.id}); opening it…\n`,
    );
    return 0;
  }
  const copy = knobs.resumeCopy === true;
  const row = withRoster((rows) => {
    let r: Row = rows.find((x) => x.id === r0.id) ?? r0;
    if (copy) {
      const sessionId = randomUUID();
      r = {
        ...r,
        id: sessionId.slice(0, 8),
        sessionId,
        runs: 0,
        copy: true,
      };
      rows.push(r);
    }
    // Launch flags carry over a resume by full id; flags given again replace them.
    r.flags = { ...r.flags, ...a.flags };
    // Remote Control lasts one run: a resume that doesn't ask for it again runs without it.
    if (a.flags.remoteControl === undefined) delete r.flags.remoteControl;
    // A resume is another Remote Control session, with a link of its own.
    if (r.flags.remoteControl === undefined) delete r.link;
    else r.link = `session_${randomUUID().slice(0, 12)}`;
    // What it's told on coming back, if anything (a resume after a stop says why).
    if (a.prompt === undefined) delete r.next;
    else r.next = a.prompt;
    r.runs += 1;
    r.state = "working";
    r.status = "busy";
    return { ...r };
  });
  ranOn(row);
  const pid = launch(row);
  withRoster((rows) => {
    const r = rows.find((x) => x.id === row.id);
    if (r !== undefined) r.pid = pid;
  });
  // Claude Code 2.1.348 says nothing of a copy it makes for flags given again.
  if (copy && knobs.copyQuietly !== true)
    process.stdout.write(
      `note: continuing as a copy, session ${row.sessionId}\n`,
    );
  process.stdout.write(`backgrounded · ${row.id} · ${row.name ?? ""}\n`);
  return 0;
}

function start(a: Parsed): number {
  if (knobs.failStart === true) {
    process.stderr.write("Not logged in. Run claude auth login.\n");
    return 1;
  }
  if (!trusted(process.cwd())) {
    process.stderr.write(
      `Workspace not trusted. Run claude in ${process.cwd()} once and accept the trust prompt\n`,
    );
    return 1;
  }
  const sessionId = a.sessionId ?? randomUUID();
  const row: Row = {
    id: sessionId.slice(0, 8),
    sessionId,
    cwd: process.cwd(),
    kind: "background",
    state: "working",
    status: "busy",
    startedAt: Date.now(),
    prompt: a.prompt ?? "",
    flags: a.flags,
    runs: 1,
  };
  if (a.name !== undefined) row.name = a.name;
  if (a.flags.remoteControl !== undefined)
    row.link = `session_${randomUUID().slice(0, 12)}`;
  withRoster((rows) => rows.push(row));
  ranOn(row);
  const pid = launch(row);
  withRoster((rows) => {
    const r = rows.find((x) => x.id === row.id);
    if (r !== undefined) r.pid = pid;
  });
  const named = row.name === undefined ? "" : ` · ${row.name}`;
  process.stdout.write(
    `backgrounded · ${row.id}${named}\n  claude agents\n  claude attach ${row.id}\n  claude logs ${row.id}\n  claude stop ${row.id}\n`,
  );
  return 0;
}

/** `claude respawn <id>`: the same session started again with what it was launched with, its
 * Remote Control link the same. Each is noted in `resumes` as `respawn <id>`. */
function respawn(id: string): number {
  appendFileSync(join(dir, "resumes"), `respawn ${id}\n`);
  if (knobs.failRespawn === true) {
    process.stderr.write(`No background session ${id}\n`);
    return 1;
  }
  const row = withRoster((rows) => {
    const r = rows.find((x) => x.id === id);
    if (r === undefined) return undefined;
    delete r.next;
    r.runs += 1;
    r.state = "working";
    r.status = "busy";
    return { ...r };
  });
  if (row === undefined) {
    process.stderr.write(`No background session ${id}\n`);
    return 1;
  }
  if (alive(row.pid)) process.kill(row.pid ?? 0, "SIGTERM");
  const pid = launch(row);
  withRoster((rows) => {
    const r = rows.find((x) => x.id === row.id);
    if (r !== undefined) r.pid = pid;
  });
  process.stdout.write(`Respawned ${id}\n`);
  return 0;
}

/** `claude logs <id>`: its terminal, which says its Remote Control link once it has one. */
function logs(id: string): number {
  const row = withRoster((rows) => rows.find((x) => x.id === id));
  if (row === undefined) {
    process.stderr.write(`No background session ${id}\n`);
    return 1;
  }
  if (row.link !== undefined)
    process.stdout.write(
      `/remote-control is active · open in the Claude app · https://claude.ai/code/${row.link}\n`,
    );
  process.stdout.write("> working\n");
  return 0;
}

function main(argv: string[]): number {
  const cmd = argv.at(0);
  const arg = argv.at(1);
  if (cmd === "__session") {
    void session(arg ?? "").then(
      () => process.exit(0),
      () => process.exit(1),
    );
    return 0;
  }
  if (cmd === "--version") {
    // Another version, when a test says which: githostd refuses to start an agent on one too old.
    const version = join(home, "fake", "version");
    const said = existsSync(version)
      ? readFileSync(version, "utf8").trim()
      : "2.1.348";
    process.stdout.write(`${said} (Claude Code)\n`);
    return 0;
  }
  if (cmd === "agents") return agents(argv);
  if (cmd === "reap") return reap();
  if (cmd === "stop" || cmd === "kill") return stop(arg ?? "");
  if (cmd === "respawn") return respawn(arg ?? "");
  if (cmd === "logs") return logs(arg ?? "");
  const a = parse(argv);
  if (a.bg && a.print) {
    process.stderr.write("--bg can't be combined with -p/--print\n");
    return 1;
  }
  if (a.resume !== undefined) return resume(a, a.resume);
  if (a.bg) return start(a);
  process.stderr.write(`fake claude: unsupported ${argv.join(" ")}\n`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
