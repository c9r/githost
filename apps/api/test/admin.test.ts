// An administrator's sign-in links (src/admin): the caller authenticated once at auth, then auth's
// `/service/signin/links` routes with S(api, admin) acting for the caller, where auth decides who's
// a site administrator. api refuses on sight what can't be one's own full credential.
import { describe, expect, it } from "vitest";
import {
  CHECKED,
  claimAt,
  fakeWorld,
  field,
  newToken,
  RECLAIM_STATE,
} from "./fakes.ts";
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
      acting: "on",
    });
    // The address's verify bucket was charged before auth's verify: the credential hadn't verified yet.
    expect(w.verify.keys).toEqual(["verify:anon:203.0.113.7"]);
    expect(w.anon.keys).toEqual([]);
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
    const w = fakeWorld({ verifyAllow: 0 });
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

  it("checks a fleet's new credentials apart from anonymous calls, and names the refusal when they're too many", async () => {
    // Forty agents of one owner behind one address, each new to this isolate: AnonLimiter's 60 a
    // minute doesn't bound them (sh-sysdog's break-it); VerifyLimiter does, at its own limit.
    const w = fakeWorld({ anonAllow: 0, verifyAllow: 1 });
    const first = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(first.status).toBe(201);
    const again = await call(w, "GET", "/api/v3/user", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("60");
    expect(String(field(again.body, "message"))).toMatch(
      /^Too many new credentials were checked from this address/,
    );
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

/** One entry of GET /api/admin/export/accounts, as the fake directory makes it. */
const row = (name: string, id: number, type: string) => ({
  name,
  id,
  type,
  revoked: false,
  createdAt: 1,
});

describe("an administrator's instance lists (GET /api/admin/repos, /export/accounts)", () => {
  it("answers a site administrator from the directory's primary, after auth says they are one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const repos = await call(w, "GET", "/api/admin/repos", { auth });
    expect(repos.status).toBe(200);
    expect(repos.body).toEqual([
      {
        name: "acceptance/pin",
        full_name: "acceptance/pin",
        id: 501,
        createdAt: 1,
      },
    ]);
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/service/credentials/verify"],
      ["GET", "/service/site-admin"],
      [expect.any(String), expect.any(String)],
    ]);
    expect(w.sent[2]?.to).toBe("directory");
    const site = w.sent[1];
    if (site === undefined) throw new Error("no call");
    expect(await claimAt(site, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });

    const accounts = await call(w, "GET", "/api/admin/export/accounts", {
      auth,
    });
    expect(accounts.status).toBe(200);
    // Owned agents by their "owner/name", from the directory's `agents` (`accounts` holds none),
    // in login order with everyone else: "-" sorts before "/". A retired agent is listed too.
    expect(accounts.body).toEqual([
      row("acceptance", 1, "Organization"),
      row("acceptance-agents", 2, "User"),
      row("acceptance-agents/r", 2 ** 40 + 2, "Bot"),
      row("acceptance-agents/w", 2 ** 40 + 1, "Bot"),
      row("acceptance/deployer", 2 ** 40 + 2049, "Bot"),
      row("mona", 101, "User"),
      row("mona/gone", 2 ** 40 + 1026, "Bot"),
      row("mona/scout", 2 ** 40 + 1025, "Bot"),
      row("octo-org", 3, "Organization"),
    ]);
  });

  it("links the next page when one is full, and resumes after it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const first = await call(w, "GET", "/api/admin/export/accounts?limit=2", {
      auth,
    });
    expect(first.status).toBe(200);
    expect(first.body).toHaveLength(2);
    expect(first.headers.get("link")).toBe(
      '</api/admin/export/accounts?limit=2&after=acceptance-agents>; rel="next"',
    );
    const rest = await call(
      w,
      "GET",
      "/api/admin/export/accounts?limit=7&after=acceptance-agents",
      { auth },
    );
    expect(rest.body).toEqual([
      row("acceptance-agents/r", 2 ** 40 + 2, "Bot"),
      row("acceptance-agents/w", 2 ** 40 + 1, "Bot"),
      row("acceptance/deployer", 2 ** 40 + 2049, "Bot"),
      row("mona", 101, "User"),
      row("mona/gone", 2 ** 40 + 1026, "Bot"),
      row("mona/scout", 2 ** 40 + 1025, "Bot"),
      row("octo-org", 3, "Organization"),
    ]);
    expect(rest.headers.get("link")).toBeNull();
    const repos = await call(w, "GET", "/api/admin/repos?limit=1", { auth });
    expect(repos.headers.get("link")).toBeNull();
    // A page's limit is a whole number, and its cursor the id a link names.
    expect(
      (await call(w, "GET", "/api/admin/repos?limit=x", { auth })).status,
    ).toBe(400);
    expect(
      (await call(w, "GET", "/api/admin/repos?after=acme", { auth })).status,
    ).toBe(400);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    for (const path of ["/api/admin/repos", "/api/admin/export/accounts"]) {
      expect((await call(w, "GET", path)).status).toBe(401);
      for (const who of ["person", "agent", "connector"] as const) {
        const r = await call(w, "GET", path, {
          auth: "Bearer " + w.accounts[who].token,
        });
        expect([who, r.status]).toEqual([who, 403]);
      }
    }
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
    expect(
      (
        await call(w, "DELETE", "/api/admin/repos", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });

  it("makes an empty private repository under any owner for a restore, on S(api, admin); no one else may", async () => {
    const w = fakeWorld();
    const make = async (who: "admin" | "person" | "agent", body: unknown) =>
      await call(w, "POST", "/api/admin/repos", {
        auth: "Bearer " + w.accounts[who].token,
        body,
      });
    const made = await make("admin", { owner: "mona", name: "notes" });
    expect(made).toMatchObject({
      status: 201,
      body: { name: "notes", full_name: "mona/notes" },
    });
    const [sent, ...more] = w.sent.filter((s) => s.to === "repo-service");
    if (sent === undefined) throw new Error("no create");
    expect(more).toEqual([]);
    expect(sent.body).toEqual({
      owner: { id: 101 },
      name: "notes",
      visibility: "private",
    });
    expect(await claimAt(sent, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    const before = w.sent.filter((s) => s.to === "repo-service").length;
    for (const [who, body, status] of [
      ["person", { owner: "mona", name: "notes" }, 403],
      ["agent", { owner: "mona", name: "notes" }, 403],
      ["admin", { owner: "nobody-here", name: "notes" }, 404],
      ["admin", { name: "notes" }, 400],
      ["admin", { owner: "mona", name: "notes", visibility: "public" }, 400],
    ] as const)
      expect([who, (await make(who, body)).status]).toEqual([who, status]);
    expect(w.sent.filter((s) => s.to === "repo-service")).toHaveLength(before);
  });

  it("makes <repository>.wiki in the repository it's the wiki of, on S(api, admin); no one else may, and never without it (program#395)", async () => {
    const w = fakeWorld();
    const make = async (
      who: "admin" | "person" | "agent",
      name: string,
      wiki: boolean | undefined = true,
    ) =>
      await call(w, "POST", "/api/admin/repos", {
        auth: "Bearer " + w.accounts[who].token,
        body: { owner: "acceptance", name, wiki },
      });
    expect(await make("admin", "pin.wiki")).toMatchObject({
      status: 201,
      body: { name: "pin.wiki", full_name: "acceptance/pin.wiki", id: 7777 },
    });
    const sent = w.sent.filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([["POST", "/wiki"]]);
    const [wiki] = sent;
    if (wiki === undefined) throw new Error("no call");
    expect(await claimAt(wiki, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    for (const [who, name, status] of [
      ["person", "pin.wiki", 403],
      ["agent", "pin.wiki", 403],
      ["admin", "not-here.wiki", 404],
    ] as const)
      expect([who, (await make(who, name)).status]).toEqual([who, status]);
    // Not said to be one: an ordinary repository named so before wikis never becomes pin's wiki.
    expect((await make("admin", "pin.wiki", false)).status).toBe(422);
    expect((await make("admin", "pin")).status).toBe(400);
    expect(w.sent.filter((s) => s.to === "repo")).toHaveLength(1);
    expect(w.sent.some((s) => s.to === "repo-service")).toBe(false);
  });
});

describe("an administrator's expiry of kept tips (POST /api/admin/repos/:repo/kept/expire)", () => {
  const EXPIRE = "/api/admin/repos/pin/kept/expire";

  it("asks repo with S(api, kept-expire) for the caller, once auth says they're a site administrator: 202 {before, kept}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", EXPIRE, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { before: "2026-01-02T03:04:05Z" },
    });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ before: "2026-01-02T03:04:05.000Z", kept: 2 });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/refs/kept/expire"],
    ]);
    const expire = w.sent[3];
    if (expire === undefined) throw new Error("no call");
    expect(expire.body).toEqual({ before: Date.parse("2026-01-02T03:04:05Z") });
    expect(await claimAt(expire, "repo")).toEqual({
      iss: "api",
      purpose: "kept-expire",
      acting: "for",
    });
  });

  it("takes now for no body, and never later than now", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const t0 = Date.now();
    await call(w, "POST", EXPIRE, { auth });
    await call(w, "POST", EXPIRE, {
      auth,
      body: { before: "2999-01-01T00:00:00Z" },
    });
    for (const s of w.sent.filter((x) => x.to === "repo")) {
      const before = field(s.body, "before");
      expect(typeof before).toBe("number");
      expect(Number(before)).toBeGreaterThanOrEqual(t0);
      expect(Number(before)).toBeLessThanOrEqual(Date.now());
    }
  });

  it("refuses a bad body, an unknown repository, and anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "POST", EXPIRE, { auth, body: { before: "soon" } }))
        .status,
    ).toBe(400);
    expect(
      (await call(w, "POST", "/api/admin/repos/nope/kept/expire", { auth }))
        .status,
    ).toBe(404);
    expect((await call(w, "POST", EXPIRE)).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "POST", EXPIRE, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "GET", EXPIRE, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's read of reclaim's state (GET /api/admin/repos/:repo/reclaim)", () => {
  const RECLAIM = "/api/admin/repos/pin/reclaim";

  it("asks repo with S(api, reclaim-state) for the caller, once auth says they're a site administrator: 200 with repo's state", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", RECLAIM, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(RECLAIM_STATE);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "GET", "/packs/reclaim"],
    ]);
    const read = w.sent[3];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "reclaim-state",
      acting: "for",
    });
  });

  it("refuses an unknown repository and anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/admin/repos/nope/reclaim", { auth })).status,
    ).toBe(404);
    expect((await call(w, "GET", RECLAIM)).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "GET", RECLAIM, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "PUT", RECLAIM, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's ask for reclaim's next scan (POST /api/admin/repos/:repo/reclaim)", () => {
  const RECLAIM = "/api/admin/repos/pin/reclaim";

  it("asks repo with S(api, reclaim-due) for the caller, once auth says they're a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", RECLAIM, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(202);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/packs/reclaim"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "reclaim-due",
      acting: "for",
    });
  });

  it("refuses anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", RECLAIM)).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "POST", RECLAIM, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's word to the update's guard (POST /api/admin/repos/:repo/reclaim/guard)", () => {
  const GUARD = "/api/admin/repos/pin/reclaim/guard";

  it("passes it to repo with S(api, reclaim-guard) for the caller, once auth says they're a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", GUARD, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { action: "put-back", pack: "r7/1700000000000-a.pack" },
    });
    expect(r.status).toBe(200);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/packs/guard"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(asked.body).toEqual({
      action: "put-back",
      pack: "r7/1700000000000-a.pack",
    });
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "reclaim-guard",
      acting: "for",
    });
  });

  it("refuses another word, and anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "POST", GUARD, { auth, body: { action: "drop" } })).status,
    ).toBe(400);
    expect(
      (await call(w, "POST", GUARD, { auth, body: { action: "put-back" } }))
        .status,
    ).toBe(400);
    expect(
      (await call(w, "POST", GUARD, { body: { action: "restart" } })).status,
    ).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "POST", GUARD, {
        auth: "Bearer " + w.accounts[who].token,
        body: { action: "restart" },
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "GET", GUARD, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's connectivity check (GET /api/admin/repos/:repo/check)", () => {
  const CHECK = "/api/admin/repos/pin/check";

  it("starts one without an id, and reads it with one, through S(api, check) for a site administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const started = await call(w, "GET", CHECK, { auth });
    expect(started.status).toBe(202);
    expect(started.body).toEqual({ id: "c-1", running: true });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/packs/check"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "check",
      acting: "for",
    });

    expect((await call(w, "GET", CHECK + "?id=c-1", { auth })).status).toBe(
      202,
    );
    const done = await call(w, "GET", CHECK + "?id=done", { auth });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ id: "done", ...CHECKED });
  });

  it("refuses anyone but a site administrator, and an id that isn't a check's, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", CHECK)).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "GET", CHECK, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    for (const id of ["", "a/b", "a.b", "x".repeat(65), "%2E%2E"])
      expect([
        id,
        (await call(w, "GET", CHECK + "?id=" + id, { auth })).status,
      ]).toEqual([id, 400]);
    expect(
      (await call(w, "GET", "/api/admin/repos/nope/check", { auth })).status,
    ).toBe(404);
    expect((await call(w, "POST", CHECK, { auth })).status).toBe(405);
    expect((await call(w, "HEAD", CHECK, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's restored grant (PUT /api/admin/repos/:r/grants/:login)", () => {
  const PIN = "/api/admin/repos/" + encodeURIComponent("acceptance/pin");
  const grant = { role: "writer", refs: ["main"], paths: ["docs"] };

  it("restores a person's and an agent's grant with no invitation, on the Tenant's restore route", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "PUT", PIN + "/grants/Acceptance-Agents", {
      auth,
      body: grant,
    });
    expect(person.status).toBe(200);
    expect(person.body).toEqual({
      name: "acceptance-agents",
      role: "writer",
      permission: "write",
      refs: ["refs/heads/main"],
      paths: ["docs"],
      restore: true,
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["directory", expect.any(String), expect.any(String)],
      ["tenant", "PUT", "/reach/restore/501/2"],
    ]);
    const restore = w.sent[4];
    if (restore === undefined) throw new Error("no call");
    expect(restore.name).toBe("t1");
    expect(restore.body).toEqual({
      role: "write",
      refs: ["refs/heads/main"],
      paths: ["docs"],
    });
    expect(await claimAt(restore, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });

    // An agent by `owner/name`; refs and paths absent are every one.
    const agent = await call(
      w,
      "PUT",
      PIN + "/grants/" + encodeURIComponent("acceptance-agents/w"),
      { auth, body: { role: "maintain" } },
    );
    expect(agent.body).toEqual({
      name: "acceptance-agents/w",
      role: "writer",
      permission: "maintain",
      refs: null,
      paths: null,
      restore: true,
    });
    expect(w.sent.at(-1)?.path).toBe(
      "/reach/restore/501/" + String(2 ** 40 + 1),
    );
  });

  it("shuts an agent out again with a null role, and no person", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const put = (who: string, body: object) =>
      call(w, "PUT", PIN + "/grants/" + encodeURIComponent(who), {
        auth,
        body,
      });
    expect(await put("acceptance-agents/w", { role: null })).toMatchObject({
      status: 200,
      body: { name: "acceptance-agents/w", role: null, restore: true },
    });
    expect(w.sent.at(-1)).toMatchObject({
      to: "tenant",
      path: "/reach/restore/501/" + String(2 ** 40 + 1),
      body: { role: null },
    });
    const sent = w.sent.filter((s) => s.to === "tenant").length;
    expect((await put("mona", { role: null })).status).toBe(400);
    expect(
      (await put("acceptance-agents/w", { role: null, refs: ["main"] })).status,
    ).toBe(400);
    expect(w.sent.filter((s) => s.to === "tenant")).toHaveLength(sent);
  });

  it("gives an agent's grant back with the first agent of its own tree as its giver, and no other", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const put = (who: string, body: object) =>
      call(w, "PUT", PIN + "/grants/" + encodeURIComponent(who), {
        auth,
        body,
      });
    // Its own tree: the agent itself, the first of a tree no agent made.
    expect(
      (
        await put("acceptance-agents/w", {
          role: "write",
          giverRoot: "acceptance-agents/w",
        })
      ).status,
    ).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({
      to: "tenant",
      path: "/reach/restore/501/" + String(2 ** 40 + 1),
      body: { role: "write", refs: null, paths: null, giverRoot: 2 ** 40 + 1 },
    });
    const sent = w.sent.filter((s) => s.to === "tenant").length;
    // Another tree's agent would make it count as that one: refused, and nothing written.
    expect(
      (
        await put("acceptance-agents/w", {
          role: "write",
          giverRoot: "acceptance-agents/r",
        })
      ).status,
    ).toBe(422);
    // No such agent, and a person's grant, which no agent's tree gives.
    expect(
      (
        await put("acceptance-agents/w", {
          role: "write",
          giverRoot: "acceptance-agents/nope",
        })
      ).status,
    ).toBe(422);
    expect(
      (await put("mona", { role: "write", giverRoot: "acceptance-agents/w" }))
        .status,
    ).toBe(422);
    expect(
      (
        await put("acceptance-agents/w", {
          role: null,
          giverRoot: "acceptance-agents/w",
        })
      ).status,
    ).toBe(400);
    expect(
      (await put("acceptance-agents/w", { role: "write", giverRoot: "w" }))
        .status,
    ).toBe(400);
    expect(w.sent.filter((s) => s.to === "tenant")).toHaveLength(sent);
  });

  it("refuses a field it would ignore, and grants nothing", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", PIN + "/grants/mona", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "write", ref_patterns: ["main"] },
    });
    expect(r.status).toBe(400);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("answers 404 for a name that doesn't parse, no such repository, an organization or no one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const put = async (path: string) =>
      (await call(w, "PUT", path, { auth, body: grant })).status;
    expect(await put("/api/admin/repos/pin/grants/mona")).toBe(404);
    expect(
      await put(
        "/api/admin/repos/" +
          encodeURIComponent("acceptance/nope") +
          "/grants/mona",
      ),
    ).toBe(404);
    expect(await put(PIN + "/grants/acceptance")).toBe(404);
    expect(await put(PIN + "/grants/nobody")).toBe(404);
    expect(
      await put(
        PIN + "/grants/" + encodeURIComponent("acceptance-agents/gone"),
      ),
    ).toBe(404);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("refuses a malformed grant (400) before reading anything", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      { role: "owner" },
      { role: "write", refs: [] },
      { role: "write", refs: "main" },
      { role: "write", paths: ["../x"] },
      ["write"],
    ]) {
      const r = await call(w, "PUT", PIN + "/grants/mona", { auth, body });
      expect([body, r.status]).toEqual([body, 400]);
    }
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    const path = PIN + "/grants/mona";
    expect((await call(w, "PUT", path, { body: grant })).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "PUT", path, {
        auth: "Bearer " + w.accounts[who].token,
        body: grant,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "directory" || s.to === "tenant")).toBe(
      false,
    );
    expect(
      (
        await call(w, "GET", path, {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});

describe("an administrator's point-in-time recovery (POST /api/admin/pitr)", () => {
  const PITR = "/api/admin/pitr";
  const AT = "2026-12-01T00:00:00Z";

  it("recovers a repository's object to a time, then ends its session, for a site administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "POST", PITR, {
      auth,
      body: { object: "repo", name: "Acceptance/Pin", at: AT },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      object: "repo",
      name: "acceptance/pin",
      bookmark: "at-" + String(Date.parse(AT)),
      undo: "undo-b",
    });
    expect(w.sent.map((s) => [s.to, s.name, s.method, s.path])).toEqual([
      ["auth", "", "POST", "/service/credentials/verify"],
      ["auth", "", "GET", "/service/site-admin"],
      ["directory", "", expect.any(String), expect.any(String)],
      ["repo", "r501", "POST", "/pitr"],
      ["repo", "r501", "POST", "/pitr/restart"],
    ]);
    const pitr = w.sent[3];
    if (pitr === undefined) throw new Error("no call");
    expect(pitr.body).toEqual({ at: Date.parse(AT) });
    expect(await claimAt(pitr, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("recovers an account's or an agent's object to a bookmark", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "POST", PITR, {
      auth,
      body: { object: "account", name: "mona", bookmark: "b" },
    });
    expect(person.body).toEqual({
      object: "account",
      name: "mona",
      bookmark: "b",
      undo: "undo-b",
    });
    const agent = await call(w, "POST", PITR, {
      auth,
      body: { object: "account", name: "acceptance-agents/w", bookmark: "b" },
    });
    expect(agent.status).toBe(200);
    const objects = w.sent
      .filter((s) => s.to === "account" && s.path.startsWith("/pitr"))
      .map((s) => [s.name, s.path]);
    expect(objects).toEqual([
      ["a101", "/pitr"],
      ["a101", "/pitr/restart"],
      ["a" + String(2 ** 40 + 1), "/pitr"],
      ["a" + String(2 ** 40 + 1), "/pitr/restart"],
    ]);
    const first = w.sent.find((s) => s.path === "/pitr");
    if (first === undefined) throw new Error("no call");
    expect(await claimAt(first, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a malformed ask (400) before reading anything, and no such name (404)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const status = async (body: unknown) =>
      (await call(w, "POST", PITR, { auth, body })).status;
    const registry = await call(w, "POST", PITR, {
      auth,
      body: { object: "registry", at: AT },
    });
    expect(registry.status).toBe(400);
    expect(JSON.stringify(registry.body)).toContain("time-travel");
    for (const body of [
      { object: "tenant", name: "mona", at: AT },
      { object: "repo", name: "acceptance/pin" },
      { object: "repo", name: "acceptance/pin", at: "yesterday" },
      { object: "repo", name: "acceptance/pin", bookmark: "" },
      { object: "repo", name: "pin", at: AT },
      { object: "repo", name: "a/" + "x".repeat(199), at: AT },
      { object: "account", name: "m".repeat(101), at: AT },
      ["repo"],
    ])
      expect([body, await status(body)]).toEqual([body, 400]);
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
    expect(
      await status({ object: "repo", name: "acceptance/nope", at: AT }),
    ).toBe(404);
    expect(await status({ object: "account", name: "nobody", at: AT })).toBe(
      404,
    );
    expect(w.sent.some((s) => s.path.startsWith("/pitr"))).toBe(false);
  });

  it("answers 422 with the storage's reason when it refuses the moment, and doesn't restart", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PITR, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { object: "repo", name: "acceptance/pin", bookmark: "gone" },
    });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("no such bookmark");
    expect(w.sent.some((s) => s.path === "/pitr/restart")).toBe(false);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    const body = { object: "repo", name: "acceptance/pin", at: AT };
    expect((await call(w, "POST", PITR, { body })).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "POST", PITR, {
        auth: "Bearer " + w.accounts[who].token,
        body,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "directory" || s.to === "repo")).toBe(
      false,
    );
    expect(
      (
        await call(w, "GET", PITR, {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});

describe("the sign-in settings (B-14..B-16)", () => {
  it("answers the settings with each invite's people by login; one nobody has here is null", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/signin", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      name: "githost",
      join: "invite",
      domains: [],
      verifiedEmail: true,
      invites: [
        {
          email: "used@example.com",
          invitedBy: "mona",
          createdAt: 1,
          usedBy: null,
          usedAt: 2,
        },
      ],
      providers: [],
    });
  });

  it("sets the policy and the name, and refuses a malformed policy before asking auth", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const policy = {
      join: "domains",
      domains: ["example.com"],
      verifiedEmail: false,
    };
    const set = await call(w, "PUT", "/api/admin/signin", {
      auth,
      body: policy,
    });
    expect({ status: set.status, body: set.body }).toEqual({
      status: 200,
      body: policy,
    });
    const named = await call(w, "PUT", "/api/admin/instance", {
      auth,
      body: { name: "Acme" },
    });
    expect(named.body).toEqual({ name: "Acme" });
    const before = w.sent.length;
    for (const bad of [
      { join: "anyone", domains: [], verifiedEmail: true },
      { join: "open", domains: "example.com", verifiedEmail: true },
      { join: "open", domains: [], verifiedEmail: "yes" },
    ])
      expect(
        (await call(w, "PUT", "/api/admin/signin", { auth, body: bad })).status,
      ).toBe(400);
    expect(w.sent.slice(before).map((s) => s.path)).not.toContain(
      "/service/signin/settings",
    );
  });

  it("leaves verifiedEmail as it is when the body leaves it out, as main did (B-14)", async () => {
    const w = fakeWorld();
    const set = await call(w, "PUT", "/api/admin/signin", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { join: "open", domains: [] },
    });
    expect(set.status).toBe(200);
    const sent = w.sent.find((s) => s.path === "/service/signin/settings");
    expect(sent?.body).toEqual({ join: "open", domains: [] });
  });

  it("restores an invite with its people resolved here, a login nobody has as 0 (B-15)", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/admin/signin/invites", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        email: "used@example.com",
        invitedBy: "mona",
        createdAt: 1000,
        usedBy: "gone",
        usedAt: 2000,
      },
    });
    expect(r.status).toBe(201);
    expect(w.sent.at(-1)?.body).toEqual({
      email: "used@example.com",
      restored: { invitedBy: 101, createdAt: 1000, usedBy: 0, usedAt: 2000 },
    });
    // A new invitation: just the email, the caller inviting now.
    await call(w, "POST", "/api/admin/signin/invites", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { email: "new@example.com" },
    });
    expect(w.sent.at(-1)?.body).toEqual({ email: "new@example.com" });
  });
});

