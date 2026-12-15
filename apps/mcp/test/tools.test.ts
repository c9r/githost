// The tool table (design/mcp.md, "Tools"): every tool declares a purpose and a bound of at most 4,
// a call makes at most its bound in client calls (counted by the fakes), tools/list lists only the
// registered tools a caller's kind sees, and each registered tool against fakes of its clients:
// what it sends, with which claims, and what it answers.
import { describe, expect, it } from "vitest";
import { MAX_TOOL_BOUND } from "../src/routes.ts";
import { AGENT_TOOLS, ALL_TOOLS, CONNECTOR_TOOLS } from "../src/tools/tools.ts";
import { claimAt, fakeWorld, PERSON, type Answer, type Sent } from "./fakes.ts";
import { at, callTool, rpc } from "./rpc.ts";

/** Arguments each registered tool can run with. */
const VALID_ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    repos: { limit: 30 },
    notifications: { reason: "watch", all: true },
    read_notification: { id: "7" },
    ack_delivery: { id: "d-1" },
    watches: {},
  };

/** Answers a Domain gives each tool's call, as its client decodes them. */
function answerFor(s: Sent): Answer {
  if (s.path.startsWith("/reads/repos"))
    return {
      status: 200,
      body: {
        repos: [
          {
            repoId: 501,
            name: "kiosk",
            ownerId: 101,
            ownerLogin: "mona",
            visibility: "public",
          },
        ],
        cursor: "c1",
      },
    };
  if (s.path.startsWith("/threads?"))
    return {
      status: 200,
      body: {
        threads: [
          { threadId: 1, reason: "watch" },
          { threadId: 2, reason: "mention" },
        ],
        next: "n",
      },
    };
  if (s.path.startsWith("/watches"))
    return { status: 200, body: { watches: [], next: null } };
  return { status: 204, body: null };
}

describe("the tool table", () => {
  it("gives every tool a purpose and a bound of 1 to 4, and a unique name", () => {
    for (const t of ALL_TOOLS) {
      expect(t.purpose, t.name).toMatch(/^[a-z][a-z-]*$/);
      expect(t.bound, t.name).toBeGreaterThanOrEqual(1);
      expect(t.bound, t.name).toBeLessThanOrEqual(MAX_TOOL_BOUND);
      expect(t.description, t.name).not.toBe("");
    }
    expect(new Set(ALL_TOOLS.map((t) => t.name)).size).toBe(ALL_TOOLS.length);
    expect(Object.keys(VALID_ARGS).sort()).toEqual(
      ALL_TOOLS.map((t) => t.name).sort(),
    );
  });

  it("makes at most a tool's bound in client calls, each with S(mcp, its purpose) on the caller's seal", async () => {
    for (const t of ALL_TOOLS) {
      const w = fakeWorld({ inbox: answerFor, reads: answerFor });
      const token = CONNECTOR_TOOLS.includes(t)
        ? w.accounts.connector.token
        : w.accounts.person.token;
      const r = await callTool(w, token, t.name, VALID_ARGS[t.name] ?? {});
      expect(at(r.body, "result", "isError"), t.name).toBeUndefined();
      const calls = w.repoCalls();
      expect(calls.length, t.name).toBeGreaterThanOrEqual(1);
      expect(calls.length, t.name).toBeLessThanOrEqual(t.bound);
      for (const c of calls) {
        const claim = await claimAt(c, "repo");
        expect([claim.iss, claim.purpose, claim.on.id], t.name).toEqual([
          "mcp",
          t.purpose,
          PERSON.id,
        ]);
      }
    }
  });

  it("lists only the registered tools a caller's kind sees", async () => {
    const w = fakeWorld();
    const names = async (token: string) => {
      const r = await rpc(w, { token, method: "tools/list" });
      const tools = at(r.body, "result", "tools");
      return Array.isArray(tools) ? tools.map((t) => at(t, "name")) : [];
    };
    expect(await names(w.accounts.agent.token)).toEqual(
      AGENT_TOOLS.map((t) => t.name),
    );
    expect(await names(w.accounts.person.token)).toEqual(
      AGENT_TOOLS.map((t) => t.name),
    );
    expect(await names(w.accounts.connector.token)).toEqual(["repos"]);
    // The connector's tool set has no Inbox tools: calling one is an unknown tool.
    const r = await callTool(
      w,
      w.accounts.connector.token,
      "notifications",
      {},
    );
    expect(at(r.body, "error", "code")).toBe(-32602);
  });
});

describe("each tool", () => {
  it("repos reads the merged reads and names each repository owner/name", async () => {
    const w = fakeWorld({ reads: answerFor });
    const r = await callTool(w, w.accounts.person.token, "repos", {
      limit: 500,
      after: "c0",
    });
    expect(w.repoCalls().map((s) => s.path)).toEqual([
      "/reads/repos?cursor=c0&limit=100",
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      repositories: [
        {
          full_name: "mona/kiosk",
          repoId: 501,
          name: "kiosk",
          ownerId: 101,
          ownerLogin: "mona",
          visibility: "public",
        },
      ],
      next_after: "c1",
    });
    const bad = await callTool(w, w.accounts.person.token, "repos", {
      limit: 501,
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(1);
  });

  it("notifications reads the caller's own Inbox, 50 a page, filtered by reason", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.person.token, "notifications", {
      reason: "watch",
      all: true,
    });
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i101", "GET", "/threads?all=true&limit=50"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      threads: [{ threadId: 1, reason: "watch" }],
      next: true,
    });
    const later = await callTool(w, w.accounts.person.token, "notifications", {
      page: 2,
    });
    expect(at(later.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(1);
  });

  it("read_notification marks one thread read, and refuses an id that isn't one", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: 12,
    });
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i1099511627777", "POST", "/threads/12/read"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({ read: "12" });
    const bad = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "x",
    });
    expect(at(bad.body, "result", "structuredContent", "error")).toBe(
      "id is required: the thread's id",
    );
  });

  it("ack_delivery acks the delivery; watches lists the caller's watches", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const acked = await callTool(w, w.accounts.agent.token, "ack_delivery", {
      id: "d-1",
    });
    expect(at(acked.body, "result", "structuredContent")).toEqual({
      acked: true,
    });
    const listed = await callTool(w, w.accounts.agent.token, "watches", {});
    expect(at(listed.body, "result", "structuredContent")).toEqual({
      watches: [],
      next: false,
    });
    expect(w.repoCalls().map((s) => [s.method, s.path])).toEqual([
      ["POST", "/deliveries/d-1/ack"],
      ["GET", "/watches?limit=100"],
    ]);
  });

  it("answers a Domain's refusal as a tool error the model can act on", async () => {
    const w = fakeWorld({
      inbox: () => ({
        status: 404,
        body: { type: "not-found", message: "No such thread" },
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "9",
    });
    expect([
      r.status,
      at(r.body, "result", "isError"),
      at(r.body, "result", "structuredContent"),
    ]).toEqual([
      200,
      true,
      { status: 404, error: "No such thread", type: "not-found" },
    ]);
  });
});
