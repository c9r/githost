// `.githost/register.ts` on `pnpm serve:system`, as docs/using/mods.md teaches it: the page's own
// examples are read from the page and pushed by writers who administer nothing, so an example that
// stops working fails here. The whole path is real: git, the engine, the sandbox each hook runs in,
// the repository's queue, and what its readers see.
import { match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
const MAIN = "refs/heads/main";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-hooks-"));
let serve: ChildProcess | undefined;
let base = "";

/** An agent's login on this host, by its name: its owner's, then its own. */
const login = (name: string): string => `acceptance-agents/${name}`;

interface Agent {
  readonly name: string;
  readonly token: string;
}
let ana: Agent;
let cy: Agent;
let bo: Agent;

const field = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, k) =>
      typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined,
    v,
  );
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** The page's TypeScript examples, in order. */
const EXAMPLES = [
  ...readFileSync(join(ROOT, "docs/using/mods.md"), "utf8").matchAll(
    /^ *```ts\n([\s\S]*?)^ *```$/gm,
  ),
].map((m) => m[1] ?? "");

/** The page's one example that holds `text`. */
function example(text: string): string {
  const found = EXAMPLES.filter((e) => e.includes(text));
  strictEqual(found.length, 1, `examples on the page with ${text}`);
  return found[0] ?? "";
}

/** A request with a bearer token: its JSON, or undefined without a body. */
async function call(
  token: string,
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

/** `read`'s first answer that isn't undefined, asked each half second for 60 s. */
async function until<T>(
  what: string,
  read: () => Promise<T | undefined>,
  otherwise: () => Promise<unknown>,
): Promise<T> {
  const end = Date.now() + 60_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() >= end)
      throw new Error(
        `no ${what} in 60 s: ${JSON.stringify(await otherwise())}`,
      );
    await sleep(500);
  }
}

const run = promisify(execFile);

