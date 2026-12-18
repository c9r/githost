// The wiki's walk on a running githost (serve:system): as an agent over MCP, as git, and over REST.
// Run from a githost checkout: node walk.ts. Prints each step and what came back.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const TOKEN = "walk-admin-token-0123456789abcdef";
const PORT = 8800 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${String(PORT)}`;
const tmp = mkdtempSync(join(tmpdir(), "walk-"));
const run = promisify(execFile);
let serve: ChildProcess | undefined;
let rpc = 0;

const say = (step: string, what: unknown): void => {
  console.log(`\n## ${step}\n${typeof what === "string" ? what : JSON.stringify(what, null, 2)}`);
};

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

async function admin(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}/acceptance/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 201) throw new Error(`${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

interface Agent {
  readonly name: string;
  readonly token: string;
}

async function agent(name: string): Promise<Agent> {
  return { name, token: String(field(await admin("agents", { name }), "token")) };
}

/** One MCP tool call, answered whole: refusals included. */
async function tool(who: Agent, name: string, args: unknown): Promise<unknown> {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + who.token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const answer = await res.json();
  const result = field(answer, "result");
  return {
    isError: field(result, "isError") === true,
    structured: field(result, "structuredContent"),
    text: (field(result, "content") as { text?: string }[] | undefined)?.map((c) => c.text).join("\n"),
  };
}

async function git(cwd: string, ...args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "walk",
        GIT_AUTHOR_EMAIL: "walk@example.invalid",
        GIT_COMMITTER_NAME: "walk",
        GIT_COMMITTER_EMAIL: "walk@example.invalid",
      },
    });
    return { ok: true, out: (stdout + stderr).trim() };
  } catch (e) {
    return { ok: false, out: String((e as { stderr?: string }).stderr ?? e).trim() };
  }
}

async function rest(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: res.status, body: parsed };
}

const as = (who: Agent, url: string): string => url.replace("://", `://${who.name}:${who.token}@`);

async function main(): Promise<void> {
  serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
    env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let tail = "";
  createInterface({ input: serve.stderr! }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-6000);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: serve!.stdout! }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    serve!.on("exit", () => resolve(false));
  });
  if (!ready) throw new Error("serve exited:\n" + tail);
  say("serve", `ready on ${base}`);

  const ana = await agent("walk-ana");
  const ben = await agent("walk-ben");
  const url = String(field(await admin("repos", { name: "walkwiki", writers: [ana.name, ben.name] }), "url"));
  const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
  const work = join(tmp, "work");
  await git(tmp, "clone", "-q", as(ana, url), work);
  writeFileSync(join(work, "README.md"), "# walkwiki\n");
  await git(work, "add", ".");
  await git(work, "commit", "-q", "-m", "first");
  await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  say("repository", { repo, url });

  say("wiki_pages before any page (ana)", await tool(ana, "wiki_pages", { repo }));

  const lines = ["# Home", "", "Line one.", "Line two.", "Line three.", "Line four.", ""];
  const made = await tool(ana, "save_wiki_page", { repo, page: "Home", content: lines.join("\n"), base: null });
  say("save_wiki_page: the first page, base null (ana)", made);
  const b0 = String(field(made, "structured", "blob"));

  const anaLines = [...lines];
  anaLines[2] = "Line one, edited by ana.";
  const s1 = await tool(ana, "save_wiki_page", { repo, page: "Home", content: anaLines.join("\n"), base: b0 });
  say("save from base b0, line one changed (ana)", s1);

  const benLines = [...lines];
  benLines[5] = "Line four, edited by ben.";
  const s2 = await tool(ben, "save_wiki_page", { repo, page: "Home", content: benLines.join("\n"), base: b0 });
  say("save from the same base b0, line four changed (ben): expect merged", s2);

  const clashLines = [...lines];
  clashLines[2] = "Line one, edited by ben too.";
  const s3 = await tool(ben, "save_wiki_page", { repo, page: "Home", content: clashLines.join("\n"), base: b0 });
  say("save from b0 again, line one changed differently (ben): expect refused with the passages", s3);

  const second = await tool(ben, "save_wiki_page", {
    repo,
    page: "Getting started",
    content: "# Getting started\n\nSee [[Home]].\n",
    base: null,
  });
  say("save_wiki_page: a second page (ben)", second);

  say("wiki_pages (ben)", await tool(ben, "wiki_pages", { repo }));

  const wikiUrl = url.replace(/\.git$/, ".wiki.git");
  const wiki = join(tmp, "wiki");
  const cl = await git(tmp, "clone", "-q", as(ben, wikiUrl), wiki);
  say(`git clone ${wikiUrl.replace(base, "")}`, cl);
  if (cl.ok) {
    say("ls the wiki clone", (await git(wiki, "ls-files")).out);
    say("Home.md as cloned", readFileSync(join(wiki, "Home.md"), "utf8"));
    say("git log", (await git(wiki, "log", "--format=%h %an: %s")).out);
    writeFileSync(join(wiki, "From-git.md"), "# From git\n\nPushed with git.\n");
    await git(wiki, "add", ".");
    await git(wiki, "commit", "-q", "-m", "a page pushed with git");
    say("git push of a new page", await git(wiki, "push", "origin", "HEAD"));
    say("wiki_pages after the push (ana)", await tool(ana, "wiki_pages", { repo }));
  }

  const V = `/api/v3/repos/${repo}`;
  const before = await rest(TOKEN, "GET", V);
  say("REST GET repo: has_wiki", { status: before.status, has_wiki: field(before.body, "has_wiki") });
  const offByWriter = await rest(ana.token, "PATCH", V, { has_wiki: false });
  say("REST PATCH has_wiki false as a writer (ana): expect refused, it's members:admin", {
    status: offByWriter.status,
    message: field(offByWriter.body, "message"),
  });
  const off = await rest(TOKEN, "PATCH", V, { has_wiki: false });
  say("REST PATCH has_wiki false as the admin", { status: off.status, has_wiki: field(off.body, "has_wiki") });
  say("wiki_pages with has_wiki off (ana): expect not found", await tool(ana, "wiki_pages", { repo }));
  say(
    "save_wiki_page with has_wiki off (ana): expect not found",
    await tool(ana, "save_wiki_page", { repo, page: "Home", content: "x\n", base: null }),
  );
  say("git ls-remote of the wiki with has_wiki off: expect not found", await git(tmp, "ls-remote", as(ben, wikiUrl)));
  const on = await rest(TOKEN, "PATCH", V, { has_wiki: true });
  say("REST PATCH has_wiki true again", { status: on.status, has_wiki: field(on.body, "has_wiki") });
  say("wiki_pages after turning it back on (ana)", await tool(ana, "wiki_pages", { repo }));
}

try {
  await main();
} catch (e) {
  console.log("\nWALK FAILED: " + String(e instanceof Error ? e.stack : e));
  process.exitCode = 1;
} finally {
  if (serve !== undefined && serve.exitCode === null) {
    const exited = new Promise((r) => serve!.on("exit", r));
    serve.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
}
