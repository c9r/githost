// A stand-in for githost's side of the plugin's wire, until notify's long-poll
// lands on main: an MCP server (streamable HTTP, JSON answers) with
// take_delivery and ack_delivery, holding settled slots the way the Inbox will
// (agreed with notify-core, 2026-12-13):
//
// - a slot is ready when it has settled with a token (`now`) it wasn't acked
//   at, and no live lease holds it;
// - take_delivery folds every ready slot, 20 lines at most (`more` counts the
//   rest), into one delivery, leases them for LEASE, and answers at once, or
//   holds the call until a slot settles or `wait` runs out;
// - the delivery's id is a hash of its sorted (thread, now) pairs, so a
//   re-offer of the same content carries the same id;
// - ack_delivery marks delivered each slot still at the token it was taken at.
//
// The tests drive it in-process; `node plugins/githost/test/stub.ts --port N`
// serves it for a real Claude Code session, with POST /stub/settle taking a
// line ({thread, reason, subject, change, range?}, its `now` in `now`). `--session <id>`: the live
// session it answers with; none without.

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Host } from "../hooks/register.ts";

export interface StubLine {
  thread: string;
  reason: string;
  subject: Record<string, unknown>;
  change: string;
  range?: { seen: string; now: string; paths: string[] };
  reach?: "now" | "send";
  /** githost#96: how soon the agent hears it, and what was said. */
  tier?: "ready_for_you" | "in_it" | "machinery";
  said?: Record<string, unknown>[];
}

interface Slot {
  line: StubLine;
  now: string;
  delivered: string | undefined;
  leaseUntil: number;
}

export interface Stub {
  url: string;
  /** A slot settles with a net change (as the Inbox's alarm would fire it). */
  settle(line: StubLine, now: string): void;
  /** What the `session` tool answers: the agent's live session (as githost shapes it), or null. */
  setSession(session: Record<string, unknown> | null): void;
  /** Answer as a person's own session: `session` says it isn't an agent's (githost#287). */
  setPerson(person: boolean): void;
  /** The budget report_usage answers with, as githost shapes it; null: none. */
  setBudget(budget: Record<string, unknown> | null): void;
  /** What `turn_end` answers: the agent's goal and what's pending. At first, no goal and nothing. */
  setTurnEnd(answer: Record<string, unknown>): void;
  /** Every turn_end, turn_rest and goal_done, in order, with its arguments. */
  readonly ends: { tool: string; args: Record<string, unknown> }[];
  /** Every report_usage, in order. */
  readonly usage: { session: string; turns: unknown[] }[];
  /** Every ack_delivery, in order. */
  readonly acks: string[];
  /** Every `send`'s arguments, in order. */
  readonly sent: Record<string, unknown>[];
  /** Every delivery handed out, in order. */
  readonly taken: { id: string; threads: string[] }[];
  close(): Promise<void>;
}

const MAX_LINES = 20;

