// An administrator's sign-in links (src/admin): the caller authenticated once at auth, then auth's
// `/service/signin/links` routes with S(api, admin) acting for the caller, where auth decides who's
// a site administrator. api refuses on sight what can't be one's own full credential.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, newToken } from "./fakes.ts";
import { call } from "./http.ts";

const LINKS = "/api/admin/signin/links";

describe("POST /api/admin/signin/links", () => {
  it("verifies the caller, then asks auth for the link acting for them: 201 {login, url, expiresAt}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot", hours: 2 },
    });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      login: "hubot",
      url: "http://localhost:7800/signin/link?code=c0de",
      expiresAt: "2026-12-15T00:00:00.000Z",
    });
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/service/credentials/verify"],
      ["POST", "/service/signin/links"],
    ]);
    const link = w.sent[1];
    if (link === undefined) throw new Error("no call");
    expect(link.body).toEqual({ login: "hubot", hours: 2 });
    expect(await claimAt(link, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    // The address's verify bucket was charged before auth's verify: the credential hadn't verified yet.
    expect(w.anon.keys).toEqual(["verify:anon:203.0.113.7"]);
  });

  it("asks for a day's link when hours isn't given", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(201);
    expect(w.sent[1]?.body).toEqual({ login: "hubot", hours: 24 });
  });

  it("a second request with the same credential uses the cached seal: no verify, its own bucket, the account charged", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    await call(w, "POST", LINKS, { auth, body: { login: "hubot" } });
    const before = w.sent.length;
    const r = await call(w, "POST", LINKS, { auth, body: { login: "hubot" } });
    expect(r.status).toBe(201);
    expect(w.sent.slice(before).map((s) => s.path)).toEqual([
      "/rate/charge",
      "/service/signin/links",
    ]);
    expect(w.credentials.keys).toHaveLength(1);
  });

  it("answers auth's 403 for a person who isn't a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.person.token,
      body: { login: "hubot" },
    });
    expect([r.status, r.body]).toEqual([
      403,
      { message: "Must be a site administrator" },
    ]);
  });

  it("refuses an agent or a connector with 403 before asking auth's administrators' route", async () => {
    const w = fakeWorld();
    for (const who of ["agent", "connector"] as const) {
      const r = await call(w, "POST", LINKS, {
        auth: "Bearer " + w.accounts[who].token,
        body: { login: "hubot" },
      });
      expect(r.status, who).toBe(403);
    }
    expect(w.sent.every((s) => s.path === "/service/credentials/verify")).toBe(
      true,
    );
  });

  it("answers 401 for no credential and for one auth refuses", async () => {
    const w = fakeWorld();
    const none = await call(w, "POST", LINKS, { body: { login: "hubot" } });
    expect(none.status).toBe(401);
    expect(w.sent).toHaveLength(0);
    const bad = await call(w, "POST", LINKS, {
      auth: "Bearer " + newToken("p", 999),
      body: { login: "hubot" },
    });
    expect(bad.status).toBe(401);
    expect(w.sent.map((s) => s.path)).toEqual(["/service/credentials/verify"]);
  });

  it("sheds a caller whose address is over its limit before asking auth: 429", async () => {
    const w = fakeWorld({ anonAllow: 0 });
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect(w.sent).toHaveLength(0);
  });

  it("verifies a fresh credential from an address anonymous requests have drained", async () => {
    // git's anonymous probes share the limiter: they've spent the address's anonymous bucket.
    const w = fakeWorld({ anonAllow: 1 });
    await w.anon.limit({ key: "anon:203.0.113.7" });
    expect((await w.anon.limit({ key: "anon:203.0.113.7" })).success).toBe(
      false,
    );
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(201);
    expect(w.sent.map((s) => s.path)[0]).toBe("/service/credentials/verify");
  });

  it("answers 400 for a bad body or hours, without asking for a link", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      { login: 7 },
      { login: "hubot", hours: 0 },
      { login: "hubot", hours: 1.5 },
      { login: "hubot", hours: 169 },
    ]) {
      const r = await call(w, "POST", LINKS, { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(w.sent.some((s) => s.path === "/service/signin/links")).toBe(false);
  });

  it("passes auth's 404 for a login no person signs in as", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "nobody" },
    });
    expect(r.status).toBe(404);
  });
});

describe("DELETE /api/admin/signin/links/<login>", () => {
  it("revokes the link at auth acting for the caller: 204", async () => {
    const w = fakeWorld();
    const r = await call(w, "DELETE", LINKS + "/hubot", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect([r.status, r.body]).toEqual([204, null]);
    const del = w.sent[1];
    if (del === undefined) throw new Error("no call");
    expect([del.method, del.path]).toEqual([
      "DELETE",
      "/service/signin/links/hubot",
    ]);
    expect(await claimAt(del, "auth")).toMatchObject({ acting: "for" });
  });

  it("passes auth's 404 when the person has no link", async () => {
    const w = fakeWorld();
    const r = await call(w, "DELETE", LINKS + "/nobody", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(404);
  });

  it("answers 405 for other methods and 404 for other paths", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LINKS, { auth })).status).toBe(405);
    expect((await call(w, "POST", LINKS + "/hubot", { auth })).status).toBe(
      405,
    );
    expect((await call(w, "DELETE", LINKS + "/a/b", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "GET", "/api/admin/other", { auth })).status).toBe(
      404,
    );
    expect(w.sent).toHaveLength(0);
  });
});
