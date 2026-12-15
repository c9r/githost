// An agent's session token (gha_…; program projects/runner/notebooks/server.md): the session's
// runner mints it for an hour; it acts as the agent, in that session, on the API and /mcp; it
// stays valid while the session stops (so the agent can push its work) and is refused (401) once
// the session has ended or the hour is up. It can't make or rotate tokens: they'd outlive it.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin } from "../src/env";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type J = Record<string, unknown>;
type H = Record<string, string>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: H = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : null) as J,
  };
}
async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(
    300,
  );
  return r.json;
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));
const take = async (runner: H) =>
  (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner)).job as J;
const ack = (runner: H, job: J) =>
  ok("POST", `/api/runner/jobs/${String(job.id)}/ack`, { ok: true }, runner);

/** A person, their agent, their runner, and the agent's session, running. */
async function running(p: string) {
  const person = await user(p);
  // The person's agent: `<person>/<person>-agent` (scoped agents).
  const agent = `${p}/${p}-agent`;
  await ok("POST", "/api/v3/user/agents", { login: agent }, person);
  const r = await ok("POST", "/api/v3/user/runners", { name: "box" }, person);
  const runner = as(String(r.token));
  const s = await ok(
    "POST",
    `/api/v3/users/${agent}/sessions`,
    { runner: r.id },
    person,
  );
  await ack(runner, await take(runner));
  return { person, agent, runner, session: String(s.id) };
}

const mint = (runner: H, session: string) =>
  call("POST", `/api/runner/sessions/${session}/token`, {}, runner);

const mcpList = (token: string) =>
  call(
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { ...as(token), accept: "application/json, text/event-stream" },
  );

describe("session tokens", () => {
  it("the runner mints an hour's token that acts as the agent, in its session", async () => {
    const { agent, runner, session } = await running("st-maya");
    const before = Math.floor(Date.now() / 1000);
    const m = await mint(runner, session);
    expect(m.status).toBe(200);
    const token = String(m.json.token);
    expect(token).toMatch(new RegExp(`^gha_[A-Za-z0-9_-]{43}${agent}$`));
    expect(Number(m.json.expires_at)).toBeGreaterThanOrEqual(before + 3600);
    expect(Number(m.json.expires_at)).toBeLessThanOrEqual(before + 3601 + 60);
    expect(await ok("GET", "/api/me", undefined, as(token))).toMatchObject({
      login: agent,
      session,
    });
    expect(
      (await call("GET", "/api/v3/user", undefined, as(token))).status,
    ).toBe(200);
    expect((await mcpList(token)).status).toBe(200);
    // It can't make a token, or rotate the agent's: they'd outlive the session.
    expect(
      (await call("POST", "/api/v3/user/tokens", { name: "x" }, as(token)))
        .status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          `/api/principals/${encodeURIComponent(agent)}/token`,
          undefined,
          as(token),
        )
      ).status,
    ).toBe(403);
  });

  it("stays valid while the session stops, and is refused once it has ended", async () => {
    const { person, agent, runner, session } = await running("st-ines");
    const token = String((await mint(runner, session)).json.token);
    await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${session}/stop`,
      undefined,
      person,
    );
    // Stopping: the agent can still push its work.
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      200,
    );
    expect((await mint(runner, session)).status).toBe(200);
    await ack(runner, await take(runner));
    // Ended: 401 on the API and /mcp, and no new token.
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      401,
    );
    expect(
      (await call("GET", "/api/v3/user", undefined, as(token))).status,
    ).toBe(401);
    expect((await mcpList(token)).status).toBe(401);
    expect(await mint(runner, session)).toMatchObject({ status: 409 });
  });

  it("a renew ends the old session's tokens; the hour ends any", async () => {
    const { person, agent, runner, session } = await running("st-olek");
    const old = String((await mint(runner, session)).json.token);
    const fresh = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${session}/renew`,
      {},
      person,
    );
    await ack(runner, await take(runner));
    expect((await call("GET", "/api/me", undefined, as(old))).status).toBe(401);
    const token = String((await mint(runner, String(fresh.id))).json.token);
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      200,
    );
    // The hour is up.
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        state.storage.sql.exec(
          "UPDATE session_tokens SET expires_at = ?",
          Date.now() - 1,
        );
      },
    );
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      401,
    );
  });

  it("a retired agent's stopping session keeps its token for one last hour, then nothing", async () => {
    const { person, agent, runner, session } = await running("st-ret");
    expect(
      (await call("POST", `/api/v3/users/${agent}/retire`, undefined, person))
        .status,
    ).toBe(202);
    // Within the hour: a token to push its work home.
    const m = await mint(runner, session);
    expect(m.status).toBe(200);
    const token = String(m.json.token);
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      200,
    );
    // The hour is past (its runner never acked): no token, and the last one is refused.
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        state.storage.sql.exec(
          "UPDATE account SET retired_at = ?",
          Date.now() - 3600_000 - 1,
        );
      },
    );
    expect(await mint(runner, session)).toMatchObject({ status: 409 });
    expect((await call("GET", "/api/me", undefined, as(token))).status).toBe(
      401,
    );
  });

  it("a revoked agent's runner mints nothing", async () => {
    const { agent, runner, session } = await running("st-rev");
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        state.storage.sql.exec("UPDATE account SET revoked_at = ?", Date.now());
      },
    );
    expect(await mint(runner, session)).toMatchObject({ status: 409 });
  });

  it("only the session's runner mints, and only for a session it holds", async () => {
    const { runner, session } = await running("st-pia");
    const other = await running("st-quinn");
    expect((await mint(other.runner, session)).status).toBe(404);
    expect((await mint(runner, "0".repeat(20))).status).toBe(404);
    // A person's token isn't a runner's.
    expect(
      (
        await call(
          "POST",
          `/api/runner/sessions/${session}/token`,
          {},
          other.person,
        )
      ).status,
    ).toBe(401);
  });
});
