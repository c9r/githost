// A walk, not a test: a person and a lead each start agents choosing the model and the effort, and what
// each got is read where it's shown (REST, MCP) and where it counts (what githostd launched the harness
// with). Every act is a surface a person or an agent uses; the lead's are made by its own session, with
// its session token. The harness is the fake (crates/githostd/tests/fake-claude.ts), which keeps each
// session's launch flags; tests/runner/container/run.ts has the real one.
//
//   cargo build -p githostd && node tests/system/walk-model.ts
//
// Starts its own counting serve, so it ends with the rows each use of this read and wrote.
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { readRows, summarize, table, traceNow } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const FAKE = join(ROOT, "crates/githostd/tests/fake-claude.ts");
const GITHOSTD = join(ROOT, "target/debug/githostd");
const PERSON = "rhea";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
mkdirSync("/tmp/claude", { recursive: true });
const home = mkdtempSync(join("/tmp/claude", "wm-"));
const logs = mkdtempSync(join(tmpdir(), "walk-model-"));

const field = (v: unknown, ...keys: readonly (string | number)[]): unknown => {
  let at: unknown = v;
  for (const k of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined;
  return at;
};

const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_COUNT_SUBREQUESTS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let tail = "";
createInterface({ input: serve.stderr }).on("line", (l) => {
  tail = (tail + l + "\n").slice(-6000);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready) throw new Error("serve exited before ready:\n" + tail);

async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

/** As rest, for what must work. */
async function must(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const r = await rest(method, path, token, body);
  if (r.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 400)}`,
    );
  return r.body;
}

async function tool(
  token: string,
  name: string,
  args: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer: unknown = await res.json();
  if (field(answer, "result", "isError") === true)
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 600)}`);
  return field(answer, "result", "structuredContent");
}

/** `f`'s answer once it has one: the event waited for, not a time. */
async function until<T>(
  what: string,
  f: () => Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const v = await f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("never: " + what);
}

let failed = false;
function expect(what: string, got: unknown, want: unknown): void {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (!same) failed = true;
  console.log(
    `${same ? "ok  " : "FAIL"} ${what}: ${JSON.stringify(got)}${same ? "" : `, not ${JSON.stringify(want)}`}`,
  );
}

const sessions = (agent: string): string => `/api/v3/users/${agent}/sessions`;

/** The agent's newest session once its runner has launched it, or it ended. */
async function settled(
  token: string,
  agent: string,
  not?: string,
): Promise<unknown> {
  return await until(`${agent}'s session launched`, async () => {
    const s = field(await must("GET", sessions(agent), token), "sessions", 0);
    const on = field(s, "id") !== not && field(s, "native_id") !== null;
    return on || field(s, "state") === "ended" ? s : undefined;
  });
}
const ranOn = (s: unknown): unknown[] =>
  ["model", "effort", "model_from", "effort_from"].map((k) => field(s, k));

/** What githostd launched the harness with for that conversation. */
function launched(s: unknown): unknown[] {
  const roster: unknown = JSON.parse(
    readFileSync(join(home, "claude/fake/roster.json"), "utf8"),
  );
  const row = (roster as unknown[]).find(
    (r) => field(r, "sessionId") === field(s, "native_id"),
  );
  return [field(row, "flags", "model"), field(row, "flags", "effort")];
}