describe("an administrator's restored sign-in identity (POST /api/admin/accounts/:login/identities)", () => {
  const PATH = "/api/admin/accounts/mona/identities";
  const IDENTITY = {
    provider: "github",
    issuer: "https://github.com",
    subject: "583231",
    email: " Mona@Example.com ",
    createdAt: 1_700_000_000_000,
    lastUsedAt: 1_700_000_100_000,
  };

  it("checks the body, then asks auth to link it acting for the caller: 201 linked", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
      body: IDENTITY,
    });
    expect([r.status, r.body]).toEqual([
      201,
      { provider: "github", subject: "583231", status: "linked" },
    ]);
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/service/credentials/verify"],
      ["POST", "/service/signin/accounts/mona/identities"],
    ]);
    const sent = w.sent[1];
    if (sent === undefined) throw new Error("no call");
    expect(sent.body).toEqual({ ...IDENTITY, email: "mona@example.com" });
    expect(await claimAt(sent, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("answers 200 already for an identity that's theirs, 404 for no person, 409 for another's", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const again = await call(w, "POST", PATH, {
      auth,
      body: { ...IDENTITY, subject: "again" },
    });
    expect([again.status, field(again.body, "status")]).toEqual([
      200,
      "already",
    ]);
    const nobody = await call(
      w,
      "POST",
      "/api/admin/accounts/nobody/identities",
      { auth, body: IDENTITY },
    );
    expect(nobody.status).toBe(404);
    const taken = await call(w, "POST", PATH, {
      auth,
      body: { ...IDENTITY, subject: "taken" },
    });
    expect(taken.status).toBe(409);
  });

  it("is for site administrators only: auth's 403 for a person, 403 on sight for an agent or a connector, 401 for none", async () => {
    const w = fakeWorld();
    const person = await call(w, "POST", PATH, {
      auth: "Bearer " + w.accounts.person.token,
      body: IDENTITY,
    });
    expect([person.status, person.body]).toEqual([
      403,
      { message: "Must be a site administrator" },
    ]);
    const before = w.sent.length;
    for (const who of ["agent", "connector"] as const) {
      const r = await call(w, "POST", PATH, {
        auth: "Bearer " + w.accounts[who].token,
        body: IDENTITY,
      });
      expect(r.status, who).toBe(403);
    }
    expect(
      w.sent
        .slice(before)
        .every((s) => s.path === "/service/credentials/verify"),
    ).toBe(true);
    const none = await call(w, "POST", PATH, { body: IDENTITY });
    expect(none.status).toBe(401);
  });

  it("answers 400 for a malformed identity without asking auth", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      { ...IDENTITY, provider: "myspace" },
      { ...IDENTITY, issuer: "" },
      { ...IDENTITY, subject: "x".repeat(256) },
      { ...IDENTITY, email: "nobody" },
      { ...IDENTITY, createdAt: -1 },
      { ...IDENTITY, lastUsedAt: 1.5 },
    ]) {
      const r = await call(w, "POST", PATH, { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      w.sent.some((s) => s.path.startsWith("/service/signin/accounts")),
    ).toBe(false);
  });

  it("answers 405 for another method", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(405);
  });
});

