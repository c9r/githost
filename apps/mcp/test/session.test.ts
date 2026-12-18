// SessionDomain (design/mcp.md, "SessionDomain"): opened at a connector's initialize (an agent gets
// none), read by each request that names it, 404 to a principal who didn't open it, and deleted by
// its alarm once idle for 30 days. Through mcp's service and directly through its client.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serviceClaim } from "../src/claims/service-claims.ts";
import * as SessionClient from "../src/session/session-client.ts";
import type { SessionDomain } from "../src/session/session-domain.ts";
import * as SessionSql from "../src/session/session-sql.ts";
import * as Session from "../src/session/session.ts";
import { AGENT, PERSON, fakeWorld, sealFor } from "./fakes.ts";
import { at, rpc } from "./rpc.ts";

/** A 2025 connector client's initialize: its session id, if it got one. */
async function initialize(
  world: ReturnType<typeof fakeWorld>,
  token: string,
  clientInfo: Readonly<Record<string, unknown>>,
  capabilities: Readonly<Record<string, unknown>> = {},
): Promise<string | null> {
  const r = await rpc(world, {
    token,
    method: "initialize",
    modern: false,
    params: { protocolVersion: "2025-06-18", clientInfo, capabilities },
  });
  expect(r.status).toBe(200);
  return r.headers.get("mcp-session-id");
}

/** mcp's own claim for a session, on a seal for `principal`. */
async function accessFor(
  principal: typeof PERSON,
): Promise<Session.DomainAccess> {
  const seal = await sealFor(principal, ["mcp"]);
  return {
    SessionDomain: env.SessionDomain,
    token: await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee: "mcp",
        purpose: "session",
        acting: { kind: "on", seal },
        rid: "test",
      },
      Date.now(),
    ),
  };
}

describe("a session through mcp", () => {
  it("opens one for a connector at initialize, and none for an agent", async () => {
    const w = fakeWorld();
    const id = await initialize(w, w.accounts.connector.token, {
      name: "claude-ai",
    });
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(
      await initialize(w, w.accounts.agent.token, { name: "claude-code" }),
    ).toBeNull();
    const stub = env.SessionDomain.getByName(String(id));
    const row = await runInDurableObject(stub, (o: SessionDomain) =>
      SessionSql.select(o.ctx.storage.sql),
    );
    expect(row).toMatchObject({
      sessionId: id,
      principalId: PERSON.id,
      kind: "connector",
      clientName: "claude-ai",
      drawsViews: true,
    });
  });

  it("serves the views to a session whose client draws them, and not otherwise", async () => {
    const w = fakeWorld();
    const token = w.accounts.connector.token;
    const draws = await initialize(
      w,
      token,
      { name: "x" },
      { "io.modelcontextprotocol/ui": {} },
    );
    const plain = await initialize(w, token, { name: "x" });
    const list = async (sessionId: string | null) =>
      await rpc(w, {
        token,
        method: "resources/list",
        modern: false,
        ...(sessionId === null ? {} : { sessionId }),
      });
    const listed = await list(draws);
    expect(at(listed.body, "result", "resources", 0, "uri")).toBe(
      "ui://githost/open",
    );
    expect(at(listed.body, "result", "resources", 0, "mimeType")).toBe(
      "text/html;profile=mcp-app",
    );
    expect(at((await list(plain)).body, "error", "code")).toBe(-32601);
    const read = await rpc(w, {
      token,
      method: "resources/read",
      modern: false,
      sessionId: String(draws),
      params: { uri: "ui://githost/open" },
    });
    expect(String(at(read.body, "result", "contents", 0, "text"))).toMatch(
      /^<!doctype html>/,
    );
    expect(at(read.body, "result", "contents", 0, "_meta")).toEqual({
      ui: {
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false,
      },
    });
  });

  it("answers 404 for a session another principal opened, or none at all", async () => {
    const w = fakeWorld();
    const id = await initialize(w, w.accounts.connector.token, { name: "x" });
    const mine = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: String(id),
    });
    expect(mine.status).toBe(200);
    const theirs = await rpc(w, {
      token: w.accounts.agent.token,
      method: "ping",
      sessionId: String(id),
    });
    expect(theirs.status).toBe(404);
    const none = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: Session.newSessionId(),
    });
    expect(none.status).toBe(404);
    const malformed = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: "not-a-session",
    });
    expect(malformed.status).toBe(404);
  });
});

