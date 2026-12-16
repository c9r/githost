// Contract replay (system-design.md, "How a route changes shape", rule 7): repo's Inbox and reads
// fixtures, the ones a registered tool's call stands for, replayed through the tool. The fake answers
// the fixture's status and answer; the test checks the tool's client sent exactly the fixture's
// request (object, method, path and query, body) and that the tool answered from the fixture.
//
// The caller differs on purpose: repo's Inbox fixtures name a bare principal seal, and mcp sends
// S(mcp, inbox) on the seal, as every Domain call from a front does (system-design.md, "Claims on a
// call"). Until Inbox's routes accept service(FRONTS, "inbox"), that's recorded in design/mcp.md's
// open questions rather than papered over here: the test checks mcp's claim, not the fixture's.
import { describe, expect, it } from "vitest";
import { ACCOUNTS } from "../../auth/test/fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../../auth/test/fixtures/session.ts";
import type { Fixture } from "../../repo/test/fixtures/fixture.ts";
import { INBOX_FIXTURES } from "../../repo/test/fixtures/inbox.ts";
import { READS_FIXTURES } from "../../repo/test/fixtures/reads.ts";
import { claimAt, fakeWorld, type AccountName } from "./fakes.ts";
import { at, callTool } from "./rpc.ts";

interface Replay {
  readonly f: Fixture<unknown, unknown>;
  readonly as: AccountName;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** The purpose mcp's claim carries, and what the fixture's caller names, when it's a service. */
  readonly purpose: string;
  /** What the tool answers from the fixture's answer. */
  readonly result: unknown;
}

const thread = INBOX_FIXTURES.theOwnerListsUnreadThreads.answer.threads;
const repo = READS_FIXTURES.webReadsAMembersRepositories.answer.repos[0];

const REPLAYS: readonly Replay[] = [
  {
    f: INBOX_FIXTURES.theOwnerListsUnreadThreads,
    as: "person",
    tool: "notifications",
    args: {},
    purpose: "inbox",
    // GET /notifications' names, the repository by its full name (tools.test.ts has the rest).
    result: {
      threads: thread.map(
        (t): unknown =>
          expect.objectContaining({ id: String(t.threadId) }) as unknown,
      ),
      next: null,
    },
  },
  {
    f: INBOX_FIXTURES.theAgentAcksATakenDelivery,
    as: "agent",
    tool: "ack_delivery",
    args: { id: "d-1" },
    purpose: "inbox",
    result: { acked: true },
  },
  {
    f: READS_FIXTURES.webReadsAMembersRepositories,
    as: "person",
    tool: "repos",
    args: { limit: 30 },
    purpose: "reads",
    result: {
      repositories: [{ full_name: "kiosk-co/ledger", ...repo }],
      next_after: null,
    },
  },
];

describe("repo's fixtures, replayed through mcp's tools", () => {
  for (const c of REPLAYS)
    it(c.f.name + " (" + c.tool + ")", async () => {
      const answer = { status: c.f.status, body: c.f.answer };
      const w = fakeWorld({ inbox: () => answer, reads: () => answer });
      const r = await callTool(w, w.accounts[c.as].token, c.tool, c.args);
      // The Domain's call; a tool's directory reads of names (BATCH) aren't the fixture's.
      const sent = w.repoCalls().filter((s) => s.to !== "directory");
      expect(
        sent.map((s) => ({
          name: s.name,
          method: s.method,
          path: s.path,
          body: s.body,
        })),
      ).toEqual([
        {
          name: c.f.object?.name ?? "",
          method: c.f.method,
          path: c.f.path,
          body: c.f.body,
        },
      ]);
      const [call] = sent;
      if (call === undefined) throw new Error("no call");
      const claim = await claimAt(call, "repo");
      expect([claim.iss, claim.purpose]).toEqual(["mcp", c.purpose]);
      if (c.f.caller.kind === "service")
        expect(claim.purpose).toBe(c.f.caller.purpose);
      expect(at(r.body, "result", "structuredContent")).toEqual(c.result);
    });
});

/**
 * auth's session and budget fixtures, replayed through the supervisor's tools: the call the tool
 * makes to the report's Account after its directory read. The fixture's caller is the person's seal;
 * mcp's is S(mcp, purpose) on it, as above.
 */
interface AccountReplay {
  readonly f: (typeof SESSION_FIXTURES)["start" | "fund"];
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly purpose: string;
}

const ACCOUNT_REPLAYS: readonly AccountReplay[] = [
  {
    f: SESSION_FIXTURES.start,
    tool: "start_agent",
    args: {
      agent: "scout",
      goal: { repo: "mona/site", number: 7 },
      fresh: true,
    },
    purpose: "session",
  },
  {
    f: SESSION_FIXTURES.fund,
    tool: "fund",
    args: { agent: "scout", amount_usd: 5 },
    purpose: "budget",
  },
];

describe("auth's fixtures, replayed through the supervisor's tools", () => {
  for (const c of ACCOUNT_REPLAYS)
    it(c.f.name + " (" + c.tool + ")", async () => {
      const answer = { status: c.f.status, body: c.f.answer };
      const w = fakeWorld({ account: () => answer });
      const r = await callTool(w, w.accounts.person.token, c.tool, c.args);
      expect(at(r.body, "result", "isError")).toBeUndefined();
      const sent = w.repoCalls().filter((s) => s.to === "account");
      expect(
        sent.map((s) => ({
          name: s.name,
          method: s.method,
          path: s.path,
          body: s.body,
        })),
      ).toEqual([
        {
          name: "a" + String(ACCOUNTS[c.f.account]),
          method: c.f.method,
          path: c.f.path,
          body: c.f.body,
        },
      ]);
      const [call] = sent;
      if (call === undefined) throw new Error("no call");
      const claim = await claimAt(call, "auth");
      expect([claim.iss, claim.purpose, claim.on.id]).toEqual([
        "mcp",
        c.purpose,
        ACCOUNTS[c.f.caller.as],
      ]);
    });
});
