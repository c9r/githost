// "Tell me when", whole (docs/api/overlaps.md, "Wait for one thing"), on `pnpm serve:system`: an
// agent pushes a workflow, asks to be told when its commit's builds finish, and sleeps. The real CI
// runner (crates/runner) runs the build; githost wakes the agent, and it hears the answer with its
// own reason, once. Then, awake, it hears an issue close the same way. The test is the agents'
// runner (docs/api/runners.md), so it sees the wake as a runner does: a job. About two minutes: an
// agent that took its deliveries within the last one isn't woken.
import { match, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "ines";
const AGENT = PERSON + "/scout";
const SHOP = PERSON + "/shop";
const BUILD_WHY = "If it's green, merge #3; if not, read the log first.";
const ISSUE_WHY = "Then the release can go out.";
/** Longer than it takes the agent to ask and go to sleep. */
const WORKFLOW =
  "name: Slow\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 15\n";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("an agent waits for one thing", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let closeIdp: (() => Promise<unknown>) | undefined;
  let base = "";
  let log = "";
  let person = "";
  let runner = "";

  /** A request that must succeed: its JSON, null when it has none. */
  async function rest(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    ok(
      res.ok,
      `${method} ${path} -> ${String(res.status)} ${text.slice(0, 600)}`,
    );
    return text === "" ? null : (JSON.parse(text) as unknown);
  }

  let id = 0;
  /** A tool's structured answer; a refusal fails the test with its text. */
  async function tool(
    token: string,
    name: string,
    args: unknown,
  ): Promise<unknown> {
    const answer = await rest("POST", "/mcp", token, {
      jsonrpc: "2.0",
      id: ++id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const result = field(answer, "result");
    ok(
      result !== undefined && field(result, "isError") !== true,
      name + ": " + JSON.stringify(answer),
    );
    return field(result, "structuredContent");
  }

  /** The runner's next job within `seconds`, answered as done; undefined when none comes. */
  async function nextJob(seconds: number): Promise<unknown> {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const job = field(
        await rest("POST", "/api/runner/jobs/take", runner, { wait: 20 }),
        "job",
      );
      if (job === null || job === undefined) continue;
      const session = String(field(job, "session"));
      await rest(
        "POST",
        `/api/runner/jobs/${String(field(job, "id"))}/ack`,
        runner,
        field(job, "kind") === "start"
          ? { ok: true, native_id: "native-" + session, workdir: "/w" }
          : { ok: true },
      );
      return job;
    }
    return undefined;
  }

  /** The token a runner hands a session, which the agent in it acts with. */
  const sessionToken = async (session: string): Promise<string> =>
    String(
      field(
        await rest("POST", `/api/runner/sessions/${session}/token`, runner),
        "token",
      ),
    );

  /** Take and acknowledge what comes within a minute, until a line has `reason`: that line. */
  async function hears(token: string, reason: string): Promise<unknown> {
    const heard: unknown[] = [];
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const taken = await tool(token, "take_delivery", { wait: 20 });
      const delivery = field(taken, "delivery");
      if (delivery === null || delivery === undefined) continue;
      await tool(token, "ack_delivery", { id: field(delivery, "id") });
      const lines = field(delivery, "lines");
      ok(Array.isArray(lines), JSON.stringify(taken));
      heard.push(...(lines as unknown[]));
      const line = heard.find((l) => field(l, "reason") === reason);
      if (line !== undefined) return line;
    }
    return ok(
      false,
      `no ${reason} line: ${JSON.stringify(heard)}\n${log.slice(-3000)}`,
    );
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const idp = await claimIdp(base, [PERSON]);
    closeIdp = idp.close;
    const code = randomBytes(24).toString("base64url");
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...idp.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: "t",
        ADMIN_CLAIM: code,
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (status) => {
        r(status);
      }),
    );
    const listening = await new Promise<boolean>((resolve) => {
      const seen = (l: string): void => {
        log += l + "\n";
        if (l.includes("runner listening on")) resolve(true);
      };
      createInterface({ input: child.stdout }).on("line", seen);
      createInterface({ input: child.stderr }).on("line", seen);
      void exited.then(() => {
        resolve(false);
      });
    });
    ok(
      listening,
      "serve exited before its runner listened:\n" + log.slice(-4000),
    );
    ({ token: person } = await claimFirstAdminSession(base, code, PERSON));
    await rest("POST", "/api/v3/user/repos", person, {
      name: "shop",
      private: true,
    });
    runner = String(
      field(
        await rest("POST", "/api/v3/user/runners", person, {
          name: "box",
          capacity: 2,
        }),
        "token",
      ),
    );
  });

  after(async () => {
    serve?.kill("SIGTERM");
    await exited;
    await closeIdp?.();
  });

  void it("sleeps through its build, is woken when it finishes, and hears it once with its reason; then an issue closing", async () => {
    await rest("POST", "/api/v3/user/agents", person, {
      name: "scout",
      grant: {
        permissions: {
          contents: "write",
          // It commits a workflow, which takes workflows: write as well.
          workflows: "write",
          actions: "read",
          checks: "read",
          issues: "write",
        },
        repositories: [SHOP],
        budget_usd: 5,
      },
    });
    await rest(
      "PUT",
      `/api/v3/repos/${SHOP}/collaborators/${encodeURIComponent(AGENT)}`,
      person,
      { permission: "push" },
    );
    await tool(person, "start_agent", { agent: AGENT, message: "Fix it" });
    const start = await nextJob(30);
    strictEqual(field(start, "kind"), "start", JSON.stringify(start));
    const session = String(field(start, "session"));
    const scout = await sessionToken(session);
    // Its plugin listens once, as it does when a session starts.
    await tool(scout, "take_delivery", { wait: 0 });

    const opened = await tool(scout, "open_issue", {
      repo: SHOP,
      title: "Checkout is slow",
    });
    const number = field(opened, "number");
    ok(typeof number === "number", JSON.stringify(opened));
    await tool(scout, "commit_files", {
      repo: SHOP,
      expect: null,
      message: "Build it",
      edits: [{ path: ".github/workflows/slow.yml", content: WORKFLOW }],
    });
    const sha = String(
      field(
        await rest("GET", `/api/v3/repos/${SHOP}/commits/main`, scout),
        "sha",
      ),
    );
    const asked = await tool(scout, "watch", {
      repo: SHOP,
      id: "my-build",
      commit: sha,
      why: BUILD_WHY,
    });
    match(String(field(asked, "waits_for")), /build/, JSON.stringify(asked));
    await rest("POST", `/api/runner/sessions/${session}/state`, runner, {
      state: "asleep",
    });

    const wake = await nextJob(180);
    strictEqual(
      field(wake, "kind"),
      "wake",
      `no wake: ${JSON.stringify(wake)}\n${log.slice(-3000)}`,
    );
    strictEqual(field(wake, "session"), session);
    const woken = await sessionToken(session);
    const line = await hears(woken, "watch_done");
    strictEqual(field(line, "subject", "type"), "build");
    const change = String(field(line, "change"));
    match(change, /^1 build finished: 1 success, started by ines\/scout\. /);
    ok(change.includes(BUILD_WHY), change);
    ok(
      String(field(line, "subject", "url")).endsWith(`/${SHOP}/commit/${sha}`),
      JSON.stringify(line),
    );

    // Told, so it's gone; and asking again about what's done answers now.
    const left = await tool(woken, "watches", {});
    strictEqual(JSON.stringify(field(left, "watches")), "[]");
    const again = await tool(woken, "watch", {
      repo: SHOP,
      id: "my-build",
      commit: sha,
      why: BUILD_WHY,
    });
    strictEqual(field(again, "done"), "1 build finished: 1 success");

    await tool(woken, "watch", {
      repo: SHOP,
      id: "slow",
      issue: number,
      why: ISSUE_WHY,
    });
    await rest(
      "PATCH",
      `/api/v3/repos/${SHOP}/issues/${String(number)}`,
      person,
      { state: "closed" },
    );
    const closed = await hears(woken, "watch_done");
    strictEqual(field(closed, "subject", "number"), number);
    const said = String(field(closed, "change"));
    match(said, /^closed as completed by ines\. /);
    ok(said.includes(ISSUE_WHY), said);
    ok(!/SQLITE_ERROR|delivery to inbox\S* failed/.test(log), log.slice(-4000));
  });
});
