// The world the row measurements run in (tests/system/rows.test.ts, rows-actions.ts): a counting
// serve claimed by a person (the mock IdP, as tests/system/agents.test.ts claims it), and in it:
// - two acceptance agents writing to one repository, with a clone each, an issue to comment on, and
//   the repository's wiki: a page both save, and a clone of it;
// - a runner, and two agents the person made, each in a running session on it, so what only agents a
//   person made do (messages between agents, usage reports, the runner's polls, reports and
//   transcript appends) is in the round too;
// - a database Project of the person's (rows-projects.ts);
// - an agent in githost's own container and two held-back secrets it may use (rows-held.ts).
// `actions` lists what an agent and its runner do, by name, each one use. SYSTEM_LOG=1 shows the
// serve's log.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { RowCeiling } from "../../packages/lib/src/route-table.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { field } from "./rows.ts";
import { heldActions } from "./rows-held.ts";
import { projectActions } from "./rows-projects.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const run = promisify(execFile);

/** Whoever calls: a name (git's user) and a bearer token. */
export interface Agent {
  readonly name: string;
  readonly token: string;
}

/** An agent the person made, in a running session on the runner. */
interface Running extends Agent {
  readonly session: string;
}

/** One thing an agent or its runner does, once. */
export interface Action {
  readonly name: string;
  readonly act: () => Promise<unknown>;
  /**
   * What the action may cost whole, every object it reaches and the work it leaves queued
   * (rows.ts ActionCost; rows.test.ts holds it): the design's figure (projects/architecture
   * MECHANISMS.md) where the action meets it, or else what it costs today and a margin.
   */
  readonly rows?: RowCeiling;
  /** The design's figure, where the action costs more today: listed every run, not held. */
  readonly design?: RowCeiling;
}

export interface World {
  readonly base: string;
  /** The acceptance agents' repository (`owner/name`), its URL, and the issue the round comments on. */
  readonly repo: string;
  readonly issue: number;
  readonly writer: Agent;
  readonly reader: Agent;
  /** One push of one new file by the writer. */
  readonly push: () => Promise<void>;
  /** One save of the wiki's Home by the writer, so the wiki's history grows. */
  readonly saveWiki: () => Promise<void>;
  /** Add `items` drafts with values to the person's Project, so its open items grow. */
  readonly growProject: (items: number) => Promise<void>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
  /** A new acceptance agent, with nothing addressed to it. */
  readonly agent: (name: string) => Promise<Agent>;
  /** Each action, with the receiver's long-poll waiting `longPollS` seconds for nothing. */
  readonly actions: (longPollS: number) => readonly Action[];
  readonly stop: () => Promise<void>;
}

