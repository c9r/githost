// An agent's browser session from the API's side (docs/api/runners.md): the one-time URL its session's
// token asks for, and the page cookie the API never reads. The API takes a bearer only, so a request
// that carries only the cookie is a stranger's, and no verify is spent on it.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";
import { SESSION, sessionAccount } from "./session-fakes.ts";

const world = () => fakeWorld({ account: sessionAccount });
const COOKIE =
  "__Host-githost_session=ghw_" + "w".repeat(43) + ".1.1099511628801";

describe("POST /api/v3/user/sessions/:session_id/web-session", () => {
  it("asks auth for the caller's own session's code, and answers the URL that uses it", async () => {
    const w = world();
    const r = await call(
      w,
      "POST",
      `/api/v3/user/sessions/${SESSION}/web-session`,
      {
        auth: "Bearer " + w.accounts.agent.token,
        body: { next: "/mona/kiosk" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const url: unknown = Reflect.get(Object(r.body), "url");
    expect(String(url)).toMatch(
      /\/signin\/session\?code=ghb_c+\.1\.1099511628801$/,
    );
    expect(Reflect.get(Object(r.body), "expires_at")).toBe(
      "2026-12-16T22:01:00.000Z",
    );
    expect(w.sent.find((s) => s.path === "/browser/code")?.body).toEqual({
      session: SESSION,
      next: "/mona/kiosk",
    });
  });

  it("refuses a stranger, and a next that isn't text, before asking auth", async () => {
    const w = world();
    const anon = await call(
      w,
      "POST",
      `/api/v3/user/sessions/${SESSION}/web-session`,
      { body: {} },
    );
    expect(anon.status).toBe(401);
    const bad = await call(
      w,
      "POST",
      `/api/v3/user/sessions/${SESSION}/web-session`,
      { auth: "Bearer " + w.accounts.agent.token, body: { next: 7 } },
    );
    expect(bad.status).toBe(422);
    expect(w.sent.filter((s) => s.path === "/browser/code")).toEqual([]);
  });
});

describe("POST /api/v3/user/web-session", () => {
  it("asks auth for a code for the caller themselves, next defaulting to the home page", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/web-session", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const url: unknown = Reflect.get(Object(r.body), "url");
    expect(String(url)).toMatch(
      /\/signin\/session\?code=ghb_c+\.1\.1099511628801$/,
    );
    // No session: auth reads that as the person's own link, and judges the token there.
    expect(w.sent.find((s) => s.path === "/browser/code")?.body).toEqual({
      next: "/",
    });
  });

  it("refuses a stranger before asking auth", async () => {
    const w = world();
    const anon = await call(w, "POST", "/api/v3/user/web-session", {
      body: {},
    });
    expect(anon.status).toBe(401);
    expect(w.sent.filter((s) => s.path === "/browser/code")).toEqual([]);
  });
});

describe("the page cookie at the API", () => {
  it("isn't read: a request with only the cookie is a stranger's, and nothing verifies it", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/user", {
      headers: { cookie: COOKIE },
    });
    expect(r.status).toBe(401);
    // Nothing went to auth: no verify, no account touched.
    expect(w.sent.filter((s) => s.to === "account" || s.to === "auth")).toEqual(
      [],
    );
    // The same request with the agent's bearer does reach auth: the line above isn't vacuous.
    const asAgent = world();
    await call(asAgent, "GET", "/api/v3/user", {
      auth: "Bearer " + asAgent.accounts.agent.token,
    });
    expect(
      asAgent.sent.filter((s) => s.to === "account" || s.to === "auth").length,
    ).toBeGreaterThan(0);
  });
});
