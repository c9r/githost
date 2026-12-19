// An agent's session transcript is read only by the agent itself, its person owner and its chain,
// on every surface, whatever the repository's visibility (requirements.md, "Every mechanism"): it
// holds everything the agent saw, ran and was told. On the whole system: a person's agent works on a public repository, its transcript
// carries a marker in each part a transcript has (what it was told, said, thought, ran and got
// back), and the agent acts in the repository so its public pages link to the session. Then every
// surface is tried by everyone outside the chain: signed out, a signed-in stranger, a site
// administrator, and the owner's own fine-grained token. An organization's owner who isn't in its
// agent's chain sees the agent's session, and is tried on what shows it. They get every GET in api's route table,
// every web page the app has (by its files) and every page those link to, every read-only MCP tool,
// GraphQL, and the repository's webhook deliveries. No answer may hold the marker, nor the
// transcript's R2 keys. An owner who adopts the agent reads it from then on, and its maker no more. A future surface that forgets the rule fails here, whether or not anyone
// thought of it. A refusal reads like a session that doesn't exist, so a stranger can't tell one
// from the other. The chain still reads it all.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { API_ROUTES } from "../../apps/api/src/routes.ts";
import { receiver } from "../api/hookserver.ts";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ada";
const OWNER = "sam";
const STRANGER = "rex";
const AGENT = `${OWNER}/scribe`;
const AGENT_PATH = encodeURIComponent(AGENT);
const REPO = `${OWNER}/open`;
/** Never sent in any request, so an answer holding it got it from the transcript. */
const MARK = "tgmark" + randomBytes(12).toString("hex");
const tmp = mkdtempSync(
  join(process.env.TMPDIR ?? tmpdir(), "system-transcript-"),
);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/** A transcript as Claude Code writes one, the marker in each part. */
function transcriptText(): string {
  const at = new Date().toISOString();
  return (
    [
      {
        type: "user",
        timestamp: at,
        message: { role: "user", content: `told ${MARK}-told` },
      },
      {
        type: "assistant",
        timestamp: at,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: `${MARK}-thought` },
            { type: "text", text: `${MARK}-said` },
            {
              type: "tool_use",
              id: "tu1",
              name: "Bash",
              input: { command: `echo ${MARK}-ran` },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: at,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: `${MARK}-result`,
            },
          ],
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n"
  );
}

/** Who asks: a bearer token, a signed-in session's cookie, both, or neither (signed out). */
interface Who {
  readonly name: string;
  readonly token: string | null;
  readonly cookie: string | null;
  /** The owner's own narrower credential: it may see the session itself, never its transcript. */
  readonly owner?: true;
}