describe("organizations with no owner who can act", () => {
  const LIST = "/api/admin/orgs/without-owner";
  const ALONE = "/api/admin/accounts/mona/owns-alone";

  it("lists them, and what one person's revoke would leave, asking a few that haven't told their owners first", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LIST, { auth })).body).toEqual({
      organizations: [{ id: 501, login: "acceptance" }],
      next: null,
      complete: false,
    });
    expect(
      w.sent.filter((s) => s.to === "tenant").map((s) => [s.name, s.path]),
    ).toEqual([["t501", "/reach/owners/tell"]]);
    expect((await call(w, "GET", ALONE, { auth })).body).toEqual({
      organizations: [{ id: 501, login: "acceptance" }],
      more: false,
      complete: false,
    });
  });

  it("answers though an organization can't be asked", async () => {
    const w = fakeWorld({
      tenant: () => ({ status: 503, body: { message: "busy" } }),
    });
    const r = await call(w, "GET", LIST, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ complete: false });
  });

  it("is for site administrators only, and refuses what names no page or person", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent", "connector"] as const)
      for (const path of [LIST, ALONE])
        expect(
          (
            await call(w, "GET", path, {
              auth: "Bearer " + w.accounts[who].token,
            })
          ).status,
        ).toBe(403);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LIST + "?cursor=mona", { auth })).status).toBe(
      400,
    );
    expect(
      (await call(w, "GET", "/api/admin/accounts/nobody/owns-alone", { auth }))
        .status,
    ).toBe(404);
    expect((await call(w, "POST", LIST, { auth })).status).toBe(405);
  });
});

