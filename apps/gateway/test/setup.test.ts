// `pnpm selfhost`'s routes (src/setup/migrate.ts) and what an instance without the acceptance
// interface answers: both are doors that exist only when their secret is set.
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

const call = async (e: Partial<Env>, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
  const req = new Request(`http://h${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const r = await worker.fetch!(req as never, { ...(env as unknown as Env), ...e } as never, createExecutionContext());
  return { status: r.status, json: await r.json().catch(() => null) };
};

describe("/internal/setup/migrate", () => {
  const T = { SETUP_TOKEN: "setup-test-token" };
  it("answers only to SETUP_TOKEN, and doesn't exist without it", async () => {
    expect((await call({ SETUP_TOKEN: undefined }, "POST", "/internal/setup/migrate", { authorization: "Bearer x" })).status).toBe(404);
    expect((await call(T, "POST", "/internal/setup/migrate")).status).toBe(401);
    expect((await call(T, "POST", "/internal/setup/migrate", { authorization: "Bearer wrong" })).status).toBe(401);
    // Not an admin credential: the acceptance and admin APIs refuse it.
    expect((await call(T, "POST", "/acceptance/agents", { authorization: `Bearer ${T.SETUP_TOKEN}` }, { name: "x" })).status).toBe(401);
    expect((await call(T, "POST", "/api/users", { authorization: `Bearer ${T.SETUP_TOKEN}` }, { login: "x" })).status).toBeGreaterThanOrEqual(401);
  });
  it("runs every migrator, page by page, and says when it's done", async () => {
    const r = await call(T, "POST", "/internal/setup/migrate", { authorization: `Bearer ${T.SETUP_TOKEN}` }, { next: null });
    expect(r).toEqual({ status: 200, json: { migrated: expect.any(Object), next: null } });
    expect((await call(T, "GET", "/internal/setup/migrate", { authorization: `Bearer ${T.SETUP_TOKEN}` })).status).toBe(404);
  });
});

describe("acceptance interface", () => {
  it("is absent (404) without ACCEPTANCE_TOKEN, and refuses (401) a wrong token with it", async () => {
    for (const [m, p] of [["POST", "/acceptance/agents"], ["POST", "/acceptance/repos"], ["GET", "/acceptance/repos/x/log"]]) {
      expect((await call({ ACCEPTANCE_TOKEN: undefined }, m, p, { authorization: "Bearer test-admin" }, m === "POST" ? {} : undefined)).status, `${m} ${p}`).toBe(404);
      expect((await call({}, m, p, { authorization: "Bearer nope" }, m === "POST" ? {} : undefined)).status, `${m} ${p}`).toBe(401);
    }
  });
});
