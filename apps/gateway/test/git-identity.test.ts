// An account's git identity (src/accounts/git-identity.ts): `<id>+<login>@noreply.<host>`, what
// githost writes for it, what GET /api/me and the MCP server tell it, and that readers take it.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { gitIdentity, noreplyHost } from "../src/accounts/git-identity";
import { emailLogin } from "../src/pulls/people";
import { claimedLogin } from "../src/repo/record";

const ADMIN = { authorization: "Bearer test-admin" };

async function call<T>(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

describe("git identity", () => {
  it("is the login with <id>+<login>@noreply.<host>; a scoped agent's / is . in the email", () => {
    expect(gitIdentity({ login: "alice", id: 7 }, "git.example.com")).toEqual({
      name: "alice",
      email: "7+alice@noreply.git.example.com",
    });
    expect(gitIdentity({ login: "walt" }, "git.example.com").email).toBe(
      "walt@noreply.git.example.com",
    );
    expect(
      gitIdentity({ login: "acme/reviewer", id: 9 }, "git.example.com"),
    ).toEqual({
      name: "acme/reviewer",
      email: "9+acme.reviewer@noreply.git.example.com",
    });
  });

  it("is under PUBLIC_ORIGIN's hostname, or localhost without one", () => {
    expect(noreplyHost({ PUBLIC_ORIGIN: "https://Git.Example.com/" })).toBe(
      "git.example.com",
    );
    expect(noreplyHost({ PUBLIC_ORIGIN: "http://127.0.0.1:8787" })).toBe(
      "127.0.0.1",
    );
    expect(noreplyHost({ PUBLIC_ORIGIN: "" })).toBe("localhost");
    expect(noreplyHost({})).toBe("localhost");
  });

  it("is read back, beside GitHub's users.noreply form and the older ones", () => {
    const o = "https://git.example.com";
    expect(emailLogin("7+alice@noreply.git.example.com", o)).toEqual({
      login: "alice",
      id: 7,
    });
    expect(emailLogin("7+alice@users.noreply.git.example.com", o)).toEqual({
      login: "alice",
      id: 7,
    });
    expect(emailLogin("alice@githost", o)?.login).toBe("alice");
    expect(emailLogin("7+alice@noreply.elsewhere.example", o)).toBeUndefined();
    expect(claimedLogin("7+alice@noreply.git.example.com", o)).toBe("alice");
    expect(claimedLogin("alice@agents.invalid", o)).toBe("alice");
    // Without a configured origin, what githost writes then (localhost) is read.
    expect(claimedLogin("7+alice@noreply.localhost", undefined)).toBe("alice");
    expect(claimedLogin("alice@githost", undefined)).toBe("alice");
  });

  it("GET /api/me gives it, and an agent's MCP handshake says to commit as it", async () => {
    const made = await call<{ token: string }>(
      "POST",
      "/api/principals",
      { name: "gid-agent" },
      ADMIN,
    );
    expect(made.status).toBe(201);
    const auth = { authorization: `Bearer ${made.json.token}` };
    const me = await call<{ id: number; git: { name: string; email: string } }>(
      "GET",
      "/api/me",
      undefined,
      auth,
    );
    expect(me.json.git.name).toBe("gid-agent");
    expect(me.json.git.email).toMatch(
      new RegExp(`^${me.json.id}\\+gid-agent@noreply\\.`),
    );
    const init = await call<{ result: { instructions: string } }>(
      "POST",
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      { ...auth, accept: "application/json, text/event-stream" },
    );
    expect(init.status).toBe(200);
    expect(init.json.result.instructions).toContain(
      `Commit as gid-agent <${me.json.git.email}>`,
    );
  });
});