describe("an administrator's revoke of an account (DELETE /api/principals/:name/token)", () => {
  it("asks auth whether the caller administers, finds the account, then its Account's POST /revoke on the caller's seal, and answers what it leaves without an owner", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "DELETE", "/api/principals/Mona/token", {
      auth,
    });
    expect(person.status).toBe(200);
    expect(person.body).toEqual({
      login: "Mona",
      organizations_without_owner: [],
      more: false,
      complete: true,
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["account", "POST", "/revoke"],
    ]);
    expect(w.sent[3]?.name).toBe("a101");

    // An agent by `owner%2Fname`.
    const agent = await call(
      w,
      "DELETE",
      "/api/principals/" + encodeURIComponent("acceptance-agents/w") + "/token",
      { auth },
    );
    expect(agent.status).toBe(200);
    expect(w.sent.at(-1)?.name).toBe("a" + String(2 ** 40 + 1));
  });

  it("answers 404 for no such account, without asking any Account", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const name of ["nobody", "acceptance-agents%2Fgone", "a%2Fb%2Fc"]) {
      const r = await call(w, "DELETE", "/api/principals/" + name + "/token", {
        auth,
      });
      expect(r.status, name).toBe(404);
    }
    expect(w.sent.some((s) => s.path === "/revoke")).toBe(false);
  });

  it("is for site administrators only: 403 for a person, an agent or a connector, 401 for none, never reaching the Account", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "DELETE", "/api/principals/mona/token", {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(r.status, who).toBe(403);
    }
    const none = await call(w, "DELETE", "/api/principals/mona/token", {});
    expect(none.status).toBe(401);
    expect(w.sent.some((s) => s.path === "/revoke")).toBe(false);
  });

  it("answers 405 for another method, 404 for another path", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/principals/mona/token", { auth })).status,
    ).toBe(405);
    expect(
      (await call(w, "DELETE", "/api/principals/mona", { auth })).status,
    ).toBe(404);
  });
});