let runner: ReturnType<typeof spawn> | undefined;
try {
  // Its browser session too: only the person, signed in, lets others start agents on their computer.
  const { token, session: signedIn } = await claimFirstAdminSession(
    BASE,
    code,
    PERSON,
  );
  await must("POST", "/api/v3/user/repos", token, {
    name: "program",
    auto_init: true,
  });
  const write = (path: string, text: string): Promise<unknown> =>
    must("PUT", `/api/v3/repos/${PERSON}/program/contents/${path}`, token, {
      message: path,
      content: Buffer.from(text).toString("base64"),
    });
  await write(
    "roles/scout.md",
    "---\nmodel: claude-haiku-5-5\neffort: low\n---\n# Scout\n\nLook ahead.\n",
  );
  await write("roles/broken.md", "---\neffort: very high\n---\n# Broken\n");

  // The person's computer, its harness's own setting one nothing below chooses.
  mkdirSync(join(home, "claude"), { recursive: true });
  writeFileSync(join(home, "claude/.claude.json"), '{"numStartups": 1}');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") };
  execFileSync(
    GITHOSTD,
    [
      "register",
      "--home",
      home,
      "--host",
      BASE,
      "--name",
      "walk",
      "--capacity",
      "8",
    ],
    { env: { ...env, GITHOST_TOKEN: token }, stdio: "inherit" },
  );
  const config = join(home, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...(JSON.parse(readFileSync(config, "utf8")) as object),
      claude: FAKE,
      helper: "tcp:127.0.0.1:0",
      tick_secs: 1,
      report_secs: 2,
      min_free_bytes: 0,
      model: "the-runners-own",
      effort: "the-runners-own",
      plugin_dir: join(ROOT, "plugins/githost"),
    }),
  );
  const script = (agent: string, what: object): void => {
    mkdirSync(join(home, "agents", agent), { recursive: true });
    writeFileSync(
      join(home, "agents", agent, ".fake-claude.json"),
      JSON.stringify({ idleMs: 1500, ...what }),
    );
  };
  const id = String(
    field(await must("GET", "/api/v3/user/runners", token), "runners", 0, "id"),
  );
  const log = join(logs, "githostd.log");
  runner = spawn(
    "/bin/sh",
    ["-c", `exec "$0" run --home "$1" > "$2" 2>&1`, GITHOSTD, home, log],
    {
      env,
      stdio: "ignore",
    },
  );

  const since = await traceNow(BASE);
  const repos = [`${PERSON}/program`];
  const grant = (more: object = {}): object => ({
    permissions: { contents: "write", issues: "write", ...more },
    repositories: repos,
  });

  console.log(
    "\n## A person starts an agent, choosing nothing (MCP start_agent)",
  );
  const plain = String(
    field(
      await tool(token, "start_agent", {
        agent: "plain",
        grant: grant(),
        message: "go",
        runner: id,
      }),
      "agent",
    ),
  );
  let s = await settled(token, plain);
  expect("REST says", ranOn(s), [
    "claude-opus-5-5",
    "medium",
    "default",
    "default",
  ]);
  expect("the harness was given", launched(s), ["claude-opus-5-5", "medium"]);

  console.log(
    "\n## A person starts a lead at high, and it starts three of its own (its session's start_agent)",
  );
  const lead = String(
    field(
      await must("POST", "/api/v3/user/agents", token, {
        name: "lead",
        display_name: "Lead",
        grant: grant({ agents: "write" }),
      }),
      "login",
    ),
  );
  await must("PUT", `/api/v3/user/runners/${id}/allowed/${lead}`, signedIn);
  // A grant only narrows: the lead reaches the program, and names it in its own grants, as a collaborator.
  await must(
    "PUT",
    `/api/v3/repos/${repos[0]}/collaborators/${encodeURIComponent(lead)}`,
    token,
    { permission: "push" },
  );
  const start = (agent: string, more: object): object => ({
    name: "start_agent",
    args: { agent, grant: grant(), message: "go", runner: id, ...more },
  });
  script(lead, {
    calls: [
      start("follows", {}),
      start("cheaper", { model: "claude-sonnet-5-5", effort: "medium" }),
      start("scout", { role: "scout", program: repos[0] }),
      { name: "agent", args: { agent: `${PERSON}/cheaper` } },
    ],
  });
  await tool(token, "start_agent", {
    agent: lead,
    message: "lead",
    runner: id,
    effort: "high",
  });
  s = await settled(token, lead);
  expect("the lead, by REST", ranOn(s), [
    "claude-opus-5-5",
    "high",
    "default",
    "chosen",
  ]);
  expect("the harness was given", launched(s), ["claude-opus-5-5", "high"]);
  const said = join(home, "agents", lead, ".githost-calls.jsonl");
  const calls = await until("the lead's calls", () => {
    const lines = existsSync(said)
      ? readFileSync(said, "utf8").trim().split("\n")
      : [];
    return Promise.resolve(lines.length < 4 ? undefined : lines);
  });
  console.log(calls.map((l) => l.slice(0, 900)).join("\n"));
  expect(
    "its calls refused",
    calls.filter((l) => field(JSON.parse(l), "refused") !== null).length,
    0,
  );
  for (const [name, want] of [
    ["follows", ["claude-opus-5-5", "high", "creator", "creator"]],
    ["cheaper", ["claude-sonnet-5-5", "medium", "chosen", "chosen"]],
    ["scout", ["claude-haiku-5-5", "low", "role", "role"]],
  ] as const) {
    s = await settled(token, `${PERSON}/${name}`);
    expect(`${name}, by REST`, ranOn(s), want);
    expect("the harness was given", launched(s), want.slice(0, 2));
  }
  const guide = JSON.stringify(field(s, "guide"));
  expect(
    "scout's guide has its front matter",
    guide.includes("claude-haiku"),
    false,
  );

  console.log(
    "\n## The person changes a choice, starting nothing, then renews (REST)",
  );
  const cheaper = `${PERSON}/cheaper`;
  const old = field(await settled(token, cheaper), "id");
  expect(
    "PUT model",
    await must("PUT", `/api/v3/users/${cheaper}/model`, token, {
      effort: "high",
    }),
    { model: "claude-sonnet-5-5", effort: "high" },
  );
  s = field(await must("GET", sessions(cheaper), token), "sessions", 0);
  expect(
    "its session goes on as it was",
    [field(s, "id"), field(s, "effort")],
    [old, "medium"],
  );
  await must("POST", `${sessions(cheaper)}/${String(old)}/renew`, token, {});
  s = await settled(token, cheaper, String(old));
  expect("renewed", ranOn(s), [
    "claude-sonnet-5-5",
    "high",
    "chosen",
    "chosen",
  ]);
  expect("the harness was given", launched(s), ["claude-sonnet-5-5", "high"]);

  console.log(
    "\n## Stopped, then started again on another: the same conversation",
  );
  const stopped = field(s, "id");
  await must("POST", `${sessions(cheaper)}/${String(stopped)}/cancel`, token);
  await until("stopped", async () =>
    field(await must("GET", sessions(cheaper), token), "state") === "none"
      ? true
      : undefined,
  );
  await must("POST", sessions(cheaper), token, { model: "claude-opus-5-5" });
  s = await settled(token, cheaper, String(stopped));
  expect(
    "resumed",
    [field(s, "resumed"), ...ranOn(s)],
    [true, "claude-opus-5-5", "high", "chosen", "chosen"],
  );
  expect("the harness was given", launched(s), ["claude-opus-5-5", "high"]);

  console.log(
    "\n## An effort its harness doesn't know: what was asked for, and what ran",
  );
  const before = field(await settled(token, plain), "id");
  await tool(token, "renew_agent", {
    agent: plain,
    message: "again",
    effort: "hihg",
  });
  await settled(token, plain, String(before));
  const ran = await until("what it ran on", async () => {
    const now = field(await must("GET", sessions(plain), token), "sessions", 0);
    return field(now, "ran") === null ? undefined : now;
  });
  expect(
    "asked for, and ran",
    [field(ran, "effort"), field(ran, "ran")],
    ["hihg", { model: "claude-opus-5-5", effort: "medium" }],
  );
  await tool(token, "renew_agent", { agent: plain, effort: null });
  s = await settled(token, plain, String(field(ran, "id")));
  expect("null chooses none again", ranOn(s), [
    "claude-opus-5-5",
    "medium",
    "default",
    "default",
  ]);

  console.log("\n## What can't be used");
  const bad = await rest("POST", sessions(plain), token, { model: "--print" });
  expect("a start with a flag for a model", bad.status, 422);
  console.log("    " + String(field(bad.body, "message")));
  await tool(token, "start_agent", {
    agent: "broken",
    grant: grant(),
    role: "broken",
    program: repos[0],
    runner: id,
  });
  s = await settled(token, `${PERSON}/broken`);
  expect("a role file's bad word ends the start", field(s, "state"), "ended");
  console.log("    " + String(field(s, "ended_why")));
  const heard = await until("its maker told", async () => {
    const list = await must("GET", "/api/v3/user/notices?all=true", token);
    return (list as unknown[])
      .map((n) => String(field(n, "subject", "title")))
      .find((t) => t.includes("broken"));
  });
  console.log("    its maker's notification: " + heard);

  console.log(
    "\n## A lead whose grant limits what it starts agents on (#236, REST, its session's start_agent)",
  );
  const caps = {
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
    max_effort: "high",
  };
  const capped = String(
    field(
      await must("POST", "/api/v3/user/agents", token, {
        name: "capped",
        grant: { ...grant({ agents: "write" }), ...caps },
      }),
      "login",
    ),
  );
  expect(
    "its grant, read back",
    field(await must("GET", `/api/v3/agents/${capped}/grant`, token), "grant"),
    {
      ...grant({ agents: "write" }),
      refs: null,
      paths: null,
      expires_at: null,
      make_repositories: false,
      ...caps,
    },
  );
  await must("PUT", `/api/v3/user/runners/${id}/allowed/${capped}`, signedIn);
  await must(
    "PUT",
    `/api/v3/repos/${repos[0]}/collaborators/${encodeURIComponent(capped)}`,
    token,
    { permission: "push" },
  );
  // What it gives is held to the choice its person made for it, the cap included.
  const within = (agent: string, more: object): object => ({
    name: "start_agent",
    args: {
      agent,
      grant: { ...grant(), ...caps },
      message: "go",
      runner: id,
      ...more,
    },
  });
  script(capped, {
    calls: [
      within("past", { model: "claude-opus-5-5" }),
      within("alias", { model: "sonnet" }),
      within("too-hard", { model: "claude-haiku-5-5", effort: "max" }),
      within("inside", { model: "claude-sonnet-5-5", effort: "high" }),
      within("filled", {}),
    ],
  });
  await tool(token, "start_agent", {
    agent: capped,
    message: "lead",
    runner: id,
  });
  const cappedSaid = join(home, "agents", capped, ".githost-calls.jsonl");
  const cappedCalls = await until("the capped lead's calls", () => {
    const lines = existsSync(cappedSaid)
      ? readFileSync(cappedSaid, "utf8").trim().split("\n")
      : [];
    return Promise.resolve(lines.length < 5 ? undefined : lines);
  });
  const refused = cappedCalls.map((l) => field(JSON.parse(l), "refused"));
  for (const r of refused) console.log("    " + String(r).slice(0, 300));
  expect(
    "refused: past, alias, too-hard; started: inside, filled",
    refused.map((r) => r !== null),
    [true, true, true, false, false],
  );
  expect(
    "the refusal names what's allowed",
    String(refused[0]).includes(
      "model: claude-opus-5-5 (yours: Sonnet 5.5 (claude-sonnet-5-5), Haiku 5.5 (claude-haiku-5-5))",
    ),
    true,
  );
  s = await settled(token, `${PERSON}/inside`);
  expect("inside, by REST", ranOn(s), [
    "claude-sonnet-5-5",
    "high",
    "chosen",
    "chosen",
  ]);
  expect("the harness was given", launched(s), ["claude-sonnet-5-5", "high"]);
  // Nothing chosen: it's filled in from its maker, which runs on Opus, past the cap.
  s = await until("filled ends", async () => {
    const now = field(
      await must("GET", sessions(`${PERSON}/filled`), token),
      "sessions",
      0,
    );
    return field(now, "state") === "ended" ? now : undefined;
  });
  console.log("    " + String(field(s, "ended_why")));
  expect(
    "filled in past the cap, it ends failed saying so",
    String(field(s, "ended_why")).includes("model: claude-opus-5-5"),
    true,
  );
  // A person isn't held to it: what they choose is theirs.
  expect(
    "a person chooses Opus at max for it",
    (
      await rest("PUT", `/api/v3/users/${PERSON}/inside/model`, token, {
        model: "claude-opus-5-5",
        effort: "max",
      })
    ).status,
    200,
  );

  console.log("\n## Rows, each use of these");
  const keep =
    /AccountDomain (POST \/session$|PUT \/session\/model|GET \/session\/runs-on|GET \/session\/list|POST \/session\/moved|message session\/prepare|GET \/grant|POST \/agents)/;
  console.log(
    table(
      summarize(await readRows(BASE, since)).filter((x) => keep.test(x.key)),
    ),
  );
} catch (e) {
  failed = true;
  console.error(e);
  console.error(tail.slice(-3000));
  const log = join(logs, "githostd.log");
  if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-3000));
} finally {
  runner?.kill("SIGTERM");
  spawnSync(process.execPath, [FAKE, "reap"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") },
    stdio: "ignore",
  });
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(home, { recursive: true, force: true });
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
