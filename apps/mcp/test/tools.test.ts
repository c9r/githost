// The tool table (design/mcp.md, "Tools"): every tool declares a purpose and a bound of at most 4,
// a call makes at most its bound in client calls (counted by the fakes), tools/list lists only the
// registered tools a caller's kind sees, and each registered tool against fakes of its clients:
// what it sends, with which claims, and what it answers.
import { describe, expect, it } from "vitest";
import { MAX_TOOL_BOUND } from "../src/routes.ts";
import { AGENT_TOOLS, ALL_TOOLS, CONNECTOR_TOOLS } from "../src/tools/tools.ts";
import type * as Issues from "@githost/repo/issues";
import {
  claimAt,
  DIRECTORY,
  fakeWorld,
  PERSON,
  type Answer,
  type Sent,
} from "./fakes.ts";
import { at, callTool, rpc } from "./rpc.ts";

/** Arguments each registered tool can run with. */
const VALID_ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    repos: { limit: 30 },
    notifications: { reason: "watch", all: true },
    read_notification: { id: "7" },
    ack_delivery: { id: "d-1" },
    watches: {},
    issues: { repo: "mona/kiosk", assignee: "hubot", labels: ["bug"] },
    issue: { repo: "mona/kiosk", number: 7 },
    open_issue: { repo: "mona/kiosk", title: "Flaky", assignees: ["hubot"] },
    update_issue: { repo: "mona/kiosk", number: 7, state: "closed" },
    comment: { repo: "mona/kiosk", number: 7, markdown: "on it" },
    edit_comment: { repo: "mona/kiosk", comment: 9, markdown: "done" },
    delete_comment: { repo: "mona/kiosk", comment: 9 },
  };

const SCOUT = DIRECTORY.agents[0].id;

/** Issue 7 of mona/kiosk, as the Repo answers it: by mona, assigned to her agent scout. */
const ISSUE: Issues.Val = {
  repoId: 501,
  number: 7,
  title: "Flaky",
  body: "It fails on Tuesdays.",
  author: { accountId: 101, ownerId: null },
  version: "v1",
  isPull: false,
  authorRelation: "owner",
  state: "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: [],
  assignees: [SCOUT],
  milestone: null,
  comments: 1,
  reactions: {
    total: 0,
    counts: {
      "+1": 0,
      "-1": 0,
      laugh: 0,
      hooray: 0,
      confused: 0,
      heart: 0,
      rocket: 0,
      eyes: 0,
    },
  },
  createdAt: Date.UTC(2026, 11, 1),
  updatedAt: Date.UTC(2026, 11, 2),
  closedAt: null,
  closedBy: null,
  mergedAt: null,
};

const COMMENT: Issues.CommentVal = {
  repoId: 501,
  commentId: 9,
  issue: 7,
  author: { accountId: 102, ownerId: null },
  body: "Seen it too.",
  version: "v1",
  authorRelation: "none",
  reactions: ISSUE.reactions,
  createdAt: Date.UTC(2026, 11, 2),
  updatedAt: null,
};

/** The Repo's answers to the issue tools' calls. */
function repoAnswer(s: Sent): Answer {
  if (s.path.startsWith("/issues?"))
    return {
      status: 200,
      body: { items: [ISSUE], next: null, counts: { open: 1, closed: 0 } },
    };
  if (s.path.startsWith("/issues/7/page"))
    return {
      status: 200,
      body: {
        issue: ISSUE,
        viewer: {},
        timeline: {
          total: 1,
          head: [{ kind: "comment", comment: COMMENT }],
          middle: null,
          tailFrom: 1,
          tail: [],
        },
        labels: { items: [], total: 0 },
        milestones: { items: [], total: 0 },
      },
    };
  if (s.path.startsWith("/issues/comments/9"))
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : { status: 200, body: COMMENT };
  if (s.path === "/issues/7/comments") return { status: 201, body: COMMENT };
  if (s.path === "/issues")
    return { status: 201, body: { ...ISSUE, number: 8 } };
  if (s.path === "/issues/7") return { status: 200, body: ISSUE };
  return { status: 404, body: { type: "not-found", message: "Not Found" } };
}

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
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
      });
      const token = CONNECTOR_TOOLS.includes(t)
        ? w.accounts.connector.token
        : w.accounts.person.token;
      const r = await callTool(w, token, t.name, VALID_ARGS[t.name] ?? {});
      expect(at(r.body, "result", "isError"), t.name).toBeUndefined();
      const calls = w.repoCalls();
      expect(calls.length, t.name).toBeGreaterThanOrEqual(1);
      expect(calls.length, t.name).toBeLessThanOrEqual(t.bound);
      for (const c of calls.filter((x) => x.to !== "directory")) {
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

describe("the issue tools", () => {
  it("issue reads the page in one Repo call, names its people, and marks its notification read", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "Mona/Kiosk",
      number: 7,
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.method])).toEqual([
      ["directory", "", "BATCH"],
      ["repo", "r501", "GET"],
      ["directory", "", "BATCH"],
      ["inbox", "i101", "POST"],
    ]);
    expect(w.repoCalls()[3]?.body).toEqual({
      subjects: [{ repoId: 501, type: "Issue", number: 7, path: null }],
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "issue", "author")).toBe("mona");
    expect(at(out, "issue", "assignees")).toEqual(["mona/scout"]);
    expect(at(out, "issue", "url")).toMatch(/\/mona\/kiosk\/issues\/7$/);
    expect(at(out, "timeline", "items")).toEqual([
      {
        kind: "comment",
        id: 9,
        author: "hubot",
        body: "Seen it too.",
        created_at: "2026-12-02T00:00:00.000Z",
        updated_at: null,
      },
    ]);
    // A later slice of the timeline reads it again, and marks nothing.
    const later = fakeWorld({ repo: repoAnswer });
    await callTool(later, later.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
      from: 20,
    });
    expect(later.repoCalls().map((s) => s.to)).toEqual([
      "directory",
      "repo",
      "directory",
    ]);
  });

  it("open_issue sends assignees and @mentions as account ids, a bare name as the owner's agent", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      markdown: "cc @hubot and @scout, not `@nobody`",
      assignees: ["hubot", "mona/scout"],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([["POST", "/issues"]]);
    expect(at(sent[0]?.body, "assignees")).toEqual([102, SCOUT]);
    expect(at(sent[0]?.body, "mentions")).toEqual([102, SCOUT]);
    expect(at(r.body, "result", "structuredContent", "number")).toBe(8);
  });

  it("refuses names the directory doesn't know before calling the Repo", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const who = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 7,
      assignees: ["nobody"],
    });
    expect(at(who.body, "result", "isError")).toBe(true);
    const where = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/elsewhere",
      number: 7,
      markdown: "hi",
    });
    expect(at(where.body, "result", "structuredContent", "status")).toBe(404);
    const bad = await callTool(w, w.accounts.person.token, "issues", {
      repo: "kiosk",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });
});