describe("an administrator's restored agent grant (PUT /api/admin/accounts/:login/grant)", () => {
  const W =
    "/api/admin/accounts/" +
    encodeURIComponent("acceptance-agents/w") +
    "/grant";
  const GRANT = {
    permissions: { contents: "write", issues: "read" },
    repositories: ["Acceptance/Pin"],
    refs: ["main"],
    paths: ["docs/"],
    expires_at: "2099-01-01T00:00:00.000Z",
  };

  it("resolves its repositories here, then the agent's Account sets it with S(api, admin)", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", W, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { grant: GRANT },
    });
    expect([r.status, r.body]).toEqual([
      200,
      {
        login: "acceptance-agents/w",
        grant: {
          permissions: { contents: "write", issues: "read" },
          repositories: ["acceptance/pin"],
          refs: ["refs/heads/main"],
          paths: ["docs/"],
          expires_at: "2099-01-01T00:00:00.000Z",
          make_repositories: false,
          models: null,
          max_effort: null,
        },
        chosen: null,
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["directory", expect.any(String), expect.any(String)],
      ["account", "PUT", "/grant"],
    ]);
    const set = w.sent[4];
    if (set === undefined) throw new Error("no call");
    expect(set.name).toBe("a" + String(2 ** 40 + 1));
    expect(set.body).toEqual({
      grant: {
        scopes: { contents: "write", issues: "read" },
        repos: [501],
        refs: ["refs/heads/main"],
        paths: ["docs/"],
        expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
        makesRepos: false,
      },
      version: null,
      chosen: null,
    });
    expect(await claimAt(set, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  /** What the Account was sent as `chosen`, and what the answer said of it. */
  const restoreChosen = async (agent: string, chosen: unknown) => {
    const w = fakeWorld();
    const r = await call(
      w,
      "PUT",
      "/api/admin/accounts/" + encodeURIComponent(agent) + "/grant",
      {
        auth: "Bearer " + w.accounts.admin.token,
        body: { grant: { permissions: {}, repositories: "all" }, chosen },
      },
    );
    const set = w.sent.find((s) => s.to === "account" && s.method === "PUT");
    return {
      status: r.status,
      answered: field(r.body, "chosen"),
      sent: set === undefined ? undefined : field(set.body, "chosen"),
      directory: w.sent.filter((s) => s.to === "directory").length,
      trees: w.sent.filter((s) => s.path === "/tree").length,
    };
  };
  const KEPT = {
    permissions: { contents: "read" },
    repositories: ["acceptance/pin"],
    // A kept choice's end may have passed since.
    expires_at: "2001-01-01T00:00:00.000Z",
  };
  const KEPT_AUTH = {
    scopes: { contents: "read" },
    repos: [501],
    refs: null,
    paths: null,
    expiresAt: Date.parse("2001-01-01T00:00:00.000Z"),
    makesRepos: false,
  };
  const AT = "2026-12-01T00:00:00.000Z";

  it("puts back a person's choice with it: by its chooser, a person in its chain, by id; its repositories resolved", async () => {
    expect(
      await restoreChosen("acceptance-agents/w", {
        by: "Mona",
        at: AT,
        grant: KEPT,
      }),
    ).toEqual({
      status: 200,
      answered: { by: "mona", at: AT },
      sent: { by: 101, at: Date.parse(AT), grant: KEPT_AUTH },
      // The chooser with the agent, the repositories in one batch, and its chain once.
      directory: 2,
      trees: 1,
    });
  });

  it("gives a choice whose chooser is gone to the agent's owner if a person, else the administrator restoring it", async () => {
    // A null `by` (gone before the backup) on a person's agent: the owner.
    expect(
      await restoreChosen("acceptance-agents/w", {
        by: null,
        at: AT,
        grant: KEPT,
      }),
    ).toMatchObject({
      status: 200,
      answered: { by: "acceptance-agents", at: AT },
      sent: { by: 2 },
    });
    // A login that's no person here (an organization) on an organization's agent: the administrator.
    expect(
      await restoreChosen("acceptance/deployer", {
        by: "octo-org",
        at: AT,
        grant: KEPT,
      }),
    ).toMatchObject({
      status: 200,
      answered: { by: "mona" },
      sent: { by: 101 },
    });
    // A person by that login who is neither its owner nor in its chain (another instance's, or a name
    // taken again) has no standing over it: the administrator, for an organization's agent.
    expect(
      await restoreChosen("acceptance/deployer", {
        by: "acceptance-agents",
        at: AT,
        grant: KEPT,
      }),
    ).toMatchObject({
      status: 200,
      answered: { by: "mona" },
      sent: { by: 101 },
      trees: 1,
    });
    // A login that's no account at all: the owner, never no ceiling, and no chain to read.
    expect(
      await restoreChosen("acceptance-agents/w", {
        by: "nobody",
        at: AT,
        grant: KEPT,
      }),
    ).toMatchObject({
      status: 200,
      sent: { by: 2, grant: KEPT_AUTH },
      trees: 0,
    });
  });

  it("refuses a malformed choice (422) and sends the Account nothing", async () => {
    for (const chosen of [
      "mona",
      { by: "mona", at: AT },
      { by: "mona", at: "2999-01-01T00:00:00.000Z", grant: KEPT },
      { by: "mona", at: "yesterday", grant: KEPT },
      { by: "acceptance-agents/w", at: AT, grant: KEPT },
      { by: 101, at: AT, grant: KEPT },
      { by: "mona", at: AT, grant: KEPT, why: "x" },
      {
        by: "mona",
        at: AT,
        grant: { ...KEPT, repositories: ["acceptance/gone"] },
      },
    ])
      expect(
        await restoreChosen("acceptance-agents/w", chosen),
        JSON.stringify(chosen),
      ).toMatchObject({ status: 422, sent: undefined });
  });

  it("takes repositories all with no repository lookup", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", W, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { grant: { permissions: {}, repositories: "all" } },
    });
    expect(r.status).toBe(200);
    expect(w.sent.filter((s) => s.to === "directory")).toHaveLength(1);
  });

  it("answers the Account's 409 for a grant set already, 404 for no such agent, 422 for none or a repository not here", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = encodeURIComponent("acceptance-agents/r");
    expect(
      (
        await call(w, "PUT", "/api/admin/accounts/" + r + "/grant", {
          auth,
          body: { grant: GRANT },
        })
      ).status,
    ).toBe(409);
    for (const login of ["mona", encodeURIComponent("acceptance-agents/gone")])
      expect(
        (
          await call(w, "PUT", "/api/admin/accounts/" + login + "/grant", {
            auth,
            body: { grant: GRANT },
          })
        ).status,
        login,
      ).toBe(404);
    for (const body of [
      {},
      { grant: null },
      { grant: { permissions: "all" } },
      { grant: { permissions: { contents: "admin" } } },
      { grant: { permissions: {}, repositories: ["nope"] } },
      { grant: { permissions: {}, refs: [] } },
      { grant: { permissions: {}, paths: ["../x"] } },
      { grant: { permissions: {}, expires_at: "2000-01-01" } },
      { grant: { ...GRANT, repositories: ["acceptance/gone"] } },
      { grant: { ...GRANT, ref_patterns: ["main"] } },
    ])
      expect(
        (await call(w, "PUT", W, { auth, body })).status,
        JSON.stringify(body),
      ).toBe(422);
  });

  it("is for site administrators on a full credential: 403 for a person, an agent or a fine-grained token", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "PUT", W, {
        auth: "Bearer " + w.accounts[who].token,
        body: { grant: GRANT },
      });
      expect(r.status, who).toBe(403);
    }
    expect(w.sent.some((s) => s.path === "/grant")).toBe(false);
  });
});

