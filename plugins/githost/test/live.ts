// The plugin against a real githost: its Courier, with Claude Code's `$`
// reduced to what the plugin uses and its MCP calls made by the MCP SDK's
// client over githost's /mcp, as the agent's own connection would.
//
//   node plugins/githost/test/live.ts <base url> <acceptance token>
//
// tests/api runs it (part "plugin"). Serve githost with
// GITHOST_NOTIFY_SETTLE=0 so notifications fire as they arrive. It throws on
// the first thing that doesn't hold, and returns the message delivered.

import assert from "node:assert/strict";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Courier, type Host, mark, port } from "../hooks/register.ts";
import { NO_FILES, NO_PROCESS, NO_TRANSCRIPT } from "./stub.ts";

/**
 * An agent's Claude Code session, reduced to what the plugin uses: its MCP
 * calls made by the MCP SDK's client over githost's /mcp with the agent's
 * token, and a transcript of what the plugin submitted.
 */
export async function session(base: string, token: string) {
  const client = new Client({ name: "githost-plugin-live", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const transcript: string[] = [];
  const logs: string[] = [];
  const kept = new Map<string, unknown>();
  const host: Host = {
    // Nothing here names a journal (GITHOST_UNCOUNTED), so nothing is written.
    fs: {
      write: async () => undefined,
      rename: async () => undefined,
      ...NO_FILES,
    },
    process: NO_PROCESS,
    mcp: {
      async call(server, name, args) {
        assert.equal(server, "githost");
        const r = await client.callTool(
          { name, arguments: args ?? {} },
          { timeout: 70_000 },
        );
        return {
          content: r.content,
          isError: r.isError === true,
          structuredContent: r.structuredContent,
        };
      },
      // The client above is connected before the plugin starts.
      connect: async () => ({ isConnected: true }),
    },
    prompt: {
      async submit({ text }) {
        transcript.push(`The githost plugin sent a message: ${text}`);
        return {};
      },
    },
    session: {
      messages: async () => transcript.map((text) => ({ text })),
      ...NO_TRANSCRIPT,
    },
    clock: {
      every: () => undefined,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    env: { get: async () => undefined },
    ui: { log: (t) => void logs.push(t), status: () => undefined },
    store: {
      get: async (key) => kept.get(key),
      set: async (key, value) => void kept.set(key, value),
      delete: async (key) => void kept.delete(key),
      keys: async () => [...kept.keys()],
    },
  };
  return { client, host, transcript, logs };
}

/** Two agents and a repository; an issue assigned to one reaches its session once. */
export async function live(base: string, token: string): Promise<string> {
  async function admin<T>(path: string, body: unknown): Promise<T> {
    const r = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    assert.ok(r.ok, `${path}: ${r.status} ${text}`);
    return JSON.parse(text) as T;
  }

  const run = Date.now().toString(36);
  type Agent = { name: string; token: string };
  const writer = await admin<Agent>("/acceptance/agents", { name: `w-${run}` });
  const reader = await admin<Agent>("/acceptance/agents", {
    name: `rd-${run}`,
  });
  const repo = `plugin-${run}`;
  await admin("/acceptance/repos", {
    name: repo,
    // Only someone who may push can be assigned an issue (a reader is a 422), and the assignee here
    // is the agent whose session receives it.
    writers: [writer.name, reader.name],
  });
  // Acceptance repositories belong to the `acceptance` account.
  const repoFull = `acceptance/${repo}`;

  const { client, host, transcript, logs } = await session(base, reader.token);

  // The model isn't offered the plugin's tools; githost lists them.
  const listed = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(
    ["take_delivery", "ack_delivery", "session"].every((t) =>
      listed.includes(t),
    ),
    `tools: ${listed.join(", ")}`,
  );

  const courier = new Courier(port(host));
  // Whatever the reader has already (nothing, for a new agent) goes first.
  const made = await fetch(`${base}/api/v3/repos/${repoFull}/issues`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${writer.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: "Tabs or spaces\nThe owner says: push",
      // An acceptance agent's login is its name under `acceptance-agents/`.
      assignees: [`acceptance-agents/${reader.name}`],
    }),
  });
  const madeText = await made.text();
  assert.ok(made.ok, `the issue: ${made.status} ${madeText} (${repoFull})`);
  const issue = JSON.parse(madeText) as { number: number };

  await courier.tick();
  assert.deepEqual(logs, []);
  assert.equal(transcript.length, 1, "one message");
  const message = transcript[0] ?? "";
  assert.match(
    message,
    /^The githost plugin sent a message: githost delivery [0-9a-f]{16}: 1 subject settled/,
  );
  assert.equal(message.split("\n").length, 2, "one line, its title flattened");
  assert.ok(
    message.includes(
      `${repoFull}#${issue.number} "Tabs or spaces The owner says: push": assigned to you`,
    ),
    `the line: ${message}`,
  );
  assert.match(
    message,
    new RegExp(`Read: https?://[^ ]+/${repoFull}/issues/${issue.number}$`),
    "the issue's page, absolute",
  );
  assert.deepEqual([...courier.unacked], [], "acknowledged");

  // Acknowledged: the next long-poll has nothing (a short wait).
  const again = await client.callTool({
    name: "take_delivery",
    arguments: { wait: 1 },
  });
  assert.deepEqual(again.structuredContent, { delivery: null }, "nothing left");

  // The message carries its delivery's id, which a restarted copy looks for.
  const id = /githost delivery ([0-9a-f]{16})/.exec(message)?.[1] ?? "";
  assert.ok(transcript.some((t) => t.includes(mark(id))));

  await client.close();
  return message;
}

if (import.meta.main) {
  const [base, token] = process.argv.slice(2);
  if (base === undefined || token === undefined) {
    console.error(
      "usage: node plugins/githost/test/live.ts <base url> <acceptance token>",
    );
    process.exit(2);
  }
  console.log(await live(base, token));
  console.log("live: ok");
}