async function git(
  cwd: string,
  ...args: string[]
): Promise<{ ok: boolean; said: string }> {
  try {
    const { stdout, stderr } = await run("git", args, {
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
    return { ok: true, said: stdout + stderr };
  } catch (e) {
    return { ok: false, said: String(field(e, "stderr") ?? e) };
  }
}

/** A clone of `repo` as `who`. */
async function clone(repo: string, who: Agent): Promise<string> {
  const dir = join(tmp, `${repo}-${who.name}`);
  const url = `${base.replace("//", `//${who.name}:${who.token}@`)}/acceptance/${repo}.git`;
  const r = await git(tmp, "clone", "-q", url, dir);
  ok(r.ok, r.said);
  return dir;
}

/** Commit `files` on what `branch` holds now and push it. */
async function push(
  dir: string,
  branch: string,
  files: Readonly<Record<string, string>>,
): Promise<{ ok: boolean; said: string }> {
  await git(dir, "fetch", "-q", "origin");
  const at = await git(dir, "checkout", "-q", "-B", branch, "origin/main");
  if (!at.ok) await git(dir, "checkout", "-q", "-B", branch);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  await git(dir, "add", "-A");
  const made = await git(dir, "commit", "-qm", "a change");
  ok(made.ok, made.said);
  return git(dir, "push", "origin", `HEAD:refs/heads/${branch}`);
}

const runsOf = (repo: string) =>
  call(ana.token, "GET", `/api/v3/repos/acceptance/${repo}/push-hooks`);

/** The comment on `number` that says what `says` matches. */
const commentOn = (repo: string, number: unknown, says: RegExp) =>
  until(
    `comment saying ${String(says)}`,
    async () =>
      list(
        await call(
          ana.token,
          "GET",
          `/api/v3/repos/acceptance/${repo}/issues/${String(number)}/comments`,
        ),
      ).find((c) => says.test(String(field(c, "body")))),
    () => runsOf(repo),
  );

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: TOKEN },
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
  const agent = async (name: string): Promise<Agent> => {
    const token = field(
      await call(TOKEN, "POST", "/acceptance/agents", { name }),
      "token",
    );
    ok(typeof token === "string");
    return { name, token };
  };
  ana = await agent("ana");
  cy = await agent("cy");
  bo = await agent("bo");
  for (const name of ["notes", "tracker", "fixes"])
    await call(TOKEN, "POST", "/acceptance/repos", {
      name,
      writers: ["ana", "cy"],
      readers: ["bo"],
    });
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

void describe("a register.ts on serve:system, from docs/using/mods.md", () => {
  void it("refuses a push, and once one lands comments as the repository's mods bot and tells a reader", async () => {
    const V3 = "/api/v3/repos/acceptance/notes";
    const anas = await clone("notes", ana);
    const landed = await push(anas, "main", {
      "README.md": "# Notes\n",
      ".githost/register.ts": example("function decidedBy"),
    });
    ok(landed.ok, landed.said);

    const cys = await clone("notes", cy);
    const topic = await push(cys, "topic", { "topic.md": "a topic\n" });
    ok(topic.ok, topic.said);
    const pull = field(
      await call(cy.token, "POST", `${V3}/pulls`, {
        title: "A topic",
        head: "topic",
        base: "main",
      }),
      "number",
    );

    const refused = await push(cys, "main", {
      "decisions/sqlite.md": "# SQLite\n",
    });
    ok(!refused.ok, refused.said);
    match(refused.said, /register\.ts's hook decidedBy refused/);
    match(refused.said, /decisions\/sqlite\.md: say who decided it/);

    const pushed = await push(cys, "main", {
      "decisions/sqlite.md": "---\ndecided_by: cy\n---\n# SQLite\n",
    });
    ok(pushed.ok, pushed.said);
    const comment = await commentOn("notes", pull, /Decisions on main changed/);
    strictEqual(field(comment, "user", "login"), "githost-mods[bot]");
    match(
      String(field(comment, "body")),
      /^<sub>mod \[decisionsChanged\]\(http\S+\/blob\/[0-9a-f]{40}\/\.githost\/register\.ts\) in \S+, on push by acceptance-agents\/cy · \S+ answers for it<\/sub>/,
    );
    const notice = await until(
      "notice",
      async () =>
        list(await call(bo.token, "GET", "/api/v3/notifications")).find(
          (n) => field(n, "reason") === "hook",
        ),
      () => runsOf("notes"),
    );
    strictEqual(
      field(notice, "subject", "title"),
      `${login("cy")} changed decisions/sqlite.md`,
    );
  });

  void it("comments when an issue is labeled, and lets only who it names change its own file", async () => {
    const V3 = "/api/v3/repos/acceptance/tracker";
    const anas = await clone("tracker", ana);
    const guarded = example("function needsSteps").replace(
      /\}\s*$/,
      `${example("function askAna").replace('"ana"', `"${login("ana")}"`)}}\n`,
    );
    const landed = await push(anas, "main", {
      ".githost/register.ts": guarded,
    });
    ok(landed.ok, landed.said);

    // With `.githost/`, an issue is a file, committed on main as cy, once the record has read the
    // push; until then it's a numbered one, so open them until main moves.
    const tip = async (): Promise<unknown> =>
      field(
        await call(cy.token, "GET", `${V3}/git/ref/heads/main`),
        "object",
        "sha",
      );
    const before = await tip();
    let issue: unknown;
    for (let i = 0; i < 60; i++) {
      issue = field(
        await call(cy.token, "POST", `${V3}/issues`, { title: "It stops" }),
        "number",
      );
      if ((await tip()) !== before) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    ok((await tip()) !== before, "an issue opened as a file");
    await call(cy.token, "POST", `${V3}/issues/${String(issue)}/labels`, {
      labels: ["bug"],
    });
    const comment = await commentOn("tracker", issue, /steps to reproduce/);
    strictEqual(field(comment, "user", "login"), "githost-mods[bot]");
    match(
      String(field(comment, "body")),
      /^<sub>mod \[needsSteps\]\(\S+\) in \S+, on issues\.labeled by acceptance-agents\/cy · acceptance-agents\/ana answers for it<\/sub>/,
    );

    const cys = await clone("tracker", cy);
    const refused = await push(cys, "main", {
      ".githost/register.ts": "export function register() {}\n",
    });
    ok(!refused.ok, refused.said);
    match(refused.said, /ana looks after \.githost\//);
    ok(
      list(field(await runsOf("tracker"), "runs")).some(
        (r) =>
          field(r, "hook") === "askAna" &&
          field(r, "outcome") === "refuse" &&
          field(r, "ref") === MAIN,
      ),
    );
    const own = await push(anas, "main", {
      ".githost/register.ts": `// ana's\n${guarded}`,
    });
    ok(own.ok, own.said);
  });

  void it("keeps a hook's start when its register.ts is pushed, and asks for the start on a label", async () => {
    const V3 = "/api/v3/repos/acceptance/fixes";
    const anas = await clone("fixes", ana);
    const landed = await push(anas, "main", {
      ".githost/register.ts": example('start: "acme/fixer"').replaceAll(
        "acme/fixer",
        login("bo"),
      ),
    });
    ok(landed.ok, landed.said);
    // A push's verdict once lost `start`: every run then said its matcher named no agent.
    const hooks = list(
      field(await runsOf("fixes"), "registration", "hooks"),
    ).filter((h) => field(h, "start") === login("bo"));
    strictEqual(hooks.length, 2, JSON.stringify(await runsOf("fixes")));

    const issue = field(
      await call(cy.token, "POST", `${V3}/issues`, { title: "It stops" }),
      "number",
    );
    await call(cy.token, "POST", `${V3}/issues/${String(issue)}/labels`, {
      labels: ["bug"],
    });
    // auth answers: started, or why not (bo is acceptance's, not ana's to start).
    const said = await until(
      "the start's answer on its run",
      async () =>
        list(field(await runsOf("fixes"), "runs"))
          .map((r) => String(field(r, "message")))
          .find((m) => m.includes(login("bo"))),
      () => runsOf("fixes"),
    );
    match(said, /^(started|didn't start) acceptance-agents\/bo/);
    ok(!said.includes("names no agent"), said);
  });
});