describe("SessionDomain", () => {
  it("opens once, reads for its principal only, and takes mcp's session claims only", async () => {
    const ref = { sessionId: Session.newSessionId() };
    const access = await accessFor(PERSON);
    const opened = await SessionClient.open(access, ref, {
      clientName: "c",
      drawsViews: false,
    });
    expect(opened).toMatchObject({ principalId: PERSON.id, kind: "user" });
    await expect(
      SessionClient.open(access, ref, { clientName: "c", drawsViews: false }),
    ).rejects.toMatchObject({ status: 409, type: "constructed" });
    expect(await SessionClient.seen(access, ref)).toMatchObject(ref);
    await expect(
      SessionClient.seen(await accessFor(AGENT), ref),
    ).rejects.toMatchObject({
      status: 404,
      type: "session-not-found",
    });
    // A seal alone, with no service claim around it, is refused.
    await expect(
      SessionClient.seen(
        {
          SessionDomain: env.SessionDomain,
          token: await sealFor(PERSON, ["mcp"]),
        },
        ref,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("a session nobody opened answers 404 and builds no schema", async () => {
    const ref = { sessionId: Session.newSessionId() };
    await expect(
      SessionClient.seen(await accessFor(PERSON), ref),
    ).rejects.toMatchObject({ status: 404, type: "session-not-found" });
    const left = await runInDurableObject(
      env.SessionDomain.getByName(ref.sessionId),
      (o: SessionDomain) =>
        o.ctx.storage.sql
          .exec<{ readonly n: number }>(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("holds a view's binding until it expires", async () => {
    const ref = { sessionId: Session.newSessionId() };
    const access = await accessFor(PERSON);
    await SessionClient.open(access, ref, {
      clientName: "c",
      drawsViews: true,
    });
    const now = Date.now();
    await SessionClient.putBinding(
      access,
      { ...ref, bindingId: "b1" },
      {
        use: "view-mark-seen",
        payload: '{"thing":"x"}',
        expiresAt: now + 60_000,
      },
    );
    expect(
      await SessionClient.binding(access, { ...ref, bindingId: "b1" }),
    ).toMatchObject({
      use: "view-mark-seen",
      payload: '{"thing":"x"}',
    });
    await SessionClient.putBinding(
      access,
      { ...ref, bindingId: "b2" },
      { use: "view-mark-seen", payload: "{}", expiresAt: now - 1 },
    );
    await expect(
      SessionClient.binding(access, { ...ref, bindingId: "b2" }),
    ).rejects.toMatchObject({ status: 404, type: "binding-not-found" });
  });

  it("its alarm sweeps expired bindings, then deletes the session 30 days after it was last seen", async () => {
    const ref = { sessionId: Session.newSessionId() };
    const access = await accessFor(PERSON);
    await SessionClient.open(access, ref, {
      clientName: "c",
      drawsViews: false,
    });
    const stub = env.SessionDomain.getByName(ref.sessionId);
    const armed = await runInDurableObject(stub, (o: SessionDomain) =>
      o.ctx.storage.getAlarm(),
    );
    expect(armed).not.toBeNull();
    await SessionClient.putBinding(
      access,
      { ...ref, bindingId: "old" },
      { use: "view-mark-seen", payload: "{}", expiresAt: Date.now() - 1 },
    );
    // Not idle yet: the alarm sweeps the expired binding and keeps the session.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const left = await runInDurableObject(stub, (o: SessionDomain) => ({
      session: SessionSql.select(o.ctx.storage.sql),
      bindings: o.ctx.storage.sql
        .exec<{ readonly n: number }>("SELECT COUNT(*) AS n FROM view_binding")
        .one().n,
    }));
    expect(left.session).toBeDefined();
    expect(left.bindings).toBe(0);
    // Idle for 30 days: the alarm deletes it whole.
    await runInDurableObject(stub, async (o: SessionDomain) => {
      o.ctx.storage.sql.exec(
        "UPDATE session SET last_seen = ?",
        Date.now() - Session.SESSION_IDLE_MS - 1,
      );
      await o.ctx.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const gone = await runInDurableObject(stub, (o: SessionDomain) =>
      SessionSql.select(o.ctx.storage.sql),
    );
    expect(gone).toBeUndefined();
    await expect(SessionClient.seen(access, ref)).rejects.toMatchObject({
      status: 404,
    });
  });
});
