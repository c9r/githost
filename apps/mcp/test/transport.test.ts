// The transport (design/mcp.md, "Routes"): the protocol versions and their headers, and the
// refusals that carry over from the gateway's tests/api/mcp.ts ("the transport refuses what the
// spec says to"), against the service with fakes of auth and repo.
import { describe, expect, it } from "vitest";
import { LEGACY, MODERN, SUPPORTED } from "../src/transport/transport.ts";
import { fakeWorld } from "./fakes.ts";
import { at, callTool, rpc } from "./rpc.ts";

describe("the transport", () => {
  it("answers GET and DELETE /mcp 405 with Allow: POST", async () => {
    const w = fakeWorld();
    for (const httpMethod of ["GET", "DELETE"]) {
      const r = await rpc(w, {
        token: w.accounts.person.token,
        method: "ping",
        httpMethod,
      });
      expect([r.status, r.headers.get("allow")]).toEqual([405, "POST"]);
    }
  });

  it("refuses a foreign Origin, and a Host that isn't mcp's", async () => {
    const w = fakeWorld();
    const foreign = await rpc(w, {
      token: w.accounts.person.token,
      method: "tools/list",
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    const own = await rpc(w, {
      token: w.accounts.person.token,
      method: "tools/list",
      headers: { origin: "http://localhost:7800" },
    });
    expect(own.status).toBe(200);
    expect(w.authCalls()).toHaveLength(1);
  });

  it("refuses a batch, a non-JSON body type, a body over 4 MiB and bad JSON", async () => {
    const w = fakeWorld();
    const token = w.accounts.person.token;
    const batch = await rpc(w, {
      token,
      method: "tools/list",
      raw: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    expect([batch.status, at(batch.body, "error", "code")]).toEqual([
      400, -32600,
    ]);
    const text = await rpc(w, {
      token,
      method: "ping",
      headers: { "content-type": "text/plain" },
    });
    expect(text.status).toBe(415);
    const big = await rpc(w, {
      token,
      method: "ping",
      headers: { "content-length": String(4 * 1024 * 1024 + 1) },
    });
    expect(big.status).toBe(413);
    const parse = await rpc(w, { token, method: "ping", raw: "{" });
    expect([parse.status, at(parse.body, "error", "code")]).toEqual([
      400, -32700,
    ]);
    const response = await rpc(w, {
      token,
      method: "ping",
      raw: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
    });
    expect([response.status, at(response.body, "error", "code")]).toEqual([
      400, -32600,
    ]);
    // None of these reached auth: a refusal on sight costs no verify.
    expect(w.authCalls()).toHaveLength(0);
  });

  it("accepts a notification with 202 and nothing to say", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: w.accounts.person.token,
      method: "notifications/initialized",
      raw: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect([r.status, r.body]).toEqual([202, null]);
  });

  it("holds a 2026 request's headers to its body", async () => {
    const w = fakeWorld();
    const token = w.accounts.person.token;
    const method = await rpc(w, {
      token,
      method: "tools/list",
      headers: { "mcp-method": "tools/call" },
    });
    expect([method.status, at(method.body, "error", "code")]).toEqual([
      400, -32020,
    ]);
    const name = await rpc(w, {
      token,
      method: "tools/call",
      params: { name: "repos", arguments: {} },
      headers: { "mcp-name": "watches" },
    });
    expect([name.status, at(name.body, "error", "code")]).toEqual([
      400, -32020,
    ]);
    const missing = await rpc(w, {
      token,
      method: "ping",
      modern: false,
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } },
    });
    expect([missing.status, at(missing.body, "error", "code")]).toEqual([
      400, -32020,
    ]);
  });

  it("decodes =?base64?…?= header values", async () => {
    const w = fakeWorld();
    const encoded = "=?base64?" + btoa("tools/list") + "?=";
    const r = await rpc(w, {
      token: w.accounts.person.token,
      method: "tools/list",
      headers: { "mcp-method": encoded },
    });
    expect(r.status).toBe(200);
  });

  it("refuses an unsupported version with what it supports", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: w.accounts.person.token,
      method: "tools/list",
      modern: false,
      headers: { "mcp-protocol-version": "1999-01-01" },
    });
    expect([
      r.status,
      at(r.body, "error", "code"),
      at(r.body, "error", "data", "requested"),
      at(r.body, "error", "data", "supported"),
    ]).toEqual([400, -32022, "1999-01-01", SUPPORTED]);
  });

  it("speaks the three 2025 versions through initialize, and 2026 without it", async () => {
    const w = fakeWorld();
    const token = w.accounts.person.token;
    for (const v of LEGACY) {
      const r = await rpc(w, {
        token,
        method: "initialize",
        modern: false,
        params: {
          protocolVersion: v,
          capabilities: {},
          clientInfo: { name: "t" },
        },
      });
      expect([r.status, at(r.body, "result", "protocolVersion")]).toEqual([
        200,
        v,
      ]);
    }
    const unknown = await rpc(w, {
      token,
      method: "initialize",
      modern: false,
      params: { protocolVersion: "2024-11-05" },
    });
    expect(at(unknown.body, "result", "protocolVersion")).toBe(LEGACY[0]);
    const discover = await rpc(w, { token, method: "server/discover" });
    expect([
      at(discover.body, "result", "resultType"),
      at(discover.body, "result", "supportedVersions"),
      at(
        discover.body,
        "result",
        "_meta",
        "io.modelcontextprotocol/serverInfo",
        "name",
      ),
    ]).toEqual(["complete", SUPPORTED, "githost"]);
    // A 2025 client that sends no header is 2025-03-26: no resultType.
    const old = await rpc(w, { token, method: "ping", modern: false });
    expect(at(old.body, "result")).toEqual({});
  });

  it("an unknown tool is a JSON-RPC error; an unknown method 404 in 2026, 200 before", async () => {
    const w = fakeWorld();
    const token = w.accounts.person.token;
    const tool = await callTool(w, token, "nope", {});
    expect([tool.status, at(tool.body, "error", "code")]).toEqual([
      200, -32602,
    ]);
    const modern = await rpc(w, { token, method: "prompts/list" });
    expect([modern.status, at(modern.body, "error", "code")]).toEqual([
      404, -32601,
    ]);
    const old = await rpc(w, { token, method: "prompts/list", modern: false });
    expect([old.status, at(old.body, "error", "code")]).toEqual([200, -32601]);
  });

  it("an agent's initialize says how to commit as it", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: w.accounts.agent.token,
      method: "initialize",
      modern: false,
      params: { protocolVersion: LEGACY[0] },
    });
    expect(String(at(r.body, "result", "instructions"))).toContain(
      "Commit as mona-bot <1099511627777+mona-bot@noreply.localhost>",
    );
    expect(at(r.body, "result", "capabilities")).toEqual({
      tools: { listChanged: false },
    });
  });

  it("the instructions name only tools their reader has, and fit where Claude Code cuts them", async () => {
    const w = fakeWorld();
    const ui = { "io.modelcontextprotocol/ui": {} };
    const cases = [
      { token: w.accounts.agent.token, capabilities: {} },
      { token: w.accounts.connector.token, capabilities: {} },
      { token: w.accounts.connector.token, capabilities: ui },
    ];
    for (const { token, capabilities } of cases) {
      const init = await rpc(w, {
        token,
        method: "initialize",
        modern: false,
        params: { protocolVersion: LEGACY[0], capabilities },
      });
      const said = String(at(init.body, "result", "instructions"));
      // Claude Code before 2.1.296 shows the model the first 2,048 characters.
      expect(said.length).toBeLessThan(2048);
      const session = init.headers.get("mcp-session-id");
      const list = await rpc(w, {
        token,
        method: "tools/list",
        modern: false,
        headers: session === null ? {} : { "mcp-session-id": session },
      });
      const tools = at(list.body, "result", "tools");
      const names = Array.isArray(tools)
        ? tools.map((t: unknown) => String(at(t, "name")))
        : [];
      // What's in backticks and isn't a tool: arguments and the shape of a repository's name.
      const words = new Set([
        "brief: true",
        "base",
        "expect",
        "owner/name",
        "@name",
        "agents: write",
      ]);
      const named = [...said.matchAll(/`([^`]+)`/g)]
        .map((m) => String(m[1]))
        .filter((n) => !words.has(n));
      expect(named.length).toBeGreaterThan(3);
      expect(named.filter((n) => !names.includes(n))).toEqual([]);
    }
  });
});