/** Start the serve and make the world in it; throws if the serve doesn't come up. */
export async function startWorld(): Promise<World> {
  const token = randomBytes(12).toString("hex");
  const base = `http://127.0.0.1:${String(await servePort(""))}`;
  const idp = await claimIdp(base, [PERSON]);
  const code = randomBytes(24).toString("base64url");
  const tmp = mkdtempSync(join(tmpdir(), "rows-world-"));
  /** The serve's state: its keys are there, so rows-held.ts can call as the engine does. */
  const state = join(tmp, "state");
  const serve: ChildProcess = spawn(
    process.execPath,
    ["scripts/serve-system.ts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ...idp.env,
        PORT: new URL(base).port,
        ACCEPTANCE_TOKEN: token,
        ADMIN_CLAIM: code,
        GITHOST_COUNT_SUBREQUESTS: "1",
        GITHOST_STATE_DIR: state,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise((r) => serve.on("exit", r));
  let tail = "";
  if (serve.stderr !== null)
    createInterface({ input: serve.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
      if (process.env.SYSTEM_LOG === "1") console.error(l);
    });
  const ready = await new Promise<boolean>((resolve) => {
    if (serve.stdout !== null)
      createInterface({ input: serve.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
    void exited.then(() => {
      resolve(false);
    });
  });
  if (!ready) {
    await idp.close();
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`serve exited before ready:\n${tail}`);
  }
  const stop = async (): Promise<void> => {
    if (serve.exitCode === null) {
      serve.kill("SIGTERM");
      await exited;
    }
    await idp.close();
    rmSync(tmp, { recursive: true, force: true });
  };

  async function admin(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(`${base}/acceptance/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status !== 201) throw new Error(`acceptance/${path}: ${text}`);
    return JSON.parse(text);
  }

  /** One REST call that must succeed: its JSON. `raw` sends bytes instead of JSON. */
  async function rest(
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
    raw?: string,
  ): Promise<unknown> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type":
          raw === undefined ? "application/json" : "application/octet-stream",
      },
      ...(raw !== undefined
        ? { body: raw }
        : body === undefined
          ? {}
          : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
      );
    return text === "" ? null : JSON.parse(text);
  }

  let rpc = 0;
  /** One MCP tool call; a refusal throws. */
  async function tool(
    who: Agent,
    name: string,
    args: unknown,
  ): Promise<unknown> {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + who.token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpc,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const answer: unknown = await res.json();
    if (
      field(answer, "result", "isError") === true ||
      field(answer, "error") !== undefined
    )
      throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 400)}`);
    return field(answer, "result", "structuredContent");
  }

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "rows",
        GIT_AUTHOR_EMAIL: "rows@example.invalid",
        GIT_COMMITTER_NAME: "rows",
        GIT_COMMITTER_EMAIL: "rows@example.invalid",
      },
    });
    return stdout;
  }

  try {
    // ---- two acceptance agents and their repository ----
    const as = (who: Agent, url: string): string =>
      url.replace("://", `://${who.name}:${who.token}@`);
    const agent = async (name: string): Promise<Agent> => ({
      name,
      token: String(field(await admin("agents", { name }), "token")),
    });
    const writer = await agent("rows-writer");
    const reader = await agent("rows-reader");
    const url = String(
      field(
        await admin("repos", {
          name: "rows",
          writers: [writer.name, reader.name],
        }),
        "url",
      ),
    );
    const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
    const work = join(tmp, "work");
    const copy = join(tmp, "copy");
    await git(tmp, "clone", "-q", as(writer, url), work);
    writeFileSync(join(work, "README.md"), "# rows\n");
    await git(work, "add", ".");
    await git(work, "commit", "-q", "-m", "first");
    await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    await git(tmp, "clone", "-q", as(reader, url), copy);
    const issue = Number(
      field(
        await tool(writer, "open_issue", {
          repo,
          title: "the round's",
          body: "x",
        }),
        "number",
      ),
    );
    let n = 0;
    const push = async (): Promise<void> => {
      n++;
      writeFileSync(join(work, `f${String(n)}.txt`), `change ${String(n)}\n`);
      await git(work, "add", ".");
      await git(work, "commit", "-q", "-m", `change ${String(n)}`);
      await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    };

    // ---- the repository's wiki: made by its first page, then cloned as git sees it ----
    const homeLines = Array.from({ length: 8 }, (_, i) => `line ${String(i)}`);
    /** Home saved by `who` as `lines`, against `base` (the blob it read; null makes the page). */
    const saveHome = async (
      who: Agent,
      lines: readonly string[],
      base: string | null,
    ): Promise<{ blob: string; merged: boolean }> => {
      const out = await tool(who, "save_wiki_page", {
        repo,
        page: "Home",
        content: lines.join("\n") + "\n",
        base,
      });
      const blob = field(out, "blob");
      if (typeof blob !== "string")
        throw new Error("save_wiki_page: " + JSON.stringify(out));
      return { blob, merged: field(out, "merged") === true };
    };
    let homeBlob = (await saveHome(writer, homeLines, null)).blob;
    let saves = 0;
    /** `homeLines` with line `at` changed, as one saver would send it. */
    const edited = (at: number): string[] => {
      saves++;
      return homeLines.with(at, `line ${String(at)}, edit ${String(saves)}`);
    };
    const saveWiki = async (): Promise<void> => {
      const lines = edited(1 + (saves % 6));
      homeBlob = (await saveHome(writer, lines, homeBlob)).blob;
      homeLines.splice(0, homeLines.length, ...lines);
    };
    const wikiCopy = join(tmp, "wiki");
    await git(
      tmp,
      "clone",
      "-q",
      as(reader, url.replace(/\.git$/, ".wiki.git")),
      wikiCopy,
    );

    // ---- a runner, and two agents the person made running on it (docs/api/runners.md) ----
    const person = (await claimFirstAdminSession(base, code, PERSON)).token;
    // The round writes as fast as the serve answers: the person's Projects actions and the writer's
    // and reader's history, past the secondary limit's 80 writes a minute (GitHub's). Their caps
    // are lifted the sanctioned way (tests/api/unthrottle.ts), so a 429 doesn't end the round.
    for (const login of [
      PERSON,
      `acceptance-agents/${writer.name}`,
      `acceptance-agents/${reader.name}`,
    ])
      await rest(
        "PATCH",
        `/api/v3/admin/users/${encodeURIComponent(login)}/rate_limit`,
        person,
        { rate_limit: UNTHROTTLED },
      );
    const box = await rest("POST", "/api/v3/user/runners", person, {
      name: "box",
      capacity: 4,
    });
    const runner = String(field(box, "token"));
    const shop = PERSON + "/shop";
    await rest("POST", "/api/v3/user/repos", person, {
      name: "shop",
      private: true,
    });
    /** Take the next start as the runner and say it's running: its session. */
    const takenUp = async (name: string): Promise<string> => {
      const taken = await rest("POST", "/api/runner/jobs/take", runner, {
        wait: 20,
      });
      const session = String(field(taken, "job", "session"));
      await rest(
        "POST",
        `/api/runner/jobs/${String(field(taken, "job", "id"))}/ack`,
        runner,
        {
          ok: true,
          native_id: "native-" + session,
          workdir: "/w/" + name,
        },
      );
      return session;
    };
    const started = async (name: string): Promise<Running> => {
      const login = String(
        field(
          await rest("POST", "/api/v3/user/agents", person, {
            name,
            grant: {
              permissions: { contents: "write", issues: "write" },
              repositories: [shop],
              budget_usd: 10,
            },
          }),
          "login",
        ),
      );
      await rest(
        "PUT",
        `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(login)}`,
        person,
        {
          permission: "push",
        },
      );
      await tool({ name: PERSON, token: person }, "start_agent", {
        agent: login,
        message: "work",
      });
      const session = await takenUp(name);
      const bearer = String(
        field(
          await rest("POST", `/api/runner/sessions/${session}/token`, runner),
          "token",
        ),
      );
      return { name: login, token: bearer, session };
    };
    const lead = await started("lead");
    const worker = await started("worker");
    let turn = 0;
    let filesBranch = false;
    let transcriptAt = 0;
    const line =
      JSON.stringify({ type: "assistant", message: "x".repeat(900) }) + "\n";

    const me: Agent = { name: PERSON, token: person };
    const projects = await projectActions({ me, repo: "shop", rest, tool });
    const held = await heldActions({
      base,
      keys: join(state, "keys.json"),
      me,
      repo: shop,
      runner: String(field(box, "id")),
      rest,
      tool,
      takenUp,
      log: () => tail,
    });

    const actions = (longPollS: number): readonly Action[] => [
      { name: "git push, one commit", act: push },
      {
        name: "git fetch, one new commit",
        act: () => git(copy, "fetch", "-q", "origin"),
      },
      { name: "git ls-remote", act: () => git(copy, "ls-remote", "origin") },
      { name: "whoami", act: () => tool(writer, "whoami", {}) },
      { name: "record", act: () => tool(writer, "record", { repo }) },
      {
        name: "read_file",
        act: () => tool(writer, "read_file", { repo, path: "README.md" }),
      },
      { name: "issues", act: () => tool(writer, "issues", { repo }) },
      {
        name: "issue",
        act: () => tool(writer, "issue", { repo, number: issue }),
      },
      {
        name: "open_issue",
        act: () =>
          tool(writer, "open_issue", {
            repo,
            title: "a round's issue",
            body: "x",
          }),
      },
      {
        name: "comment, by the other agent",
        act: () =>
          tool(reader, "comment", {
            repo,
            number: issue,
            markdown: "a round's comment",
          }),
      },
      {
        name: "commit_files",
        act: async () => {
          // On a branch of its own (made by its first commit), so the writer's pushes to main stay
          // fast-forwards.
          n++;
          await tool(writer, "commit_files", {
            repo,
            message: String(n),
            edits: [
              { path: `g${String(n)}.txt`, content: String(n), base: null },
            ],
            ...(filesBranch
              ? { branch: "files" }
              : { branch: "files", from: "main" }),
          });
          filesBranch = true;
        },
      },
      {
        name: "save_wiki_page twice from one base, the second merged",
        act: async () => {
          const last = homeLines.length - 1;
          const theirs = edited(0);
          const ours = edited(last);
          await saveHome(writer, theirs, homeBlob);
          const second = await saveHome(reader, ours, homeBlob);
          if (!second.merged)
            throw new Error(
              "the second save, from the same base, wasn't merged",
            );
          homeBlob = second.blob;
          homeLines[0] = theirs[0] ?? "";
          homeLines[last] = ours[last] ?? "";
        },
      },
      { name: "wiki_pages", act: () => tool(reader, "wiki_pages", { repo }) },
      {
        // The wiki's own index, read, and brought up to the saves above by the search itself.
        name: "search, with the wiki's pages",
        act: async () => {
          const found = await tool(reader, "search", { repo, query: "edit" });
          if (field(found, "wiki") === undefined)
            throw new Error(
              "search: no wiki: " + JSON.stringify(found).slice(0, 400),
            );
        },
      },
      {
        name: "git fetch of the wiki, two new saves",
        act: () => git(wikiCopy, "fetch", "-q", "origin"),
      },
      {
        name: "status, what it's on",
        act: () =>
          tool(writer, "status", {
            text: "Measuring rows for " + repo + "#" + String(issue),
          }),
      },
      {
        name: "the repository's Agents page, as the other agent reads it",
        act: async () => {
          const now = await rest(
            "GET",
            "/api/v3/repos/" + repo + "/agents/now",
            reader.token,
          );
          if (!JSON.stringify(now).includes(writer.name))
            throw new Error("agents/now: " + JSON.stringify(now).slice(0, 400));
        },
      },
      { name: "notifications", act: () => tool(writer, "notifications", {}) },
      {
        name: "take_delivery, nothing waiting",
        act: () => tool(writer, "take_delivery", { wait: 0 }),
      },
      {
        name: `take_delivery, a ${String(longPollS)} s long-poll, nothing arrives`,
        act: () => tool(writer, "take_delivery", { wait: longPollS }),
      },
      {
        name: "send, one agent to another",
        act: () => tool(lead, "send", { to: worker.name, text: "a message" }),
      },
      {
        name: "send, then the receiver takes and acks it",
        act: async () => {
          await tool(lead, "send", { to: worker.name, text: "a message" });
          const took = await tool(worker, "take_delivery", { wait: 5 });
          const id = field(took, "delivery", "id");
          if (id !== undefined && id !== null)
            await tool(worker, "ack_delivery", { id });
        },
      },
      {
        name: "report_usage, one turn",
        act: async () => {
          turn++;
          await tool(worker, "report_usage", {
            session: worker.session,
            turns: [
              {
                turn: `t-${String(turn)}`,
                state: "idle",
                at: new Date().toISOString(),
                usage: [
                  {
                    model: "claude-opus-5-5",
                    requests: 3,
                    input_tokens: 1000,
                    output_tokens: 200,
                    cache_creation_input_tokens: 300,
                    cache_read_input_tokens: 5000,
                  },
                ],
              },
            ],
          });
        },
      },
      {
        name: "runner report, two sessions unchanged",
        act: () =>
          rest("POST", "/api/runner/report", runner, {
            sessions: [lead, worker].map((r) => ({
              session: r.session,
              agent: r.name,
              state: "running",
              native_id: "native-" + r.session,
            })),
            folders: [],
            disk_free: 50_000_000_000,
            budgets: [],
          }),
      },
      {
        name: "transcript append, about 1 KB",
        act: async () => {
          await rest(
            "PUT",
            `/api/runner/sessions/${worker.session}/transcript?offset=${String(transcriptAt)}`,
            runner,
            undefined,
            line,
          );
          transcriptAt += Buffer.byteLength(line);
        },
      },
      {
        name: "runner jobs/take, nothing waiting",
        act: () => rest("POST", "/api/runner/jobs/take", runner, { wait: 0 }),
      },
      {
        name: "session asleep, then running",
        act: async () => {
          const path = `/api/runner/sessions/${worker.session}/state`;
          await rest("POST", path, runner, { state: "asleep" });
          await rest("POST", path, runner, { state: "running" });
        },
      },
      {
        name: "session token refresh",
        act: () =>
          rest("POST", `/api/runner/sessions/${worker.session}/token`, runner),
      },
      ...projects.actions,
      ...held,
    ];
    return {
      base,
      repo,
      issue,
      writer,
      reader,
      push,
      saveWiki,
      growProject: projects.grow,
      tool,
      agent,
      actions,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