export async function startStub(
  opts: { port?: number; leaseMs?: number } = {},
): Promise<Stub> {
  const leaseMs = opts.leaseMs ?? 120_000;
  const slots = new Map<string, Slot>();
  const acks: string[] = [];
  const sent: Record<string, unknown>[] = [];
  const usage: { session: string; turns: unknown[] }[] = [];
  let live: Record<string, unknown> | null = null;
  let person = false;
  let budget: Record<string, unknown> | null = null;
  let turnEnd: Record<string, unknown> = { goal: null, waiting: [] };
  const ends: { tool: string; args: Record<string, unknown> }[] = [];
  const taken: { id: string; threads: string[] }[] = [];
  /** Each delivery's (thread, now) pairs, for its ack. */
  const deliveries = new Map<string, [string, string][]>();
  let waiters: (() => void)[] = [];

  const ready = (t: number): Slot[] =>
    [...slots.values()].filter(
      (s) => s.now !== s.delivered && s.leaseUntil <= t,
    );

  function take(): { delivery: Record<string, unknown> | null } {
    const t = Date.now();
    const all = ready(t);
    if (all.length === 0) return { delivery: null };
    const lines = all.slice(0, MAX_LINES);
    const pairs = lines
      .map((s): [string, string] => [s.line.thread, s.now])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const id = createHash("sha256")
      .update(JSON.stringify(pairs))
      .digest("hex")
      .slice(0, 16);
    for (const s of lines) {
      s.leaseUntil = t + leaseMs;
    }
    deliveries.set(id, pairs);
    taken.push({ id, threads: lines.map((s) => s.line.thread) });
    return {
      delivery: {
        id,
        lines: lines.map((s) => s.line),
        more: all.length - lines.length,
      },
    };
  }

  async function takeWaiting(
    wait: number,
  ): Promise<{ delivery: Record<string, unknown> | null }> {
    const deadline = Date.now() + Math.min(Math.max(wait, 0), 50) * 1000;
    for (;;) {
      const r = take();
      const left = deadline - Date.now();
      if (r.delivery !== null || left <= 0) return r;
      // Wake on a settle, or when the earliest lease runs out.
      const leases = [...slots.values()]
        .filter((s) => s.now !== s.delivered && s.leaseUntil > Date.now())
        .map((s) => s.leaseUntil - Date.now());
      const until = Math.min(left, ...leases);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, until);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** What a take would hand over now, not leased (waiting_delivery). */
  function waiting(): { delivery: Record<string, unknown> | null } {
    const all = ready(Date.now());
    if (all.length === 0) return { delivery: null };
    const lines = all.slice(0, MAX_LINES);
    return {
      delivery: {
        id: "0".repeat(16),
        lines: lines.map((s) => s.line),
        more: all.length - lines.length,
      },
    };
  }

  function ack(id: string): { acked: true } {
    acks.push(id);
    for (const [thread, now] of deliveries.get(id) ?? []) {
      const s = slots.get(thread);
      if (s !== undefined && s.now === now) {
        s.delivered = now;
        s.leaseUntil = 0;
      }
    }
    return { acked: true };
  }

  const tools = [
    {
      name: "take_delivery",
      description:
        "For githost's plugin: what has settled for you, as one delivery, leased until acknowledged.",
      inputSchema: {
        type: "object",
        properties: { wait: { type: "integer", minimum: 0, maximum: 50 } },
      },
    },
    {
      name: "send",
      description:
        "A message to an agent or a person, delivered into their session.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, text: { type: "string" } },
        required: ["to", "text"],
      },
    },
    {
      name: "waiting_delivery",
      description:
        "For githost's plugin: what a take would hand over, not leased.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "session",
      description:
        "For githost's plugin: your live session, if a runner started you.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "report_usage",
      description: "For githost's plugin: what the session's harness used.",
      inputSchema: {
        type: "object",
        properties: { session: { type: "string" }, turns: { type: "array" } },
      },
    },
    {
      name: "turn_end",
      description:
        "For githost's plugin, at a turn's end: the agent's goal, and what it's waiting on.",
      inputSchema: {
        type: "object",
        properties: { nudged: { type: "object" } },
      },
    },
    {
      name: "turn_rest",
      description: "For githost's plugin: the agent rests, its goal not met.",
      inputSchema: {
        type: "object",
        properties: {
          version: { type: "integer" },
          as: { type: "string", enum: ["waiting", "idle", "stalled"] },
        },
        required: ["version", "as"],
      },
    },
    {
      name: "goal_done",
      description:
        "Say your own goal is done, with what shows it. Whoever set it hears so and answers: done, or not yet with the reason.",
      inputSchema: {
        type: "object",
        properties: {
          evidence: {
            type: "array",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                kind: { type: "string" },
                ref: { type: "string" },
              },
              required: ["kind", "ref"],
            },
          },
          version: { type: "integer" },
        },
        required: ["evidence"],
      },
    },
    {
      name: "ack_delivery",
      description: "For githost's plugin: the session took this delivery in.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ];

  // As githost's tools answer: structured content, and the same JSON as text.
  const text = (v: Record<string, unknown>) => ({
    content: [{ type: "text", text: JSON.stringify(v) }],
    structuredContent: v,
    isError: false,
  });

  async function rpc(m: {
    id?: unknown;
    method: string;
    params?: {
      name?: string;
      arguments?: Record<string, unknown>;
      protocolVersion?: string;
    };
  }): Promise<unknown> {
    switch (m.method) {
      case "initialize":
        return {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "githost-stub", version: "0.1.0" },
        };
      case "tools/list":
        return { tools };
      case "tools/call": {
        const a = m.params?.arguments ?? {};
        if (m.params?.name === "take_delivery")
          return text(
            await takeWaiting(typeof a.wait === "number" ? a.wait : 0),
          );
        if (m.params?.name === "ack_delivery" && typeof a.id === "string")
          return text(ack(a.id));
        if (m.params?.name === "session")
          return text(
            person
              ? { agent: false, session: null }
              : { agent: true, session: live },
          );
        if (m.params?.name === "waiting_delivery") return text(waiting());
        if (m.params?.name === "send") {
          sent.push(a);
          return text({ sent: [{ to: a.to, id: "m-" + String(sent.length) }] });
        }
        if (m.params?.name === "turn_end") {
          ends.push({ tool: "turn_end", args: a });
          return text(turnEnd);
        }
        // The claim: recorded beside the turn's ends, and the goal waits on its answer from then on.
        if (m.params?.name === "goal_done") {
          ends.push({ tool: "goal_done", args: a });
          const goal = turnEnd.goal;
          if (goal !== null && typeof goal === "object")
            turnEnd = { ...turnEnd, goal: { ...goal, state: "says_done" } };
          return text({ goal: turnEnd.goal });
        }
        if (m.params?.name === "turn_rest") {
          ends.push({ tool: "turn_rest", args: a });
          return text({ recorded: true });
        }
        if (m.params?.name === "report_usage") {
          const turns = Array.isArray(a.turns) ? (a.turns as unknown[]) : [];
          usage.push({ session: String(a.session), turns });
          return text({ recorded: turns.length, repeats: 0, budget });
        }
        return {
          content: [{ type: "text", text: "unknown tool" }],
          isError: true,
        };
      }
      default:
        return {};
    }
  }

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && req.url === "/stub/settle") {
          const { now, ...line } = JSON.parse(body) as StubLine & {
            now: string;
          };
          settle(line, now);
          res.writeHead(204).end();
          return;
        }
        if (req.method !== "POST" || req.url !== "/mcp") {
          res.writeHead(405).end();
          return;
        }
        const m = JSON.parse(body) as Parameters<typeof rpc>[0];
        if (m.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = await rpc(m);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      })();
    });
  });

  function settle(line: StubLine, now: string): void {
    const s = slots.get(line.thread);
    if (s === undefined)
      slots.set(line.thread, {
        line,
        now,
        delivered: undefined,
        leaseUntil: 0,
      });
    else {
      s.line = line;
      s.now = now;
    }
    const w = waiters;
    waiters = [];
    for (const wake of w) wake();
  }

  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, "127.0.0.1", resolve),
  );
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    settle,
    setPerson: (v) => {
      person = v;
    },
    setSession: (v) => {
      live = v;
    },
    setBudget: (v) => {
      budget = v;
    },
    setTurnEnd: (v) => {
      turnEnd = v;
    },
    ends,
    acks,
    sent,
    usage,
    taken,
    close: () =>
      new Promise<void>((resolve) => {
        for (const wake of waiters) wake();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--port");
  const port = i > 0 ? Number(process.argv[i + 1]) : 0;
  const stub = await startStub({ port });
  // Without a live session the plugin sends nothing to the model: it can't know what may be spent.
  const s = process.argv.indexOf("--session");
  if (s > 0)
    stub.setSession({
      id: process.argv[s + 1],
      started_at: new Date().toISOString(),
      started_by: "owner",
      message: "",
    });
  console.log(`githost stub ready at ${stub.url}`);
}

/** What a `$` without a transcript has: no session id, so the plugin sends none (beginHere). */
export const NO_FILES = {
  read: async (): Promise<never> => {
    throw new Error("no such file");
  },
  stat: async (): Promise<never> => {
    throw new Error("no such file");
  },
};
export const NO_TRANSCRIPT = {
  id: async (): Promise<never> => {
    throw new Error("no session id here");
  },
  info: async () => ({}),
  redact: async (text: string) => text,
  waitUntil: () => undefined,
};
export const NO_PROCESS = {
  run: async () => ({ exitCode: 1, stdout: "" }),
};

/** A `$` that does nothing and holds nothing, for a test to put what it reads over. */
export function bareHost(): Host {
  const none = async (): Promise<never> => {
    throw new Error("not in this test");
  };
  return {
    mcp: { call: none, connect: async () => ({ isConnected: false }) },
    prompt: { submit: async () => ({}) },
    session: { ...NO_TRANSCRIPT, messages: async () => [] },
    env: { get: async () => undefined },
    clock: { every: () => undefined, sleep: async () => undefined },
    ui: { log: () => undefined, status: () => undefined },
    store: {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
      keys: async () => [],
    },
    fs: {
      ...NO_FILES,
      write: async () => undefined,
      rename: async () => undefined,
    },
    process: NO_PROCESS,
  };
}
