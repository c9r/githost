// `pnpm selfhost`'s routes (src/setup/migrate.ts) and what an instance without the acceptance
// interface answers: both are doors that exist only when their secret is set.
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

/** Env overrides for one request: a key set to undefined unsets that binding. */
type Overrides = { [K in keyof Env]?: Env[K] | undefined };

const call = async (
  e: Overrides,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
) => {
  const req = new Request(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const r = await worker.fetch!(
    req as never,
    { ...(env as unknown as Env), ...e } as never,
    createExecutionContext(),
  );
  return { status: r.status, json: await r.json().catch(() => null) };
};

describe("/-/setup/migrate", () => {
  const token = (expires: number) => `${expires}.${"ab".repeat(32)}`;
  const T = { SETUP_TOKEN: token(Date.now() + 30 * 60_000) };
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  it("answers only to an unexpired SETUP_TOKEN, and 404 to everything else", async () => {
    expect(
      (
        await call(
          { SETUP_TOKEN: undefined },
          "POST",
          "/-/setup/migrate",
          auth("x"),
        )
      ).status,
    ).toBe(404);
    expect((await call(T, "POST", "/-/setup/migrate")).status).toBe(404);
    expect(
      (await call(T, "POST", "/-/setup/migrate", auth("wrong"))).status,
    ).toBe(404);
    const expired = { SETUP_TOKEN: token(Date.now() - 1) };
    expect(
      (
        await call(
          expired,
          "POST",
          "/-/setup/migrate",
          auth(expired.SETUP_TOKEN),
        )
      ).status,
      "expired",
    ).toBe(404);
    // Not an admin credential: the acceptance and admin APIs refuse it.
    expect(
      (
        await call(T, "POST", "/acceptance/agents", auth(T.SETUP_TOKEN), {
          name: "x",
        })
      ).status,
    ).toBe(401);
    expect(
      (await call(T, "POST", "/api/users", auth(T.SETUP_TOKEN), { login: "x" }))
        .status,
    ).toBeGreaterThanOrEqual(401);
    // Not under /internal, which stays one boundary: SETUP_TOKEN opens nothing there.
    expect(
      (await call(T, "POST", "/internal/setup/migrate", auth(T.SETUP_TOKEN)))
        .status,
    ).not.toBe(200);
  });
  it("is the D1 sync: repeated, it reaches pending 0", async () => {
    let r = await call(T, "POST", "/-/setup/migrate", auth(T.SETUP_TOKEN));
    for (
      let i = 0;
      r.status === 200 && (r.json as { pending: number }).pending > 0 && i < 20;
      i++
    )
      r = await call(T, "POST", "/-/setup/migrate", auth(T.SETUP_TOKEN));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ pending: 0, accounts: { pending: 0 } });
    expect(r.json).not.toHaveProperty("index"); // the Index went in v0.2.0
    expect(
      (await call(T, "GET", "/-/setup/migrate", auth(T.SETUP_TOKEN))).status,
    ).toBe(404);
  });
});

describe("acceptance interface", () => {
  it("is absent (404) without ACCEPTANCE_TOKEN, and refuses (401) a wrong token with it", async () => {
    const routes: readonly (readonly [string, string])[] = [
      ["POST", "/acceptance/agents"],
      ["POST", "/acceptance/repos"],
      ["GET", "/acceptance/repos/x/log"],
    ];
    for (const [m, p] of routes) {
      expect(
        (
          await call(
            { ACCEPTANCE_TOKEN: undefined },
            m,
            p,
            { authorization: "Bearer test-admin" },
            m === "POST" ? {} : undefined,
          )
        ).status,
        `${m} ${p}`,
      ).toBe(404);
      expect(
        (
          await call(
            {},
            m,
            p,
            { authorization: "Bearer nope" },
            m === "POST" ? {} : undefined,
          )
        ).status,
        `${m} ${p}`,
      ).toBe(401);
    }
  });
});
