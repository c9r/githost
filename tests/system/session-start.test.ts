// A session's start on serve:system: what its goal's repository says is what its runner is told, and
// what githost holds to. The setting is pushed with git, read by the record's pass, asked for by
// auth as it records the start, and carried on the job; the append is refused whatever the runner
// does. Reached as a person, their agent and their runner reach it.
import { ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import { claimFirstAdmin, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CLAIM = "0123456789abcdef0123456789abcdef";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("a session's start on serve:system", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let idp: Awaited<ReturnType<typeof claimIdp>> | undefined;
  let base = "";
  let person = "";
  let runner = { id: "", token: "" };
  const dir = mkdtempSync(join(tmpdir(), "session-start-"));

  async function call(
    method: string,
    path: string,
    body?: unknown,
    token = person,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? null : (JSON.parse(text) as unknown),
    };
  }

  async function made(path: string, body: unknown): Promise<unknown> {
    const answer = await call("POST", path, body);
    strictEqual(answer.status, 201, path + JSON.stringify(answer.body));
    return answer.body;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    idp = await claimIdp(base, ["ines"]);
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: "t",
        ADMIN_CLAIM: CLAIM,
        ...idp.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (code) => {
        r(code);
      }),
    );
    let log = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      log += l + "\n";
    });
    const ready = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      void exited.then(() => {
        resolve(false);
      });
    });
    ok(ready, "serve exited before ready:\n" + log.slice(-4000));
    person = await claimFirstAdmin(base, CLAIM, "ines");
    // Room for every test's session: none of them ends, and a full runner is given no job.
    const r = await made("/api/v3/user/runners", { name: "box", capacity: 20 });
    runner = { id: String(field(r, "id")), token: String(field(r, "token")) };
  });

  after(async () => {
    serve?.kill("SIGTERM");
    await exited;
    await idp?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A repository with `files` on main, pushed with git, once the record's pass has read them. */
  async function repository(
    name: string,
    files: Readonly<Record<string, string>>,
  ): Promise<void> {
    await made("/api/v3/user/repos", { name });
    const at = join(dir, name);
    mkdirSync(at);
    const git = (...args: string[]): void => {
      execFileSync(
        "git",
        ["-c", "user.name=ines", "-c", "user.email=ines@example.com", ...args],
        { cwd: at, stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 },
      );
    };
    git("init", "-q", "-b", "main");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(at, path, ".."), { recursive: true });
      writeFileSync(join(at, path), text);
    }
    git("add", ".");
    git("commit", "-q", "-m", "files");
    const url = base.replace("://", "://ines:" + person + "@");
    git("push", "-q", url + "/ines/" + name + ".git", "main");
    for (let i = 0; i < 100; i++) {
      const record = await call("GET", `/api/repos/ines/${name}/record`);
      if (JSON.stringify(field(record.body, "config")).includes("MARK.md"))
        return;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("the record's pass never read " + name);
  }

  /** A new agent's session, started with `body`, and the job its runner takes for it. */
  async function started(
    agent: string,
    body: unknown,
  ): Promise<{ id: string; job: unknown }> {
    await made("/api/v3/user/agents", { name: agent });
    const s = await made(`/api/v3/users/ines%2F${agent}/sessions`, {
      runner: runner.id,
      ...(body as object),
    });
    const id = String(field(s, "id"));
    const taken = await call(
      "POST",
      "/api/runner/jobs/take",
      { wait: 0 },
      runner.token,
    );
    strictEqual(field(taken.body, "job", "session"), id);
    return { id, job: field(taken.body, "job") };
  }

  /** The session's guide, as the plugin reads it with the agent's own token. */
  async function guideText(token: string): Promise<string> {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "session", arguments: {} },
      }),
    });
    const body: unknown = await res.json();
    const text = field(
      body,
      "result",
      "structuredContent",
      "session",
      "guide",
      "text",
    );
    ok(typeof text === "string", JSON.stringify(body));
    return text;
  }

  async function upload(
    id: string,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(
      `${base}/api/runner/sessions/${id}/transcript?offset=0`,
      {
        method: "PUT",
        headers: { Authorization: "Bearer " + runner.token },
        body: "{}\n",
      },
    );
    return { status: res.status, body: await res.json() };
  }

  void it("starts an agent in a role with its instructions, and refuses a role that isn't there", async () => {
    await repository("program", {
      ".githost/config": "status: MARK.md\nroles: team\n",
      "team/lead.md": "You lead the survey.\n",
      "CLAUDE.md": "# House rules\n\n@docs/style.md\n",
      "docs/style.md": "Write plainly.\n",
    });
    const { id } = await started("g1", {
      role: "lead",
      program: "ines/program",
    });
    // The text is the session's own to read, as the plugin does with the agent's token.
    const token = await call(
      "POST",
      `/api/runner/sessions/${id}/token`,
      undefined,
      runner.token,
    );
    strictEqual(token.status, 200, JSON.stringify(token.body));
    const agent = String(field(token.body, "token"));
    const guide = await guideText(agent);
    for (const part of [
      "You lead the survey.",
      "House rules",
      "Write plainly.",
    ])
      ok(guide.includes(part), part + " in: " + guide.slice(0, 2000));
    // The same role set anew is read again, as its program has it now.
    const tip = await call("GET", "/api/v3/repos/ines/program/commits/main");
    const edited = await call("POST", "/api/v3/repos/ines/program/files", {
      message: "lead: say more",
      branch: "main",
      expect: field(tip.body, "sha"),
      edits: [{ path: "team/lead.md", content: "You lead both surveys.\n" }],
    });
    ok(edited.status < 300, JSON.stringify(edited.body));
    const recast = await call(
      "PATCH",
      `/api/v3/users/ines%2Fg1/sessions/${id}`,
      {
        role: "lead",
      },
    );
    strictEqual(recast.status, 200, JSON.stringify(recast.body));
    ok((await guideText(agent)).includes("You lead both surveys."));
    await made("/api/v3/user/agents", { name: "g2" });
    for (const [role, program, says] of [
      ["ghost", "ines/program", "team/ghost.md"],
      ["lead", "ines/nowhere", "ines/nowhere"],
    ] as const) {
      const refused = await call("POST", "/api/v3/users/ines%2Fg2/sessions", {
        runner: runner.id,
        role,
        program,
      });
      strictEqual(refused.status, 422, JSON.stringify(refused.body));
      ok(JSON.stringify(refused.body).includes(says));
    }
  });

  void it("tells its runner to clone the repositories named, and refuses two of one folder", async () => {
    const { job } = await started("c1", {
      repos: ["ines/one", "ines/two"],
    });
    const repos = field(job, "repos");
    ok(Array.isArray(repos), JSON.stringify(job));
    strictEqual(
      repos.map((r) => String(field(r, "url"))).join(" "),
      `${base}/ines/one.git ${base}/ines/two.git`,
    );
    await made("/api/v3/user/agents", { name: "c2" });
    const refused = await call("POST", "/api/v3/users/ines%2Fc2/sessions", {
      runner: runner.id,
      repos: ["ines/one", "hubot/one"],
    });
    strictEqual(refused.status, 422, JSON.stringify(refused.body));
  });

  void it("keeps no transcript when the goal's repository says transcripts: off", async () => {
    await repository("quiet", {
      ".githost/config": "status: MARK.md\ntranscripts: off\n",
    });
    const { id, job } = await started("q1", {
      goal: { repo: "ines/quiet", path: "issues/a.md" },
    });
    strictEqual(field(job, "transcripts"), false);
    const refused = await upload(id);
    strictEqual(refused.status, 409);
    strictEqual(field(refused.body, "final"), true);
  });

  void it("refuses the start when the goal's repository has a config that doesn't parse", async () => {
    // A push that breaks the default branch's config is refused, so it arrives as another branch
    // that then becomes the default (an import or a restore can bring one too).
    await repository("broken", {
      ".githost/config": "status: MARK.md\ntranscripts: off\n",
    });
    const at = join(dir, "broken");
    writeFileSync(
      join(at, ".githost/config"),
      "status: MARK.md\ntranscripts: off\njust words\n",
    );
    const url = base.replace("://", "://ines:" + person + "@");
    for (const args of [
      ["commit", "-q", "-a", "-m", "a typo"],
      ["push", "-q", url + "/ines/broken.git", "main:next"],
    ])
      execFileSync(
        "git",
        ["-c", "user.name=ines", "-c", "user.email=ines@example.com", ...args],
        { cwd: at, stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 },
      );
    const moved = await call("PATCH", "/api/v3/repos/ines/broken", {
      default_branch: "next",
    });
    strictEqual(moved.status, 200);
    let error: unknown = null;
    for (let i = 0; i < 100 && typeof error !== "string"; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const record = await call("GET", "/api/repos/ines/broken/record");
      error = field(record.body, "config_error");
    }
    await made("/api/v3/user/agents", { name: "b1" });
    const refused = await call("POST", "/api/v3/users/ines%2Fb1/sessions", {
      runner: runner.id,
      goal: { repo: "ines/broken", path: "issues/a.md" },
    });
    strictEqual(refused.status, 422);
    ok(JSON.stringify(refused.body).includes("line 3"));
  });

  void it("keeps one for the days it says, as the config is really parsed", async () => {
    await repository("week", {
      ".githost/config": "status: MARK.md\ntranscripts_days: 7\n",
    });
    const record = await call("GET", "/api/repos/ines/week/record");
    strictEqual(
      JSON.stringify(field(record.body, "config_warnings")),
      "[]",
      "transcripts_days is a known key",
    );
    const { id } = await started("w1", {
      goal: { repo: "ines/week", path: "issues/a.md" },
    });
    strictEqual((await upload(id)).status, 200);
  });

  void it("keeps one when it says nothing", async () => {
    await repository("plain", { ".githost/config": "status: MARK.md\n" });
    const { id, job } = await started("p1", {
      goal: { repo: "ines/plain", path: "issues/a.md" },
    });
    strictEqual(field(job, "transcripts"), undefined);
    strictEqual((await upload(id)).status, 200);
  });
});