describe("an account as a backup carries it (B-17..B-20)", () => {
  it("reads a person whole: profile, rate caps and sign-in identities", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      login: "mona",
      id: 101,
      type: "User",
      name: "Mona",
      bio: "octo",
      siteAdmin: true,
      revoked: false,
      createdAt: 1,
      baseRole: null,
      owner: null,
      rateLimit: {
        core: 9000,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
      identities: [
        {
          provider: "github",
          issuer: "https://github.com",
          subject: "583231",
          email: null,
          createdAt: 1,
          lastUsedAt: 2,
        },
      ],
    });
  });

  it("reads an agent with its owner, creator and grant by repository name, a repository gone left out", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona%2Fscout", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      login: "mona/scout",
      type: "Bot",
      owner: "mona",
      creator: "mona",
      grant: {
        permissions: { contents: "write" },
        repositories: ["acceptance/pin"],
      },
      // The ceiling mona chose, by her login, in the grant's own names (#105).
      chosen: {
        by: "mona",
        at: "2026-12-16T09:00:00.000Z",
        grant: {
          permissions: { contents: "read" },
          repositories: ["acceptance/pin"],
          refs: null,
          paths: null,
          expires_at: "2027-01-01T00:00:00.000Z",
          make_repositories: false,
        },
      },
    });
    // What the export carries, its restore takes as it is, the choice with it.
    const { grant, chosen } = r.body as { grant: unknown; chosen: unknown };
    const back = await call(
      w,
      "PUT",
      "/api/admin/accounts/" +
        encodeURIComponent("acceptance-agents/w") +
        "/grant",
      { auth: "Bearer " + w.accounts.admin.token, body: { grant, chosen } },
    );
    expect([back.status, back.body]).toEqual([
      200,
      {
        login: "acceptance-agents/w",
        grant,
        chosen: { by: "mona", at: "2026-12-16T09:00:00.000Z" },
      },
    ]);
  });

  it("refuses someone not an administrator: 403, and 404 on the plan routes as GitHub's admin routes", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "GET", "/api/admin/accounts/mona", { auth })).status,
    ).toBe(403);
    expect(
      (await call(w, "GET", "/api/v3/admin/accounts/mona/plan", { auth }))
        .status,
    ).toBe(404);
    expect(
      (
        await call(w, "PATCH", "/api/v3/admin/users/mona/rate_limit", {
          auth,
          body: { rate_limit: null },
        })
      ).status,
    ).toBe(403);
    expect(w.sent.map((x) => x.path)).not.toContain("/rate");
  });

  it("is 404 for no such account", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/nobody", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(404);
  });

  it("reads and raises one account's caps, saying who changed each and why; 404 to anyone else", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const got = await call(w, "GET", "/api/v3/admin/accounts/mona/caps", {
      auth,
    });
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      account: "mona",
      caps: {
        agents: { limit: 500, default: 500, changed: null },
        repositories: { limit: 1_000, default: 1_000, changed: null },
      },
      changes: [],
    });
    const set = await call(w, "PUT", "/api/v3/admin/accounts/mona/caps", {
      auth,
      body: { agents: 2_000, tokens: null, reason: "runs a program" },
    });
    expect(set.status).toBe(200);
    expect(w.sent.at(-1)?.body).toEqual({
      caps: { agents: 2_000, tokens: null },
      reason: "runs a program",
    });
    expect(set.body).toMatchObject({
      caps: {
        agents: {
          limit: 2_000,
          default: 500,
          changed: {
            cap: "agents",
            limit: 2_000,
            by: "ada",
            reason: "runs a program",
            at: "2026-12-15T00:00:00.000Z",
          },
        },
      },
    });
    // A cap misspelled is refused here, before auth is asked.
    const before = w.sent.length;
    const typo = await call(w, "PUT", "/api/v3/admin/accounts/mona/caps", {
      auth,
      body: { agent: 2_000 },
    });
    expect(typo.status).toBe(422);
    expect(w.sent.slice(before).map((x) => x.path)).not.toContain("/caps");
    const person = "Bearer " + w.accounts.person.token;
    expect(
      (
        await call(w, "PUT", "/api/v3/admin/accounts/mona/caps", {
          auth: person,
          body: { agents: 2_000 },
        })
      ).status,
    ).toBe(404);
  });

  it("reads and sets a plan; a restored one is an administrator's, keeping its reason and time", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const got = await call(w, "GET", "/api/v3/admin/accounts/mona/plan", {
      auth,
    });
    expect(got.body).toMatchObject({
      account: "mona",
      plan: { name: "team", label: "Team" },
      storage: { used_bytes: 1024 },
      assignment: {
        plan: "team",
        source: "stripe",
        reason: "bought",
        changed_at: "1970-01-01T00:00:00.000Z",
      },
    });
    const set = await call(w, "PUT", "/api/v3/admin/accounts/mona/plan", {
      auth,
      body: {
        plan: "team",
        source: "stripe",
        reason: "bought",
        changed_at: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(set.body).toEqual({ account: "mona", plan: "team" });
    expect(w.sent.at(-1)?.body).toEqual({
      plan: "team",
      source: "admin",
      reason: "bought",
      at: Date.parse("2026-01-01T00:00:00.000Z"),
    });
  });

  it("reads and sets how much runs at once for an account, jobs and sessions apart", async () => {
    const w = fakeWorld();
    const PLACES = "/api/v3/admin/accounts/mona/places";
    const auth = "Bearer " + w.accounts.admin.token;
    const asked = () => w.sent.filter((s) => s.path === "/places");
    const got = await call(w, "GET", PLACES, { auth });
    expect(got.body).toEqual({
      account: "mona",
      jobs: { places: 20, taken: 3, waiting: 1 },
      sessions: { places: 20, taken: 0, waiting: 0 },
    });
    const read = asked()[0];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "places",
      acting: "for",
    });
    const set = await call(w, "PUT", PLACES, {
      auth,
      body: { jobs: 100, sessions: null },
    });
    expect(set.status).toBe(200);
    expect(asked().map((s) => [s.method, s.body])).toEqual([
      ["GET", null],
      ["PUT", { kind: "job", places: 100 }],
      ["PUT", { kind: "session", places: null }],
    ]);
    // Neither is set when one is wrong.
    for (const body of [
      {},
      { jobs: 100, sessions: -1 },
      { jobs: 10_001 },
      { jobs: "100" },
    ])
      expect([
        body,
        (await call(w, "PUT", PLACES, { auth, body })).status,
      ]).toEqual([body, 422]);
    for (const who of ["person", "agent"] as const) {
      const other = "Bearer " + w.accounts[who].token;
      expect((await call(w, "GET", PLACES, { auth: other })).status).toBe(404);
    }
    expect(asked()).toHaveLength(3);
  });

  it("sets rate caps, and refuses a malformed one before asking", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "PATCH", "/api/v3/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { core: 10 } },
    });
    expect(r.body).toEqual({
      login: "mona",
      rate_limit: {
        core: 10,
        graphql: null,
        writes_per_minute: null,
        writes_per_hour: null,
      },
    });
    // Main's names (docs/api/rate-limits.md) reach auth; the backup's camelCase does too.
    const lifted = await call(
      w,
      "PATCH",
      "/api/v3/admin/users/mona/rate_limit",
      {
        auth,
        body: {
          rate_limit: { writes_per_minute: 1000, writes_per_hour: 5000 },
        },
      },
    );
    expect(lifted.status).toBe(200);
    expect(w.sent.at(-1)?.body).toEqual({
      caps: {
        core: null,
        graphql: null,
        writesPerMinute: 1000,
        writesPerHour: 5000,
      },
    });
    const restored = await call(
      w,
      "PATCH",
      "/api/v3/admin/users/mona/rate_limit",
      {
        auth,
        body: { rate_limit: { writesPerHour: 700 } },
      },
    );
    expect(restored.status).toBe(200);
    expect(w.sent.at(-1)?.body).toEqual({
      caps: {
        core: null,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: 700,
      },
    });
    // A misspelled cap is refused, never the default without a word.
    const typo = await call(w, "PATCH", "/api/v3/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { writes_per_min: 1000 } },
    });
    expect(typo.status).toBe(422);
    const bad = await call(w, "PATCH", "/api/v3/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { core: -1 } },
    });
    expect(bad.status).toBe(422);
  });
});

