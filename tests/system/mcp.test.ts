// mcp assembled (program design/mcp.md, "Order"): serve:system's whole system, reached as a client
// reaches it. An acceptance agent's token on POST /mcp goes through serve's routes to mcp, whose caller
// is verified by auth and whose tools call auth's Account, the directory and repo's Domains. Each
// tool here crosses a different Worker: whoami (auth's Account), open_issue and issues (the
// directory and the Repo), notifications (the Inbox). The serve's log must carry no failed
// delivery: the Inbox records what the issue's write told it.
import { ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import {
  countSubrequests,
  describeCount,
  summarizeCount,
} from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const ADMIN = "t";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("mcp on serve:system", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let base = "";
  let log = "";
  let token = "";

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: ADMIN,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (code) => {
        r(code);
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
    const admin = async (path: string, body: unknown): Promise<unknown> => {
      const res = await fetch(base + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ADMIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      strictEqual(res.status, 201, await res.clone().text());
      return await res.json();
    };
    token = String(
      field(await admin("/acceptance/agents", { name: "w1" }), "token"),
    );
    await admin("/acceptance/repos", {
      name: "r1",
      writers: ["w1"],
      readers: [],
    });
  });

  after(async () => {
    serve?.kill("SIGTERM");
    await exited;
  });

  let id = 0;
  /** One JSON-RPC call to /mcp as the agent: its result. */
  async function rpc(method: string, params: unknown): Promise<unknown> {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    strictEqual(res.status, 200, await res.clone().text());
    const body: unknown = await res.json();
    ok(field(body, "error") === undefined, JSON.stringify(body));
    return field(body, "result");
  }

  /** A tool's structured answer; a tool error fails the test with its text. */
  async function tool(name: string, args: unknown): Promise<unknown> {
    const result = await rpc("tools/call", { name, arguments: args });
    ok(field(result, "isError") !== true, name + ": " + JSON.stringify(result));
    return field(result, "structuredContent");
  }

  void it("initializes, and whoami reads the agent's Account through auth", async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "system-test", version: "1" },
    });
    strictEqual(field(init, "serverInfo", "name"), "githost");
    const me = await tool("whoami", {});
    strictEqual(field(me, "login"), "acceptance-agents/w1");
    strictEqual(field(me, "owner"), "acceptance-agents");
  });

  void it("opens an issue in the Repo and lists it back; the Inbox answers", async () => {
    const opened = await tool("open_issue", {
      repo: "acceptance/r1",
      title: "assembled",
      body: "through mcp",
    });
    strictEqual(field(opened, "number"), 1);
    const listed = await tool("issues", { repo: "acceptance/r1" });
    const issues = field(listed, "issues");
    ok(Array.isArray(issues) && issues.length === 1, JSON.stringify(listed));
    strictEqual(field(issues[0], "title"), "assembled");
    strictEqual(field(issues[0], "author"), "acceptance-agents/w1");
    const inbox = await tool("notifications", {});
    ok(Array.isArray(field(inbox, "threads")), JSON.stringify(inbox));
  });

  void it("reads the record page through the Repo, on mcp's claim", async () => {
    // Nothing pushed yet: the page is on its way (pending), with its parts empty.
    const page = await tool("record", { repo: "acceptance/r1" });
    strictEqual(field(page, "pending"), true, JSON.stringify(page));
    ok(Array.isArray(field(page, "branches")), JSON.stringify(page));
    strictEqual(field(page, "branches_truncated"), false);
    const top = await tool("record", { repo: "acceptance/r1", brief: true });
    strictEqual(field(top, "brief"), true, JSON.stringify(top));
  });

  void it("left no failed delivery or error in the serve's log", () => {
    ok(!/delivery to inbox\S* failed/.test(log), log.slice(-4000));
    ok(!/SQLITE_ERROR/.test(log), log.slice(-4000));
  });
  void it("kept every invocation within its route's subrequest bound", async (t) => {
    const count = await countSubrequests(base);
    for (const line of summarizeCount(count)) t.diagnostic(line);
    ok(count.invocations.length > 0, "the serve recorded no invocation");
    strictEqual(describeCount(count), "");
  });
});