void describe("an agent's transcript, read from outside its chain", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let hooks: Awaited<ReturnType<typeof receiver>> | undefined;
  let base = "";
  let sam = { token: "", session: "" };
  let agentToken = "";
  let agentId = 0;
  let session = "";
  let tip = "";
  const outsiders: Who[] = [];
  /** A visitor's address, a new one each request: strangers are limited by address. */
  let address = 0;

  async function ask(
    who: Who,
    path: string,
    init: {
      readonly method?: string;
      readonly body?: unknown;
      readonly headers?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<{ status: number; text: string; location: string | null }> {
    const headers: Record<string, string> = {
      ...(who.token === null ? {} : { Authorization: "Bearer " + who.token }),
      ...(who.cookie === null
        ? {}
        : { cookie: "githost_session=" + who.cookie }),
      ...(who.token === null && who.cookie === null
        ? {
            "CF-Connecting-IP": `10.9.${String((++address >> 8) & 255)}.${String(address & 255)}`,
          }
        : {}),
      ...(init.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
      ...init.headers,
    };
    let res: Response;
    // A person's own reads are limited by the minute: one limited waits as it's told, and asks again.
    for (let tries = 0; ; tries++) {
      res = await fetch(base + path, {
        method: init.method ?? "GET",
        redirect: "manual",
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (res.status !== 429 || tries >= 3) break;
      await res.text();
      const wait = Number(res.headers.get("retry-after") ?? "5");
      await new Promise((r) =>
        setTimeout(r, Math.min(Number.isFinite(wait) ? wait : 5, 65) * 1000),
      );
    }
    return {
      status: res.status,
      text: await res.text(),
      location: res.headers.get("location"),
    };
  }

  async function did(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await ask(who, path, { method, body });
    ok(
      r.status < 300,
      `${who.name} ${method} ${path}: ${String(r.status)} ${r.text.slice(0, 500)}`,
    );
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  }

  const asSam = (): Who => ({ name: OWNER, token: sam.token, cookie: null });
  const asAgent = (): Who => ({ name: AGENT, token: agentToken, cookie: null });

  async function mcp(
    who: Who,
    method: string,
    params: unknown,
  ): Promise<{ status: number; text: string }> {
    return await ask(who, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method, params },
      headers: {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
    });
  }

  /** What an answer gives away about the transcript: the marker, or where it's stored. */
  function leaks(text: string): string | null {
    const i = text.indexOf(MARK);
    if (i >= 0) return text.slice(Math.max(0, i - 200), i + 100);
    const key = `transcripts/${String(agentId)}/`;
    const k = text.indexOf(key);
    if (k >= 0) return text.slice(Math.max(0, k - 200), k + 100);
    return null;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [ADMIN, OWNER, STRANGER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        GITHOST_TEST_RECEIVERS: "1",
        ...provider.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
    });
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + tail);

    // The site administrator makes the two people; neither is a member of anything of the other's.
    const admin = await claimFirstAdminSession(base, CODE, ADMIN);
    const adminWho: Who = { name: ADMIN, token: admin.token, cookie: null };
    const person = async (
      login: string,
    ): Promise<{ token: string; session: string }> => {
      await did(adminWho, "POST", "/api/v3/admin/users", { login });
      const link = await did(
        { name: ADMIN, token: admin.session, cookie: null },
        "POST",
        "/api/admin/signin/links",
        { login },
      );
      return signInByLink(base, String(field(link, "url")), login, login);
    };
    sam = await person(OWNER);
    const rex = await person(STRANGER);

    // sam's public repository, with a config so it can be a session's goal, and a webhook for
    // everything that happens there.
    await did(asSam(), "POST", "/api/v3/user/repos", {
      name: "open",
      private: false,
    });
    const work = join(tmp, "open");
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: work,
        encoding: "utf8",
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
        timeout: 60_000,
      }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", work]);
    writeFileSync(join(work, "README.md"), "# open\n");
    execFileSync("mkdir", ["-p", join(work, ".githost")]);
    writeFileSync(join(work, ".githost/config"), "status: STATUS.md\n");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    git(
      "push",
      "-q",
      `${base.replace("://", `://x:${sam.token}@`)}/${REPO}.git`,
      "main",
    );
    tip = git("rev-parse", "HEAD");
    for (let i = 0; ; i++) {
      const record = await ask(asSam(), `/api/repos/${OWNER}/open/record`);
      if (record.text.includes("STATUS.md")) break;
      ok(
        i < 100,
        "the record's pass never read the config: " + record.text.slice(0, 300),
      );
      await new Promise((r) => setTimeout(r, 300));
    }
    hooks = await receiver("tg-secret");
    await did(asSam(), "POST", `/api/v3/repos/${REPO}/hooks`, {
      name: "web",
      events: ["*"],
      config: { url: hooks.url, content_type: "json", secret: "tg-secret" },
    });

    // Its agent's session on sam's runner, the transcript uploaded as the runner does.
    const runner = await did(asSam(), "POST", "/api/v3/user/runners", {
      name: "box",
      capacity: 4,
    });
    const runnerToken = String(field(runner, "token"));
    const made = await did(asSam(), "POST", "/api/v3/user/agents", {
      name: "scribe",
    });
    agentId = Number(field(made, "id"));
    const started = await ask(asSam(), `/api/v3/users/${AGENT_PATH}/sessions`, {
      method: "POST",
      body: {
        runner: String(field(runner, "id")),
        goal: { repo: REPO, path: "issues/a.md" },
        message: `told ${MARK}-first`,
      },
    });
    strictEqual(started.status, 202, started.text);
    session = String(field(JSON.parse(started.text), "id"));
    const asRunner: Who = { name: "runner", token: runnerToken, cookie: null };
    for (let i = 0; ; i++) {
      const taken = await did(asRunner, "POST", "/api/runner/jobs/take", {
        wait: 0,
      });
      const job = field(taken, "job");
      if (job !== undefined && job !== null) {
        strictEqual(field(job, "session"), session);
        break;
      }
      ok(i < 100, "no job queued for the session");
      await new Promise((r) => setTimeout(r, 200));
    }
    agentToken = String(
      field(
        await did(asRunner, "POST", `/api/runner/sessions/${session}/token`),
        "token",
      ),
    );
    const put = await fetch(
      `${base}/api/runner/sessions/${session}/transcript?offset=0`,
      {
        method: "PUT",
        headers: { Authorization: "Bearer " + runnerToken },
        body: transcriptText(),
      },
    );
    strictEqual(put.status, 200, await put.text());

    // The agent acts in the public repository, so its pages link to the session.
    const issue = await did(asAgent(), "POST", `/api/v3/repos/${REPO}/issues`, {
      title: "A finding",
      body: "Written by the scribe.",
    });
    await did(
      asAgent(),
      "POST",
      `/api/v3/repos/${REPO}/issues/${String(field(issue, "number"))}/comments`,
      { body: "And a comment." },
    );

    // Everyone outside the chain.
    const fine = await did(
      { name: OWNER, token: sam.session, cookie: null },
      "POST",
      "/api/v3/user/tokens",
      {
        name: "narrow",
        permissions: { contents: "read", issues: "read", metadata: "read" },
        repositories: [REPO],
      },
    );
    outsiders.push(
      { name: "signed out", token: null, cookie: null },
      { name: "a stranger's token", token: rex.token, cookie: null },
      { name: "a stranger signed in", token: null, cookie: rex.session },
      {
        name: "the site administrator's token",
        token: admin.token,
        cookie: null,
      },
      {
        name: "the site administrator signed in",
        token: null,
        cookie: admin.session,
      },
      {
        name: "the owner's fine-grained token",
        token: String(field(fine, "token")),
        cookie: null,
        owner: true,
      },
    );
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await hooks?.close();
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("is read by the chain: the owner and the agent, on REST, the page and the download", async () => {
    const page = `/api/v3/users/${AGENT_PATH}/sessions/${session}/transcript?offset=0`;
    for (const who of [asSam(), asAgent()]) {
      const r = await ask(who, page);
      strictEqual(r.status, 200, `${who.name}: ${r.text.slice(0, 300)}`);
      ok(r.text.includes(`${MARK}-result`), who.name);
    }
    const shown = await ask(
      { name: OWNER, token: null, cookie: sam.session },
      `/agents/${AGENT}/sessions/${session}`,
    );
    strictEqual(shown.status, 200, shown.location ?? shown.text.slice(0, 300));
    ok(
      shown.text.includes(`${MARK}-said`),
      "the session's page shows what it said",
    );
    for (let i = 0; ; i++) {
      const whole = await ask(
        asSam(),
        `/api/v3/users/${AGENT_PATH}/sessions/${session}/transcript.jsonl`,
      );
      if (whole.status === 200) {
        ok(whole.text.includes(`${MARK}-told`));
        break;
      }
      strictEqual(whole.status, 202, whole.text);
      ok(i < 60, "the whole transcript was never put together");
      await new Promise((r) => setTimeout(r, 500));
    }
    const tool = await mcp(asSam(), "tools/call", {
      name: "transcript",
      arguments: { agent: AGENT, session },
    });
    ok(tool.text.includes(`${MARK}-ran`), tool.text.slice(0, 500));
  });

  void it("is refused as a session that isn't there, on every surface that names one", async () => {
    const ghost = "0123456789abcdef0123";
    const same = (text: string, id: string): string =>
      text.split(id).join("<session>");
    for (const who of outsiders) {
      for (const shape of [
        (id: string) =>
          `/api/v3/users/${AGENT_PATH}/sessions/${id}/transcript?offset=0`,
        (id: string) =>
          `/api/v3/users/${AGENT_PATH}/sessions/${id}/transcript.jsonl`,
        (id: string) => `/-/read/transcript?agent=${AGENT_PATH}&session=${id}`,
        // The session itself (its state, goal and cause, none of the transcript) is its owner's to
        // see with any credential, and no one else's.
        ...(who.owner === true
          ? []
          : [
              (id: string) => `/api/v3/users/${AGENT_PATH}/sessions/${id}`,
              (id: string) =>
                `/-/read/session?agent=${AGENT_PATH}&session=${id}`,
            ]),
      ]) {
        const real = await ask(who, shape(session));
        const none = await ask(who, shape(ghost));
        ok(
          real.status >= 400,
          `${who.name} ${shape(session)}: ${String(real.status)}`,
        );
        deepStrictEqual(
          { status: real.status, text: same(real.text, session) },
          { status: none.status, text: same(none.text, ghost) },
          `${who.name} ${shape("<session>")}`,
        );
      }
      // The session's page: refused alike (to sign in, or not found), whatever it holds.
      const page = (id: string) => `/agents/${AGENT}/sessions/${id}`;
      const real = await ask(who, page(session));
      const none = await ask(who, page(ghost));
      ok(real.status !== 200, `${who.name}: the session's page answered 200`);
      deepStrictEqual(
        {
          status: real.status,
          location: real.location?.split(session).join("<session>") ?? null,
        },
        {
          status: none.status,
          location: none.location?.split(ghost).join("<session>") ?? null,
        },
        `${who.name} the session's page`,
      );
      if (who.token !== null) {
        const tool = async (id: string) =>
          await mcp(who, "tools/call", {
            name: "transcript",
            arguments: { agent: AGENT, session: id },
          });
        const t1 = await tool(session);
        const t2 = await tool(ghost);
        strictEqual(
          same(t1.text, session),
          same(t2.text, ghost),
          `${who.name} MCP transcript`,
        );
      }
    }
  });

  void it("is no more an organization's owner's, outside its agent's chain: they see the session, and none of its words", async () => {
    // Two owners: sam makes the agent and starts it, so the chain above it is sam alone.
    const org = "acme";
    const rex = outsiders.find((w) => w.name === "a stranger's token");
    const ada = outsiders.find(
      (w) => w.name === "the site administrator's token",
    );
    ok(rex !== undefined && ada !== undefined);
    await did(ada, "POST", "/api/v3/admin/organizations", { login: org });
    for (const [login, who] of [
      [OWNER, asSam()],
      [STRANGER, rex],
    ] as const) {
      await did(ada, "PUT", `/api/v3/orgs/${org}/memberships/${login}`, {
        role: "admin",
      });
      await did(who, "PATCH", `/api/v3/user/memberships/orgs/${org}`, {
        state: "active",
      });
    }
    const runner = await did(asSam(), "POST", `/api/v3/orgs/${org}/runners`, {
      name: "org box",
      capacity: 4,
    });
    const asRunner: Who = {
      name: "runner",
      token: String(field(runner, "token")),
      cookie: null,
    };
    await did(asSam(), "POST", `/api/v3/orgs/${org}/agents`, {
      name: "helper",
    });
    const helper = encodeURIComponent(`${org}/helper`);
    const started = await did(
      asSam(),
      "POST",
      `/api/v3/users/${helper}/sessions`,
      {
        runner: String(field(runner, "id")),
        message: `told ${MARK}-brief`,
      },
    );
    const id = String(field(started, "id"));
    /** The runner takes session `of`'s job and sends its transcript. */
    const runs = async (of: string): Promise<void> => {
      for (let i = 0; ; i++) {
        const taken = await did(asRunner, "POST", "/api/runner/jobs/take", {
          wait: 0,
        });
        const job = field(taken, "job");
        if (job !== undefined && job !== null) {
          await did(
            asRunner,
            "POST",
            `/api/runner/jobs/${String(field(job, "id"))}/ack`,
            { ok: true },
          );
          if (field(job, "session") === of) break;
          continue;
        }
        ok(i < 100, "no job queued for the session");
        await new Promise((r) => setTimeout(r, 200));
      }
      const put = await fetch(
        `${base}/api/runner/sessions/${of}/transcript?offset=0`,
        {
          method: "PUT",
          headers: { Authorization: "Bearer " + String(asRunner.token) },
          body: transcriptText(),
        },
      );
      strictEqual(put.status, 200, await put.text());
    };
    await runs(id);
    // A runner from before it kept a failed turn's text to itself says it: nobody is shown it.
    await did(asRunner, "POST", `/api/runner/sessions/${id}/state`, {
      state: "asleep",
      why: `its last turn failed: API Error: 400 ${MARK}-error`,
    });
    const one = `/api/v3/users/${helper}/sessions/${id}`;
    for (let i = 0; ; i++) {
      const r = await ask(asSam(), one);
      if (r.text.includes("Claude's API refused the turn (400)")) {
        ok(
          r.text.includes(`${MARK}-brief`),
          "its maker reads what it was told",
        );
        ok(!r.text.includes(`${MARK}-error`), r.text);
        break;
      }
      ok(i < 100, "the failed turn never reached the session: " + r.text);
      await new Promise((r) => setTimeout(r, 200));
    }
    // Its maker, signed in, opens its pages as they are: the agent, its sessions, and the one asleep
    // after its failed turn, with its conversation and never the error's own words.
    const samIn: Who = { name: OWNER, token: null, cookie: sam.session };
    for (const path of [
      `/agents/${org}/helper`,
      `/agents/${org}/helper?tab=sessions`,
      `/agents/${org}/helper/sessions/${id}`,
    ]) {
      const r = await ask(samIn, path);
      strictEqual(
        r.status,
        200,
        `${path}: ${r.location ?? r.text.slice(0, 300)}`,
      );
      ok(!r.text.includes(`${MARK}-error`), path);
      if (path.endsWith(id)) {
        ok(r.text.includes("Asleep"), "its page says how it stands");
        ok(r.text.includes(`${MARK}-said`), "its maker reads its conversation");
      }
    }

    const rexIn = outsiders.find((w) => w.name === "a stranger signed in");
    ok(rexIn !== undefined);
    const seen = await ask(rex, one);
    strictEqual(seen.status, 200, "an owner sees the session itself");
    /** Every surface that shows the agent or its first session, as rex reads it: none of its words. */
    const unread = async (when: string): Promise<void> => {
      const found: string[] = [];
      for (const [who, path] of [
        [rex, one],
        [rex, `/api/v3/users/${helper}/sessions`],
        [rex, `/api/v3/users/${helper}/goal`],
        [rex, `/api/v3/users/${helper}/goal/history`],
        [rex, `/api/v3/users/${helper}/timeline`],
        [rex, `/api/v3/users/${org}/timeline/agents`],
        [rex, `/api/v3/users/${helper}`],
        [rex, `/api/v3/orgs/${org}/agents`],
        [rex, `/api/v3/orgs/${org}/runners`],
        [rex, `/api/v3/orgs/${org}/runners/${String(field(runner, "id"))}`],
        [rex, `${one}/transcript?offset=0`],
        [rex, `${one}/transcript.jsonl`],
        [rexIn, `/agents/${org}/helper`],
        [rexIn, `/agents/${org}/helper/sessions`],
        [rexIn, `/agents/${org}/helper/sessions/${id}`],
        [rexIn, `/-/read/session?agent=${helper}&session=${id}`],
        [rexIn, `/-/read/transcript?agent=${helper}&session=${id}`],
        [rexIn, `/agents`],
        [rexIn, `/`],
      ] as const) {
        const r = await ask(who, path);
        const leaked = leaks(r.text);
        if (leaked !== null)
          found.push(`${who.name} ${path}:\n    …${leaked}…`);
        if (path.includes("/transcript")) ok(r.status >= 400, path);
      }
      for (const name of ["transcript", "sessions", "agent"]) {
        const r = await mcp(rex, "tools/call", {
          name,
          arguments: { agent: `${org}/helper`, session: id },
        });
        const leaked = leaks(r.text);
        if (leaked !== null) found.push(`MCP ${name}:\n    …${leaked}…`);
      }
      strictEqual(found.join("\n"), "", when);
    };
    await unread("as an owner outside its chain");

    // rex adopts it: they read it from then on, and nothing from before. sam, who made it, reads its
    // transcripts no more, and is told.
    await did(rex, "POST", `/api/v3/users/${helper}/adopt`);
    for (let i = 0; ; i++) {
      const r = await ask(asSam(), "/api/v3/user/notices?all=true");
      if (r.text.includes(`${STRANGER} adopted ${org}/helper`)) break;
      ok(i < 100, "its maker was never told: " + r.text.slice(0, 500));
      await new Promise((res) => setTimeout(res, 200));
    }
    await unread("once they adopted it");
    const page = await ask(rexIn, `/agents/${org}/helper/sessions/${id}`);
    strictEqual(page.status, 200, "they see the session itself");
    ok(
      page.text.includes("began before helper answered to you"),
      "its page says why its conversation isn't there",
    );
    const gone = await ask(asSam(), `${one}/transcript?offset=0`);
    strictEqual(gone.status, 404, "its maker, adopted away");
    // The computer sam registered starts agents for whoever is on its list: sam puts rex there.
    await did(
      asSam(),
      "PUT",
      `/api/v3/orgs/${org}/runners/${String(field(runner, "id"))}/allowed/${STRANGER}`,
    );
    const renewed = await did(rex, "POST", `${one}/renew`, {
      message: "told by its adopter",
    });
    const next = String(field(renewed, "id"));
    await runs(next);
    const read = await ask(
      rex,
      `/api/v3/users/${helper}/sessions/${next}/transcript?offset=0`,
    );
    strictEqual(read.status, 200, read.text);
    ok(read.text.includes(`${MARK}-said`), "its adopter reads what's said now");
    const still = await ask(rex, `${one}/transcript?offset=0`);
    strictEqual(still.status, 404, "and still nothing from before");
  });

  void it("is in no answer to anyone outside the chain, on any surface", async (t) => {
    const found: string[] = [];
    const look = (who: Who, where: string, text: string): void => {
      const leaked = leaks(text);
      if (leaked !== null) found.push(`${who.name} ${where}:\n    …${leaked}…`);
    };
    let asked = 0;

    // Every GET api has, its parameters filled with this agent, session and repository.
    const fill = (path: string): string =>
      path
        .replace(/:(agent|login|username|name)\b/g, AGENT_PATH)
        .replace(/:(owner|org)\b/g, OWNER)
        .replace(/^(\/api\/repos\/):repo\b/, "$1" + OWNER + "%2Fopen")
        .replace(/:repo\b/g, "open")
        .replace(/:(session_id|session)\b/g, session)
        .replace(/:(sha|commit_sha)\b(\([^)]*\))?/g, tip)
        .replace(/:(ref|branch)\b(\([^)]*\))?/g, "main")
        .replace(/\*(branch|ref)$/, "main")
        .replace(/\*basehead$/, "main...main")
        .replace(/\*\w+$/, "README.md")
        .replace(/:\w+(\([^)]*\))?/g, "1");
    const apiPaths = [
      ...new Set(
        API_ROUTES.filter((r) => r.method === "GET").map((r) => fill(r.path)),
      ),
      `/api/v3/search/issues?q=scribe`,
      `/api/v3/search/code?q=scribe`,
    ];
    ok(apiPaths.length > 200, String(apiPaths.length));

    // Every page the web app has, by its files, filled the same way.
    const pagesDir = join(ROOT, "apps/web/src/pages");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(relative(pagesDir, p));
      }
    };
    walk(pagesDir);
    const pagePaths = files.map(
      (f) =>
        "/" +
        f
          .replace(/\.(astro|ts)$/, "")
          .replace(/(^|\/)index$/, "")
          .replace(
            /^agents\/\[\.\.\.name\]\/sessions\/\[id\]/,
            `agents/${AGENT}/sessions/${session}`,
          )
          .replace(/\[\.\.\.name\]/g, AGENT)
          .replace(/\[(owner|org|user)\]/g, OWNER)
          .replace(/\[repo\]/g, "open")
          .replace(/\[oid\]/g, tip)
          .replace(/\[\.\.\.\w+\]/g, "main")
          .replace(/\[\w+\]/g, "1"),
    );
    const seeds = [
      ...pagePaths,
      `/agents/${AGENT}`,
      `/agents/${AGENT}/sessions/${session}`,
      `/${REPO}/commit/${tip}`,
      `/${REPO}/issues/1`,
      `/search?q=scribe`,
      `/-/read/transcript?agent=${AGENT_PATH}&session=${session}&from=0`,
      `/-/read/session?agent=${AGENT_PATH}&session=${session}`,
      `/-/read/activity/${AGENT}`,
      `/-/read/events`,
      `/-/front`,
    ];

    const tools = await mcp(asSam(), "tools/list", {});
    const listed = field(JSON.parse(sseJson(tools.text)), "result", "tools");
    ok(Array.isArray(listed) && listed.length > 20, tools.text.slice(0, 300));

    for (const who of outsiders) {
      // api with a credential or none; a cookie is the pages' (below), where it's how one signs in.
      for (const path of who.token === null && who.cookie !== null
        ? []
        : apiPaths) {
        const r = await ask(who, path);
        asked++;
        strictEqual(
          r.status === 429,
          false,
          `${who.name} was limited at ${path}`,
        );
        look(who, "GET " + path, r.text);
      }

      // The pages, and every page they link to on this site, as far as LIMIT pages.
      const LIMIT = 300;
      const seen = new Set<string>();
      const queue = [...seeds];
      while (queue.length > 0 && seen.size < LIMIT) {
        const path = queue.shift() ?? "";
        if (seen.has(path)) continue;
        seen.add(path);
        const r = await ask(who, path);
        asked++;
        look(who, "page " + path, r.text);
        for (const m of r.text.matchAll(/href="(\/[^"#]*)/g)) {
          const next = (m[1] ?? "").replace(/&amp;/g, "&");
          if (/sign(in|out)|logout|\/join|\/connect/.test(next)) continue;
          if (!seen.has(next)) queue.push(next);
        }
      }

      // Every read-only MCP tool, its arguments filled with this agent, session and repository.
      if (who.token !== null)
        for (const tool of listed as unknown[]) {
          if (field(tool, "annotations", "readOnlyHint") !== true) continue;
          const name = String(field(tool, "name"));
          const r = await mcp(who, "tools/call", {
            name,
            arguments: argumentsFor(tool),
          });
          asked++;
          look(who, "MCP " + name, r.text);
        }
      else {
        const r = await mcp(who, "tools/call", {
          name: "transcript",
          arguments: { agent: AGENT, session },
        });
        look(who, "MCP transcript", r.text);
      }

      const gql = await ask(who, "/api/graphql", {
        method: "POST",
        body: {
          query:
            'query($o: String!, $n: String!, $a: String!) { repository(owner: $o, name: $n) { issues(first: 20) { nodes { title body author { login } comments(first: 20) { nodes { body author { login } } } timelineItems(first: 50) { nodes { __typename } } } } } user(login: $a) { login } search(query: "scribe", type: ISSUE, first: 20) { nodes { __typename } } }',
          variables: { o: OWNER, n: "open", a: AGENT },
        },
      });
      asked++;
      look(who, "GraphQL", gql.text);
    }

    // What the repository's webhook was sent: something, and nothing of the transcript.
    ok((hooks?.got.length ?? 0) > 0, "the webhook was sent nothing");
    for (const d of hooks?.got ?? [])
      look(
        { name: "the repository's webhook", token: null, cookie: null },
        String(d.event),
        d.body,
      );

    t.diagnostic(
      `${String(asked)} answers to ${String(outsiders.length)} outsiders`,
    );
    strictEqual(found.join("\n"), "");
  });

  /** An MCP tool's arguments: each property it has, filled by its name and type. */
  function argumentsFor(tool: unknown): Record<string, unknown> {
    const props = field(tool, "inputSchema", "properties");
    const required = field(tool, "inputSchema", "required");
    const out: Record<string, unknown> = {};
    if (typeof props !== "object" || props === null) return out;
    const names = new Set<string>(
      Array.isArray(required) ? required.map(String) : [],
    );
    for (const k of ["agent", "session", "repo"]) if (k in props) names.add(k);
    for (const name of names) {
      const type = field(props, name, "type");
      out[name] =
        name === "agent" || name === "login" || name === "account"
          ? AGENT
          : name === "session"
            ? session
            : name === "repo" || name === "repository"
              ? REPO
              : name === "path"
                ? "README.md"
                : name === "ref" || name === "branch"
                  ? "main"
                  : type === "integer" || type === "number"
                    ? 1
                    : type === "boolean"
                      ? false
                      : type === "array"
                        ? []
                        : type === "object"
                          ? {}
                          : "scribe";
    }
    return out;
  }
});

/** An MCP answer's JSON, whether it came plain or as a server-sent event. */
function sseJson(text: string): string {
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim());
  return data.length > 0 ? (data.at(-1) ?? "{}") : text;
}