describe("GET /api/instance", () => {
  it("answers main's shape on a stranger's claim, charging the address, never reading a credential", async () => {
    for (const path of ["/api/instance", "/api/signin"]) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        name: "Acme",
        join: "invite",
        providers: [{ id: "github", name: "GitHub" }],
        claim: false,
        plans: null,
        version: null,
      });
      // The credential isn't verified: the sign-in info is the same for everyone.
      expect(w.sent.map((s) => [s.method, s.path])).toEqual([
        ["GET", "/service/signin/info"],
      ]);
      const info = w.sent[0];
      if (info === undefined) throw new Error("no call");
      expect(await claimAt(info, "auth")).toEqual({
        iss: "api",
        purpose: "sign-in",
        acting: "anonymous",
      });
      expect(w.anon.keys).toHaveLength(1);
      expect(w.subrequests()).toBe(2);
    }
  });

  it("answers the commit the instance was deployed from as version, with no call for it", async () => {
    const w = fakeWorld({
      version: {
        id: "0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
        tag: "3ab1d77fd34f",
      },
    });
    const r = await call(w, "GET", "/api/instance");
    expect(r.status).toBe(200);
    expect((r.body as { version: unknown }).version).toBe("3ab1d77fd34f");
    expect(w.subrequests()).toBe(2);
  });

  it("refuses a write", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/instance");
    expect(r.status).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

describe("how much reached someone (GET /api/v3/admin/users/:login/notification-stats)", () => {
  const STATS = "/api/v3/admin/users/mona/notification-stats";
  const HOUR = Date.UTC(2026, 11, 13, 10);
  const inbox = (s: { path: string }) =>
    s.path.startsWith("/stats")
      ? {
          status: 200,
          body: {
            hours: [
              {
                hour: HOUR,
                delivered: 3,
                pushed: 4,
                pushes: 1,
                taken: 0,
                takes: 0,
                nil: 2,
                fold: 1,
              },
            ],
          },
        }
      : undefined;

  it("reads the principal's Inbox with S(api, notification-stats) for a site administrator, in main's shape", async () => {
    const w = fakeWorld({ inbox });
    const r = await call(w, "GET", STATS + "?hours=2", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      login: "mona",
      hours: [
        {
          hour: "2026-12-13T10:00:00.000Z",
          deliveries: { inbox: 3, push: 1 },
          lines: { inbox: 3, push: 4 },
          nil: 2,
          fold: 1,
        },
      ],
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["inbox", "GET", "/stats?hours=2"],
    ]);
    const read = w.sent[3];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "notification-stats",
      acting: "for",
    });
  });

  it("asks for a day when hours isn't given, and 422 for another hours before asking the Inbox", async () => {
    const w = fakeWorld({ inbox });
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", STATS, { auth })).status).toBe(200);
    expect(w.sent.at(-1)?.path).toBe("/stats?hours=24");
    const before = w.sent.filter((s) => s.to === "inbox").length;
    for (const hours of ["0", "169", "1.5", "x"]) {
      const r = await call(w, "GET", STATS + "?hours=" + hours, { auth });
      expect([hours, r.status]).toEqual([hours, 422]);
    }
    expect(w.sent.filter((s) => s.to === "inbox")).toHaveLength(before);
  });

  it("refuses an unknown login and anyone but a site administrator, before asking the Inbox", async () => {
    const w = fakeWorld({ inbox });
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (
        await call(w, "GET", "/api/v3/admin/users/nobody/notification-stats", {
          auth,
        })
      ).status,
    ).toBe(404);
    expect((await call(w, "GET", STATS)).status).toBe(401);
    for (const who of ["person", "agent", "connector"] as const) {
      const r = await call(w, "GET", STATS, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "POST", STATS, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "inbox")).toBe(false);
  });
});
