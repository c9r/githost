// Agents that make agents, whole (docs/api/accounts.md, "Agents that make agents"; docs/api/mcp.md,
// "Supervising your reports"): serve:system driven as a lead agent drives it. A person makes a lead
// and starts it on a runner; from its own session, over /mcp alone, the lead makes a worker with a
// narrower grant and part of its budget, starts it, adds funds, stops and retires it. The test is
// the runner (docs/api/runners.md's protocol), so both agents act with the session tokens a runner
// hands them, and the worker is held to its grant by the same Workers that would hold it deployed.
import { match, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import {
  countSubrequests,
  describeCount,
  summarizeCount,
} from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "ines";
const LEAD = PERSON + "/lead";
const WORKER = PERSON + "/worker";
const ORG = "orbit";
const SHOP = PERSON + "/shop";
const NOTES = PERSON + "/notes";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/** A JSON value's list at `keys`; anything else is the test's failure. */
function list(v: unknown, ...keys: readonly string[]): readonly unknown[] {
  const at = field(v, ...keys);
  ok(Array.isArray(at), JSON.stringify(v));
  return at;
}

void describe("an agent makes, runs and retires another", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let closeIdp: (() => Promise<unknown>) | undefined;
  let base = "";
  let log = "";
  let person = "";
  /** The same person, signed in: only so may they make a token. */
  let signedIn = "";
  let runner = "";
  let lead = "";
  let worker = "";
  let workerSession = "";

  /** One request, its answer's status and JSON (null when it has none). */
  async function http(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown; text: string }> {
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
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // No JSON: the text is in the answer.
    }
    return { status: res.status, json, text };
  }

  /** A request that must succeed: its JSON. */
  async function rest(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await http(method, path, token, body);
    ok(
      r.status >= 200 && r.status < 300,
      `${method} ${path} -> ${String(r.status)} ${r.text.slice(0, 600)}`,
    );
    return r.json;
  }

  let id = 0;
  /** One tools/call on /mcp: the result, a tool's refusal included. */
  async function call(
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
    ok(field(answer, "error") === undefined, JSON.stringify(answer));
    return field(answer, "result");
  }

  /** A tool's structured answer; a refusal fails the test with its text. */
  async function tool(
    token: string,
    name: string,
    args: unknown,
  ): Promise<unknown> {
    const result = await call(token, name, args);
    ok(field(result, "isError") !== true, name + ": " + JSON.stringify(result));
    return field(result, "structuredContent");
  }

  /** A tool's refusal: its words. An answer fails the test. */
  async function refused(
    token: string,
    name: string,
    args: unknown,
  ): Promise<string> {
    const result = await call(token, name, args);
    ok(
      field(result, "isError") === true,
      name + " went through: " + JSON.stringify(result),
    );
    return String(field(list(result, "content")[0], "text"));
  }

  /** The runner's next job, which must be `kind` for `agent`: answered as done, and its session. */
  async function runs(kind: string, agent: string): Promise<string> {
    const taken = await rest("POST", "/api/runner/jobs/take", runner, {
      wait: 20,
    });
    strictEqual(field(taken, "job", "kind"), kind, JSON.stringify(taken));
    strictEqual(field(taken, "job", "agent", "login"), agent);
    const session = String(field(taken, "job", "session"));
    await rest(
      "POST",
      `/api/runner/jobs/${String(field(taken, "job", "id"))}/ack`,
      runner,
      kind === "start"
        ? { ok: true, native_id: "native-" + session, workdir: "/w/" + agent }
        : { ok: true },
    );
    return session;
  }

  /** The token a runner hands a session, which the agent in it acts with. */
  async function sessionToken(session: string): Promise<string> {
    const made = await rest(
      "POST",
      `/api/runner/sessions/${session}/token`,
      runner,
    );
    return String(field(made, "token"));
  }

  /**
   * A repository's administrator gives an agent a person made its role there: a grant is a ceiling,
   * not a role. An agent an agent made needs none: it acts with its maker's.
   */
  async function gives(repo: string, agent: string): Promise<void> {
    await rest(
      "PUT",
      `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(agent)}`,
      person,
      { permission: "push" },
    );
  }

  /** An agent's budget, as its supervisor reads it. */
  const budgetOf = (token: string, agent: string): Promise<unknown> =>
    tool(token, "budget", { agent });

  /**
   * An agent's budget once nothing is allotted, or as it stands after 20 s: a retired agent's
   * return runs on its own schedule, a moment after the answer.
   */
  async function settled(token: string, agent: string): Promise<unknown> {
    const deadline = Date.now() + 20_000;
    let left = await budgetOf(token, agent);
    while (field(left, "allotted_usd") !== 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      left = await budgetOf(token, agent);
    }
    return left;
  }

  /**
   * The agents `token` sees, once the first is running, or as they stand after 20 s: auth hears that a
   * session started from the runner's queue, so the list can be read before it does.
   */
  async function running(token: string): Promise<readonly unknown[]> {
    const until = Date.now() + 20_000;
    for (;;) {
      const now = list(await tool(token, "agents", {}), "agents");
      if (field(now[0], "state") === "running" || Date.now() > until)
        return now;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** A report once its session has ended, or as it stands after 20 s: the runner's answer reaches it. */
  async function ended(token: string, agent: string): Promise<unknown> {
    const deadline = Date.now() + 20_000;
    let report = await tool(token, "agent", { agent });
    while (field(report, "state") !== "none" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      report = await tool(token, "agent", { agent });
    }
    return report;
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
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (status) => {
        r(status);
      }),
    );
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
    ({ token: person, session: signedIn } = await claimFirstAdminSession(
      base,
      code,
      PERSON,
    ));
    for (const name of ["shop", "notes"])
      await rest("POST", "/api/v3/user/repos", person, { name, private: true });
    runner = String(
      field(
        await rest("POST", "/api/v3/user/runners", person, {
          name: "box",
          capacity: 4,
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

  void it("a person makes the lead, with a grant and a budget, and starts it", async () => {
    const made = await rest("POST", "/api/v3/user/agents", person, {
      name: "lead",
      grant: {
        permissions: { contents: "write", issues: "write", agents: "write" },
        repositories: [SHOP, NOTES],
        budget_usd: 10,
      },
    });
    strictEqual(field(made, "login"), LEAD);
    for (const repo of [SHOP, NOTES]) await gives(repo, LEAD);
    await tool(person, "start_agent", { agent: LEAD, message: "Run the shop" });
    lead = await sessionToken(await runs("start", LEAD));
    const me = await tool(lead, "whoami", {});
    strictEqual(field(me, "login"), LEAD);
    strictEqual(field(me, "session", "brief"), "Run the shop");
    strictEqual(field(me, "budget", "headroom_usd"), 10);
    // The lead's own grant is enough for its own work: a file on main, for the worker to read.
    await tool(lead, "commit_files", {
      repo: SHOP,
      expect: null,
      message: "Start",
      edits: [{ path: "README.md", content: "# Shop\n" }],
    });
  });

  const NARROW = {
    permissions: { contents: "read", issues: "write" },
    repositories: [SHOP],
  } as const;

  void it("the lead can't give more than it has", async () => {
    const wider = await refused(lead, "start_agent", {
      agent: "worker",
      grant: {
        ...NARROW,
        permissions: { ...NARROW.permissions, administration: "write" },
        budget_usd: 4,
      },
    });
    match(wider, /administration/);
    const everywhere = await refused(lead, "start_agent", {
      agent: "worker",
      grant: { ...NARROW, repositories: "all", budget_usd: 4 },
    });
    // A person chose the lead's grant, so widening past it is refused as that choice (#105).
    match(everywhere, /A person chose this grant/);
    match(everywhere, /repos: all/);
    // What it can give is named, so the lead can ask again.
    match(
      await refused(lead, "start_agent", {
        agent: "worker",
        grant: { ...NARROW, budget_usd: 11 },
      }),
      /at most \$10\.00/,
    );
    // Nothing was made or put aside by any of them.
    strictEqual(list(await tool(lead, "agents", {}), "agents").length, 0);
    strictEqual(field(await budgetOf(lead, LEAD), "allotted_usd"), 0);
  });

  void it("the lead makes the worker and starts it, in one act", async () => {
    const started = await tool(lead, "start_agent", {
      agent: "worker",
      name: "The worker",
      grant: { ...NARROW, budget_usd: 4 },
      message: "Open an issue for the empty shelves",
    });
    strictEqual(field(started, "agent"), WORKER);
    strictEqual(field(started, "made"), true, JSON.stringify(started));
    strictEqual(field(started, "state"), "starting");
    workerSession = await runs("start", WORKER);
    strictEqual(workerSession, field(started, "session"));
    worker = await sessionToken(workerSession);

    const mine = await running(lead);
    strictEqual(mine.length, 1);
    strictEqual(field(mine[0], "login"), WORKER);
    strictEqual(field(mine[0], "creator"), LEAD);
    strictEqual(field(mine[0], "state"), "running");
    strictEqual(field(mine[0], "budget", "budget_usd"), 4);
    const left = await budgetOf(lead, LEAD);
    strictEqual(field(left, "allotted_usd"), 4);
    strictEqual(field(left, "headroom_usd"), 6);
  });

  void it("making it again is refused, and allots nothing more", async () => {
    const again = await refused(lead, "start_agent", {
      agent: "worker",
      grant: { ...NARROW, budget_usd: 4 },
    });
    match(again, /already exists/);
    match(again, /leave out `grant`/);
    strictEqual(field(await budgetOf(lead, LEAD), "allotted_usd"), 4);
  });

  void it("the worker knows who made it, works within its grant, and is refused outside", async () => {
    const me = await tool(worker, "whoami", {});
    strictEqual(field(me, "login"), WORKER);
    strictEqual(field(me, "owner"), PERSON);
    strictEqual(list(me, "chain").join(), [LEAD, PERSON].join());
    strictEqual(field(me, "session", "started_by"), LEAD);
    strictEqual(field(me, "budget", "budget_usd"), 4);

    const opened = await tool(worker, "open_issue", {
      repo: SHOP,
      title: "The shelves are empty",
      body: "All of them.",
    });
    strictEqual(field(opened, "number"), 1);
    const read = await tool(worker, "read_file", {
      repo: SHOP,
      path: "README.md",
    });
    match(JSON.stringify(read), /# Shop/);
    // Each sees what the other said it's on, but not where it speaks of a repository it can't see.
    await tool(worker, "status", {
      text: `Counting the shelves for ${SHOP}#1. I'm taking it that all of them are empty.`,
    });
    const above = async (): Promise<unknown> =>
      field(await tool(worker, "whoami", {}), "answers_to");
    await tool(lead, "status", { text: `Ordering stock for ${SHOP}#1` });
    strictEqual(field(await above(), "text"), `Ordering stock for ${SHOP}#1`);
    await tool(lead, "status", { text: `Closing early on ${NOTES}#1` });
    const hidden = await above();
    strictEqual(field(hidden, "login"), LEAD);
    strictEqual(field(hidden, "text"), null);
    ok(field(hidden, "hidden") !== undefined, JSON.stringify(hidden));
    const below = list(await tool(lead, "whoami", {}), "made", "agents")[0];
    strictEqual(field(below, "login"), WORKER);
    strictEqual(
      field(below, "text"),
      `Counting the shelves for ${SHOP}#1. I'm taking it that all of them are empty.`,
    );
    // Its contents are only to read.
    const tip = list(await tool(worker, "log", { repo: SHOP }), "commits")[0];
    const commit = await refused(worker, "commit_files", {
      repo: SHOP,
      expect: field(tip, "oid"),
      message: "Mine",
      edits: [{ path: "mine.md", content: "mine\n" }],
    });
    match(commit, /contents/);
    // A repository outside its grant isn't there, though its maker and its person both write to it.
    const away = { repo: NOTES, title: "Hello", body: "" };
    match(await refused(worker, "open_issue", away), /NOTES|notes|not found/i);
    strictEqual(
      field(await tool(lead, "open_issue", away), "number"),
      1,
      "the worker's issue landed in " + NOTES,
    );
    // Its grant leaves out making agents, and says so.
    match(
      await refused(worker, "start_agent", {
        agent: "helper",
        grant: { ...NARROW, budget_usd: 1 },
      }),
      /agents: write/,
    );
    // It isn't its own supervisor, nor its maker's.
    await refused(worker, "fund", { agent: WORKER, amount_usd: 1 });
    await refused(worker, "cancel_session", { agent: LEAD });
  });

  void it("a repository's administrator sees it there, shuts it out, and lets it back in", async () => {
    const path = `/api/v3/repos/${SHOP}/collaborators`;
    const row = async (): Promise<unknown> => {
      const all = await rest("GET", path, person);
      ok(Array.isArray(all));
      return all.find((c: unknown) => field(c, "login") === WORKER);
    };
    const seen = await row();
    strictEqual(field(seen, "role_name"), "write", JSON.stringify(seen));
    strictEqual(field(list(seen, "sources")[0], "kind"), "maker");
    strictEqual(field(list(seen, "sources")[0], "maker"), LEAD);
    const its = `${path}/${encodeURIComponent(WORKER)}`;
    await rest("DELETE", its, person);
    strictEqual(await row(), undefined);
    await refused(worker, "open_issue", { repo: SHOP, title: "Shut out" });
    // Its maker keeps its own.
    await tool(lead, "read_file", { repo: SHOP, path: "README.md" });
    await rest("PUT", its, person, { permission: "push" });
    await tool(worker, "read_file", { repo: SHOP, path: "README.md" });
  });

  void it("the lead funds it from its own headroom, and no further", async () => {
    const funded = await tool(lead, "fund", { agent: "worker", amount_usd: 2 });
    strictEqual(field(funded, "budget_usd"), 6);
    strictEqual(field(await budgetOf(lead, LEAD), "headroom_usd"), 4);
    await refused(lead, "fund", { agent: "worker", amount_usd: 5 });
    strictEqual(field(await budgetOf(lead, LEAD), "headroom_usd"), 4);
  });

  void it("the lead stops it: its session ends, and its token with it", async () => {
    await tool(lead, "cancel_session", { agent: "worker" });
    strictEqual(await runs("stop", WORKER), workerSession);
    const report = await ended(lead, "worker");
    strictEqual(field(report, "state"), "none");
    strictEqual(
      field(list(report, "sessions")[0], "ended_by"),
      LEAD,
      JSON.stringify(report),
    );
    strictEqual((await http("GET", "/api/v3/user", worker)).status, 401);
    // A pause: what it was given stays its own.
    strictEqual(field(await budgetOf(lead, LEAD), "allotted_usd"), 6);
  });

  void it("the lead retires it: what it left unspent comes back", async () => {
    await tool(lead, "retire_agent", { agent: "worker" });
    await runs("retire", WORKER);
    const left = await settled(lead, LEAD);
    strictEqual(field(left, "allotted_usd"), 0, JSON.stringify(left));
    strictEqual(field(left, "headroom_usd"), 10);
    await refused(lead, "start_agent", { agent: "worker" });
    // Its name stays taken: what it did stays its own.
    await refused(lead, "start_agent", {
      agent: "worker",
      grant: { ...NARROW, budget_usd: 1 },
    });
    strictEqual(field(await budgetOf(lead, LEAD), "allotted_usd"), 0);
  });

  void it("a report that spends its budget waits, its lead hears and funds it, and what it left comes back on retiring", async () => {
    const CLERK = PERSON + "/clerk";
    await tool(lead, "start_agent", {
      agent: "clerk",
      grant: { ...NARROW, budget_usd: 1 },
      message: "Count the stock",
    });
    const session = await runs("start", CLERK);
    const clerk = await sessionToken(session);
    // As githost's plugin reports a turn, at list prices: $1.20 of output.
    const spent = 1.2;
    await rest("POST", `/api/v3/user/sessions/${session}/usage`, clerk, {
      turns: [
        {
          turn: "turn-1",
          state: "idle",
          at: new Date().toISOString(),
          usage: [
            {
              model: "claude-opus-5-5",
              input_tokens: 0,
              output_tokens: 60_000,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          ],
        },
      ],
    });
    const out = await budgetOf(lead, CLERK);
    strictEqual(field(out, "exhausted"), true, JSON.stringify(out));
    strictEqual(field(out, "spent_usd"), spent, JSON.stringify(out));

    // The lead hears it as a delivery, in its own session.
    const heard: unknown[] = [];
    const told = (): unknown =>
      heard.find(
        (l) =>
          field(l, "reason") === "budget" &&
          JSON.stringify(l).includes("used up its budget"),
      );
    const until = Date.now() + 20_000;
    while (told() === undefined && Date.now() < until) {
      const took = await tool(lead, "take_delivery", { wait: 5 });
      const id = field(took, "delivery", "id");
      if (id === undefined) continue;
      heard.push(...list(field(took, "delivery"), "lines"));
      await tool(lead, "ack_delivery", { id });
    }
    match(JSON.stringify(told() ?? heard), /clerk.*used up its budget/);

    // $1 more: $0.80 of it is left, which comes back when it retires. What it spent stays spent.
    await tool(lead, "fund", { agent: "clerk", amount_usd: 1 });
    strictEqual(field(await budgetOf(lead, CLERK), "exhausted"), false);
    strictEqual(field(await budgetOf(lead, LEAD), "headroom_usd"), 8);
    await tool(lead, "cancel_session", { agent: "clerk" });
    strictEqual(await runs("stop", CLERK), session);
    await tool(lead, "retire_agent", { agent: "clerk" });
    await runs("retire", CLERK);
    const left = await settled(lead, LEAD);
    strictEqual(field(left, "allotted_usd"), 0, JSON.stringify(left));
    strictEqual(field(left, "headroom_usd"), 10 - spent, JSON.stringify(left));
  });

  void it("an agent made without a budget starts, and spends from its maker's", async () => {
    const HELPER = PERSON + "/helper";
    const started = await tool(lead, "start_agent", {
      agent: "helper",
      grant: NARROW,
      message: "Count the stock",
    });
    strictEqual(field(started, "made"), true, JSON.stringify(started));
    const session = await runs("start", HELPER);
    const its = await budgetOf(lead, HELPER);
    strictEqual(field(its, "budget_usd"), null, JSON.stringify(its));
    strictEqual(field(its, "spends_from"), LEAD, JSON.stringify(its));
    // Nothing is set aside for it: it draws on the lead's as it spends.
    strictEqual(field(await budgetOf(lead, LEAD), "allotted_usd"), 0);
    await tool(lead, "cancel_session", { agent: "helper" });
    strictEqual(await runs("stop", HELPER), session);
    await tool(lead, "retire_agent", { agent: "helper" });
    await runs("retire", HELPER);
  });

  void it("an organization's agent does the same, for the organization", async () => {
    await rest("POST", "/api/v3/admin/organizations", person, { login: ORG });
    await rest("POST", `/api/v3/orgs/${ORG}/repos`, person, {
      name: "plans",
      private: true,
    });
    runner = String(
      field(
        await rest("POST", `/api/v3/orgs/${ORG}/runners`, person, {
          name: "orbit box",
          capacity: 4,
        }),
        "token",
      ),
    );
    const repositories = [ORG + "/plans"];
    const made = await rest("POST", `/api/v3/orgs/${ORG}/agents`, person, {
      name: "lead",
      grant: {
        permissions: { contents: "write", issues: "write", agents: "write" },
        repositories,
        budget_usd: 5,
      },
    });
    strictEqual(field(made, "login"), ORG + "/lead");
    await gives(ORG + "/plans", ORG + "/lead");
    await tool(person, "start_agent", { agent: ORG + "/lead" });
    const orgLead = await sessionToken(await runs("start", ORG + "/lead"));
    const started = await tool(orgLead, "start_agent", {
      agent: "worker",
      grant: { permissions: { issues: "write" }, repositories, budget_usd: 2 },
    });
    strictEqual(field(started, "agent"), ORG + "/worker");
    const orgWorker = await sessionToken(await runs("start", ORG + "/worker"));
    const me = await tool(orgWorker, "whoami", {});
    strictEqual(field(me, "owner"), ORG);
    strictEqual(list(me, "chain").join(), [ORG + "/lead", PERSON].join());
    const opened = await tool(orgWorker, "open_issue", {
      repo: ORG + "/plans",
      title: "Plan the launch",
      body: "",
    });
    strictEqual(field(opened, "number"), 1);
    // A private issue given to its person reaches their inbox, and not a token without `issues`,
    // which is told so.
    const title = "Choose the launch date";
    await tool(orgWorker, "open_issue", {
      repo: ORG + "/plans",
      title,
      body: "",
      assignees: [PERSON],
    });
    const inbox = async (
      token: string,
    ): Promise<{ readonly text: string; readonly held: string | null }> => {
      const res = await fetch(base + "/api/v3/notifications?all=true", {
        headers: { Authorization: "Bearer " + token },
      });
      strictEqual(res.status, 200);
      return {
        text: await res.text(),
        held: res.headers.get("x-githost-withheld"),
      };
    };
    const deadline = Date.now() + 20_000;
    let whole = await inbox(person);
    while (!whole.text.includes(title) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      whole = await inbox(person);
    }
    ok(whole.text.includes(title), whole.text.slice(0, 600));
    strictEqual(whole.held, null);
    const narrow = async (permissions: unknown) =>
      inbox(
        String(
          field(
            await rest("POST", "/api/v3/user/tokens", signedIn, {
              name: "reads " + JSON.stringify(permissions),
              permissions,
              repositories: "all",
            }),
            "token",
          ),
        ),
      );
    const metadata = await narrow({ metadata: "read" });
    ok(!metadata.text.includes(title), metadata.text.slice(0, 600));
    ok(
      (metadata.held ?? "").split(", ").includes("issues"),
      String(metadata.held),
    );
    ok((await narrow({ issues: "read" })).text.includes(title));
    await refused(orgWorker, "open_issue", { repo: SHOP, title: "x" });
    await tool(orgLead, "fund", { agent: "worker", amount_usd: 1 });
    await tool(orgLead, "cancel_session", { agent: "worker" });
    await runs("stop", ORG + "/worker");
    // Said to it while it's stopped, so it's never heard there: whoever made it hears it instead.
    await tool(person, "send", {
      to: ORG + "/worker",
      text: "Move the launch to May.",
    });
    await tool(orgLead, "retire_agent", { agent: "worker" });
    const left = await settled(orgLead, ORG + "/lead");
    strictEqual(field(left, "allotted_usd"), 0, JSON.stringify(left));
    strictEqual(field(left, "headroom_usd"), 5);
    // What's sent to it now reaches whoever made it, and the sender hears who.
    const until = Date.now() + 20_000;
    let sent: unknown;
    do {
      await new Promise((r) => setTimeout(r, 250));
      const answer = await tool(person, "send", {
        to: ORG + "/worker",
        text: "Is the launch planned?",
      });
      sent = list(answer, "sent")[0];
    } while (field(sent, "retired") === undefined && Date.now() < until);
    strictEqual(field(sent, "retired"), ORG + "/worker", JSON.stringify(sent));
    strictEqual(field(sent, "to"), ORG + "/lead");
    const heard: unknown[] = [];
    const says = (text: string): boolean =>
      JSON.stringify(heard).includes(text);
    do {
      await new Promise((r) => setTimeout(r, 250));
      const took = await tool(orgLead, "take_delivery", {});
      const id = field(took, "delivery", "id");
      if (id === undefined) continue;
      heard.push(...list(field(took, "delivery"), "lines"));
      await tool(orgLead, "ack_delivery", { id });
    } while (
      !(says("Is the launch planned?") && says("Move the launch to May.")) &&
      Date.now() < until
    );
    ok(says("Move the launch to May."), JSON.stringify(heard));
    const line = heard.find((l) =>
      JSON.stringify(l).includes("Is the launch planned?"),
    );
    strictEqual(
      field(line, "retired_mention", "login"),
      ORG + "/worker",
      JSON.stringify(heard),
    );
  });

  void it("left no error in the serve's log, and kept every subrequest bound", async (t) => {
    ok(!/SQLITE_ERROR/.test(log), log.slice(-4000));
    ok(!/delivery to inbox\S* failed/.test(log), log.slice(-4000));
    const count = await countSubrequests(base);
    for (const line of summarizeCount(count)) t.diagnostic(line);
    ok(count.invocations.length > 0, "the serve recorded no invocation");
    strictEqual(describeCount(count), "");
  });
});
