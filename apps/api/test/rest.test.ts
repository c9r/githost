// REST v3 through api: the caller, the seal on the Domain call, and what only api adds (paging
// parameters, Link, ETag and 304, 301). What each read answers is @githost/rest's, tested there.
import { describe, expect, it, vi } from "vitest";
import {
  notModified,
  pageQueryOf,
  pageResponse,
} from "../src/rest/rest-http.ts";
import { expirationOf } from "../src/rest/credential-http.ts";
import { forStranger } from "../src/rest/strangers.ts";
import {
  REPO_VIEW,
  REVOKED_MESSAGE,
  REVOKED_TOKEN,
  SCOUT_ID,
  fakeWorld,
  field,
} from "./fakes.ts";
import { ORIGIN, call } from "./http.ts";

describe("GET /api/v3/repos/:owner/:repo", () => {
  it("refuses an Authorization header it can't read 401, never as a stranger; reads GitHub's `token` scheme and Basic's password", async () => {
    const w = fakeWorld();
    for (const header of [
      "Basic !!!",
      "Basic " + btoa("mona"),
      "Basic " + btoa("mona:"),
      "Bearer",
      "Bearer ",
      "Digest x",
      "",
    ]) {
      const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
        headers: { authorization: header },
      });
      expect([header, r.status]).toEqual([header, 401]);
      expect(r.body).toMatchObject({ message: "Bad credentials" });
    }
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const token = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      headers: { authorization: "token " + w.accounts.person.token },
    });
    expect(token.status).toBe(200);
    // HTTP Basic with the token as its password, as `curl -u login:token` sends it.
    const basic = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      headers: {
        authorization: "Basic " + btoa("anyone:" + w.accounts.person.token),
      },
    });
    expect(basic.status).toBe(200);
    expect(
      w.sent
        .filter((s) => s.to === "repo")
        .map((s) => s.authorization !== null),
    ).toEqual([true, true]);
  });

  it("takes a session cookie alone for no one: it shares the origin that sets it", async () => {
    const w = fakeWorld();
    const cookie = "githost_session=" + w.accounts.person.token;
    const me = await call(w, "GET", "/api/v3/user", { headers: { cookie } });
    expect(me.status).toBe(401);
    expect(me.headers.get("x-content-type-options")).toBe("nosniff");
    const read = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      headers: { cookie },
    });
    expect(read.status).toBe(200);
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.map((s) => s.authorization)).toEqual([null]);
  });

  it("names the media type param the caller asked for, as GitHub's X-GitHub-Media-Type does", async () => {
    const w = fakeWorld();
    for (const [accept, want] of [
      ["application/vnd.github+json", "github.v3; format=json"],
      ["application/vnd.github.v3+json", "github.v3; format=json"],
      [
        "application/vnd.github.html+json",
        "github.v3; param=html; format=json",
      ],
      [
        "application/vnd.github.v3.full+json",
        "github.v3; param=full; format=json",
      ],
      [
        "application/vnd.github.mercy-preview+json",
        "github.mercy-preview; format=json",
      ],
    ] as const) {
      const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
        headers: { accept },
      });
      expect(r.headers.get("x-github-media-type"), accept).toBe(want);
    }
  });

  it("answers a stranger, charged to its address, with the repository and its ETag", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin");
    expect(r.status).toBe(200);
    expect(r.headers.get("etag")).toBe('"' + REPO_VIEW.repo.version + '"');
    expect(r.headers.get("x-github-media-type")).toBe("github.v3; format=json");
    expect(r.body).toMatchObject({
      id: 501,
      name: "pin",
      full_name: "acceptance/pin",
    });
    expect(w.anon.keys).toHaveLength(1);
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(
      repo.map((s) => [s.name, s.method, s.path, s.authorization]),
    ).toEqual([["r501", "GET", "/", null]]);
  });

  it("answers 304 for If-None-Match naming its ETag", async () => {
    const w = fakeWorld();
    const first = await call(w, "GET", "/api/v3/repos/acceptance/pin");
    const etag = first.headers.get("etag") ?? "";
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      headers: { "if-none-match": etag },
    });
    expect([r.status, r.body, r.headers.get("etag")]).toEqual([
      304,
      null,
      etag,
    ]);
  });

  it("calls the Domain on the caller's seal", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    const [repo] = w.sent.filter((s) => s.to === "repo");
    expect(repo?.authorization).toMatch(/^Bearer \S+$/);
    // Charged before auth was asked: to the address's verify bucket, or the credential's own.
    expect(w.credentials.keys.length + w.verify.keys.length).toBeGreaterThan(0);
  });

  it("reads GitHub's `token` scheme (gh's) and Basic's password as a bearer", async () => {
    const w = fakeWorld();
    const token = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "token " + w.accounts.person.token,
    });
    expect(token.status).toBe(200);
    const [repo] = w.sent.filter((s) => s.to === "repo");
    expect(repo?.authorization).toMatch(/^Bearer \S+$/);
    const refused = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "token ghp_nobody",
    });
    expect(refused.status).toBe(401);
    const basic = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Basic " + btoa("person:" + w.accounts.person.token),
    });
    expect(basic.status).toBe(200);
    expect(w.sent.filter((s) => s.to === "repo").at(-1)?.authorization).toMatch(
      /^Bearer \S+$/,
    );
  });

  it("refuses a bad credential 401, before any Domain", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer ghp_nobody",
    });
    expect(r.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("answers 404 for a repository the directory doesn't name", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/none");
    expect(r.status).toBe(404);
  });

  it("takes GET, PATCH and DELETE, and nothing else under /api/v3 answers", async () => {
    const w = fakeWorld();
    expect((await call(w, "PUT", "/api/v3/repos/acceptance/pin")).status).toBe(
      405,
    );
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "DELETE", "/api/v3/repos/acceptance/pin", { auth }))
        .status,
    ).toBe(204);
    expect(
      (await call(w, "PATCH", "/api/v3/repos/acceptance/pin")).status,
    ).toBe(401);
    expect((await call(w, "GET", "/api/v3/nothing/here")).status).toBe(404);
  });
});

describe("GET /api/v3/repositories/:id", () => {
  it("answers the repository by id with its ETag; 404 for an id that isn't a number", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repositories/501");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: 501, full_name: "acceptance/pin" });
    expect(r.headers.get("etag")).toBe('"' + REPO_VIEW.repo.version + '"');
    expect((await call(w, "GET", "/api/v3/repositories/x1")).status).toBe(404);
  });
});

describe("POST /api/v3/repos/:owner/:repo/pulls", () => {
  it("opens the pull on the caller's seal: 201 with GitHub's pull request and its Location", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      auth: "Bearer " + w.accounts.person.token,
      body: { title: "Trim the footer", head: "trim-footer", base: "main" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ number: 5, state: "open" });
    expect(r.headers.get("location")).toBe(
      ORIGIN + "/api/v3/repos/acceptance/pin/pulls/5",
    );
    const [open] = w.sent.filter((s) => s.to === "repo");
    expect([open?.name, open?.method, open?.path]).toEqual([
      "r501",
      "POST",
      "/pulls",
    ]);
    expect(open?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("refuses a stranger 401 and a body that isn't JSON 400, before any Domain", async () => {
    const w = fakeWorld();
    const anon = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      body: { title: "t", head: "a", base: "main" },
    });
    expect(anon.status).toBe(401);
    const bad = await call(w, "POST", "/api/v3/repos/acceptance/pin/pulls", {
      auth: "Bearer " + w.accounts.person.token,
      raw: "not json",
    });
    expect(bad.status).toBe(400);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });
});

describe("REST's HTTP", () => {
  const url = (q: string) => new URL(ORIGIN + "/api/v3/user/repos" + q);

  it("reads cursor, per_page and page, and a cursor over a page number", () => {
    expect(pageQueryOf(url("?per_page=5&cursor=abc"))).toEqual({
      cursor: "abc",
      limit: 5,
    });
    expect(pageQueryOf(url("?page=3&per_page=500"))).toEqual({
      limit: 100,
      page: 3,
    });
    expect(pageQueryOf(url("?page=3&cursor=abc"))).toEqual({
      cursor: "abc",
      limit: undefined,
    });
    expect(() => pageQueryOf(url("?page=x"))).toThrow(/whole/);
    expect(() => pageQueryOf(url("?per_page=x"))).toThrow(/whole/);
  });

  it("links the next page on the public origin, with the request's own query", async () => {
    const r = pageResponse("https://githost.test", url("?per_page=2&page=1"), {
      items: [1, 2],
      next: "n2",
    });
    expect(r.headers.get("link")).toBe(
      '<https://githost.test/api/v3/user/repos?per_page=2&cursor=n2>; rel="next"',
    );
    expect(await r.json()).toEqual([1, 2]);
    const last = pageResponse("https://githost.test", url(""), {
      items: [],
      next: null,
    });
    expect(last.headers.get("link")).toBeNull();
    expect(last.headers.get("x-githost-withheld")).toBeNull();
    // A bare list says in a header what the caller's token or grant kept out of it.
    const held = pageResponse("https://githost.test", url(""), {
      items: [],
      next: null,
      withheld: ["issues", "account"],
    });
    expect(held.headers.get("x-githost-withheld")).toBe("issues, account");
  });

  it("matches If-None-Match by any listed tag, weak or strong, or *", () => {
    const req = (v: string) =>
      new Request(ORIGIN, { headers: { "if-none-match": v } });
    expect(notModified(req('"a", W/"v7"'), '"v7"')).toBe(true);
    expect(notModified(req("*"), '"v7"')).toBe(true);
    expect(notModified(req('"v6"'), '"v7"')).toBe(false);
    expect(notModified(new Request(ORIGIN), '"v7"')).toBe(false);
  });
});

describe("rate limits", () => {
  const PIN = "/api/v3/repos/acceptance/pin";
  const field = (body: unknown, name: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  const rateHeaders = (h: Headers) =>
    Object.fromEntries(
      [
        "x-ratelimit-limit",
        "x-ratelimit-remaining",
        "x-ratelimit-used",
        "x-ratelimit-reset",
        "x-ratelimit-resource",
        "retry-after",
      ].map((n) => [n, h.get(n)]),
    );

  it("charges a conditional read only when it isn't answered 304, after its answer, its headers counting it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const etag = (await call(w, "GET", PIN, { auth })).headers.get("etag");
    const ask = async (headers: Record<string, string>, path = PIN) => {
      const before = w.sent.length;
      const r = await call(w, "GET", path, { auth, headers });
      return {
        status: r.status,
        used: r.headers.get("x-ratelimit-used"),
        account: w.sent
          .slice(before)
          .filter((s) => s.to === "account" && s.path.startsWith("/rate/"))
          .map((s) => [
            s.path,
            s.path === "/rate/late"
              ? field(s.body, "cost")
              : field(field(s.body, "meter"), "cost"),
          ]),
      };
    };
    const conditional = ["/rate/charge", 0];
    expect(await ask({ "if-none-match": etag ?? "" })).toEqual({
      status: 304,
      used: "0",
      account: [conditional],
    });
    const late = ["/rate/late", 1];
    for (const headers of [
      { "if-none-match": '"stale"' },
      { "if-modified-since": new Date(0).toUTCString() },
    ])
      expect(await ask(headers)).toEqual({
        status: 200,
        used: "1",
        account: [conditional, late],
      });
    // A path no route answers is charged too, so probing with a conditional isn't free.
    expect(
      await ask({ "if-none-match": '"x"' }, "/api/v3/no/such/route"),
    ).toEqual({ status: 404, used: "1", account: [conditional, late] });
  });

  it("charges every authenticated request, a cached seal's too, and answers GitHub's headers", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    await call(w, "GET", PIN, { auth });
    const before = w.sent.length;
    const r = await call(w, "GET", PIN, { auth });
    expect(r.status).toBe(200);
    expect(
      w.sent
        .slice(before)
        .filter((s) => s.to === "account")
        .map((s) => [s.method, s.path]),
    ).toEqual([["POST", "/rate/charge"]]);
    expect(rateHeaders(r.headers)).toEqual({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-used": "1",
      "x-ratelimit-reset": "1700003600",
      "x-ratelimit-resource": "core",
      "retry-after": null,
    });
  });

  it("stops a credential revoked since its seal was cached on its next request", async () => {
    const w = fakeWorld({ revoked: true });
    const auth = "Bearer " + w.accounts.person.token;
    await call(w, "GET", PIN, { auth });
    const before = w.sent.length;
    const r = await call(w, "GET", PIN, { auth });
    expect(r.status).toBe(401);
    expect(w.sent.slice(before).some((s) => s.to === "repo")).toBe(false);
    // Its seal is forgotten: the next request asks auth's verify afresh.
    const after = w.sent.length;
    await call(w, "GET", PIN, { auth });
    expect(
      w.sent.slice(after).some((s) => s.path === "/service/credentials/verify"),
    ).toBe(true);
  });

  it("tells a revoked agent's token so, as auth does", async () => {
    const r = await call(fakeWorld(), "GET", PIN, {
      auth: "Bearer " + REVOKED_TOKEN,
    });
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ message: REVOKED_MESSAGE });
  });

  it("goes on with a fresh seal when the agent's grant changed since its seal was cached", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/rate/charge"
          ? { status: 401, body: { type: "grant-stale", message: "stale" } }
          : undefined,
    });
    const auth = "Bearer " + w.accounts.agent.token;
    const first = await call(w, "GET", PIN, { auth });
    const before = w.sent.length;
    const again = await call(w, "GET", PIN, { auth });
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(
      w.sent
        .slice(before)
        .map((s) => s.path)
        .slice(0, 2),
    ).toEqual(["/rate/charge", "/service/credentials/verify"]);
  });

  it("logs one line a request: who made it, and its owner, never its credential", async () => {
    const w = fakeWorld();
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await call(w, "GET", PIN + "?per_page=5", {
        auth: "Bearer " + w.accounts.agent.token,
      });
      await call(w, "GET", PIN);
    } finally {
      log.mockRestore();
    }
    const parsed: unknown[] = lines.map((l): unknown => JSON.parse(l));
    expect(parsed).toEqual([
      expect.objectContaining({
        front: "api",
        method: "GET",
        path: PIN,
        status: 200,
        caller: "account",
        login: "mona/scout",
        owner: 101,
        resource: "core",
      }),
      expect.objectContaining({
        caller: "anonymous",
        login: null,
        owner: null,
      }),
    ]);
    expect(lines.join("\n")).not.toContain(w.accounts.agent.token);
  });

  it("refuses past the primary limit 403, the owner's shared one 403 and the secondary 429, in GitHub's words", async () => {
    for (const [refused, status, message] of [
      ["primary", 403, /^API rate limit exceeded for user ID \d+\./],
      ["secondary", 429, /^You have exceeded a secondary rate limit\./],
      [
        "owner",
        403,
        /^API rate limit exceeded for the owner of user ID \d+: .*share one bucket.*A site administrator can raise/,
      ],
    ] as const) {
      const w = fakeWorld({ rateRefused: refused });
      const auth = "Bearer " + w.accounts.person.token;
      await call(w, "GET", PIN, { auth });
      const before = w.sent.length;
      const r = await call(w, "GET", PIN, { auth });
      expect(r.status, refused).toBe(status);
      expect(String(field(r.body, "message"))).toMatch(message);
      expect(String(field(r.body, "documentation_url"))).toContain(
        "docs.github.com/rest/overview/rate-limits-for-the-rest-api",
      );
      expect(field(r.body, "status")).toBe(String(status));
      expect(r.headers.get("retry-after")).toBe("30");
      if (refused !== "secondary")
        expect(r.headers.get("x-ratelimit-remaining")).toBe("0");
      expect(w.sent.slice(before).some((s) => s.to === "repo")).toBe(false);
    }
  });

  it("tells a stranger its address's limit, and what remains only once it's refused", async () => {
    const w = fakeWorld({ anonAllow: 1 });
    const ok = await call(w, "GET", PIN);
    expect(ok.status).toBe(200);
    expect(rateHeaders(ok.headers)).toMatchObject({
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": null,
      "x-ratelimit-used": null,
      "x-ratelimit-resource": "core",
    });
    const over = await call(w, "GET", PIN);
    expect(over.status).toBe(403);
    expect(String(field(over.body, "message"))).toMatch(
      /^API rate limit exceeded for your IP address\./,
    );
    expect(rateHeaders(over.headers)).toMatchObject({
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-used": "60",
    });
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("answers GET /meta in GitHub's shape: no passwords, and githost's own version, never GHES's installed_version", async () => {
    const w = fakeWorld({
      version: {
        id: "0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
        tag: "3ab1d77fd34f",
      },
    });
    const r = await call(w, "GET", "/api/v3/meta");
    expect([r.status, r.body]).toEqual([
      200,
      {
        verifiable_password_authentication: false,
        githost_version: "3ab1d77fd34f",
      },
    ]);
    // Where no deploy tagged the version (development), null.
    const bare = await call(fakeWorld(), "GET", "/api/v3/meta");
    expect([bare.status, bare.body]).toEqual([
      200,
      { verifiable_password_authentication: false, githost_version: null },
    ]);
  });

  it("answers GET /rate_limit in GitHub's shape, charged nothing", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    await call(w, "GET", PIN, { auth });
    const before = w.sent.length;
    const r = await call(w, "GET", "/api/v3/rate_limit", { auth });
    expect(r.status).toBe(200);
    const core = { limit: 5000, used: 0, remaining: 5000, reset: 1700003600 };
    expect(r.body).toEqual({
      resources: {
        core,
        graphql: { limit: 5000, used: 0, remaining: 5000, reset: 1700003600 },
      },
      rate: core,
    });
    const [charge] = w.sent.slice(before).filter((s) => s.to === "account");
    expect(charge?.body).toMatchObject({ meter: { cost: 0 } });
  });
});

describe("what every /api/v3 answer carries", () => {
  it("keeps a conditional answer's caching private to its caller, 304s too", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin", { auth });
    const again = await call(w, "GET", "/api/v3/repos/acceptance/pin", {
      auth,
      headers: { "if-none-match": r.headers.get("etag") ?? "" },
    });
    for (const a of [r, again]) {
      expect(a.headers.get("cache-control")).toBe(
        "private, max-age=60, s-maxage=60",
      );
      expect(a.headers.get("vary")).toBe("Accept, Authorization, Cookie");
    }
    expect(again.status).toBe(304);
  });

  it("charges a path no route answers, as any request, and answers its 404 or 405 with the headers", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const missing = await call(w, "GET", "/api/v3/no/such/route", { auth });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-ratelimit-limit")).toBe("5000");
    const before = w.anon.keys.length;
    const stranger = await call(w, "GET", "/api/v3/no/such/route");
    expect(stranger.status).toBe(404);
    expect(w.anon.keys.length).toBe(before + 1);
    expect(stranger.headers.get("x-ratelimit-limit")).toBe("60");
  });
});

describe("a fine-grained token's account and org writes", () => {
  it("are refused 403 by default; creating a repository takes every repository and administration: write", async () => {
    const w = fakeWorld();
    const narrow = "Bearer " + w.accounts.narrow.token;
    const wide = "Bearer " + w.accounts.wide.token;
    const profile = await call(w, "PATCH", "/api/v3/user", {
      auth: narrow,
      body: { bio: "x" },
    });
    expect([profile.status, profile.body]).toMatchObject([
      403,
      { message: expect.any(String) as unknown },
    ]);
    expect(
      (
        await call(w, "PATCH", "/api/v3/user", {
          auth: wide,
          body: { bio: "x" },
        })
      ).status,
    ).toBe(403);
    const narrowCreate = await call(w, "POST", "/api/v3/user/repos", {
      auth: narrow,
      body: { name: "n" },
    });
    expect(narrowCreate.status).toBe(403);
    const wideCreate = await call(w, "POST", "/api/v3/user/repos", {
      auth: wide,
      body: { name: "w" },
    });
    expect(wideCreate.status).toBe(201);
    // A repository's own write is the Domain's to decide, not this rule's.
    const issue = await call(w, "POST", "/api/v3/repos/acceptance/pin/issues", {
      auth: narrow,
      body: { title: "t" },
    });
    expect(issue.status).not.toBe(403);
    // So are a repository's keys: its Repo decides, by the token's secrets permission.
    const key = await call(
      w,
      "PUT",
      "/api/repos/acceptance/pin/keys/SITE_TOKEN",
      {
        auth: narrow,
        body: {
          value: "made-up",
          where: { hosts: ["api.example.com"], headers: [], calls: null },
        },
      },
    );
    expect(JSON.stringify(key.body)).not.toContain("fine-grained tokens can't");
    // Nothing reached a Domain for the refused ones.
    expect(
      w.sent.filter((s) => s.to === "repo-service" && s.path === "/repos")
        .length,
    ).toBe(1);
  });
});

describe("what a stranger reads", () => {
  it("leaves out who owns an agent for a stranger, and keeps it for a caller", async () => {
    const w = fakeWorld();
    const path = "/api/v3/repos/acceptance/pin/pulls?state=all";
    const stranger = await call(w, "GET", path);
    const signedIn = await call(w, "GET", path, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(stranger.status).toBe(200);
    expect(JSON.stringify(signedIn.body)).toContain('"agent_owner"');
    expect(JSON.stringify(stranger.body)).not.toContain('"agent_owner"');
  });

  it("nulls a repository's access, drops a user's creator and chain and a delegation's people", () => {
    expect(
      forStranger({
        full_name: "o/r",
        grants: [{ login: "a" }],
        teams: [],
        owner: { login: "bot", creator: { login: "p" }, chain: ["p"], id: 3 },
        event: { on_behalf_of: "p", delegated_by: "q", chain: ["p"], id: 4 },
        n: [1, "x", null, true],
      }),
    ).toEqual({
      full_name: "o/r",
      grants: null,
      teams: null,
      owner: { login: "bot", id: 3 },
      event: { id: 4 },
      n: [1, "x", null, true],
    });
  });
});

describe("a collaborator's role", () => {
  const PIN = "/api/v3/repos/acceptance/pin/collaborators/";
  it("answers 204 or 404 and GitHub's permission, an agent's lowest over its chain, on granted roles only", async () => {
    const w = fakeWorld({
      reach: {
        session: null,
        exhausted: false,
        roles: { 101: "admin", [SCOUT_ID]: "admin", 102: "read" },
      },
    });
    const auth = "Bearer " + w.accounts.admin.token;
    // scout holds admin, its owner (its chain) admin: admin; a reader is read; hubot holds none.
    expect((await call(w, "GET", PIN + "mona%2Fscout", { auth })).status).toBe(
      204,
    );
    const p = await call(w, "GET", PIN + "mona/scout/permission", { auth });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      permission: "admin",
      role_name: "admin",
      user: { login: "mona/scout", role_name: "admin" },
    });
    expect(
      w.sent
        .filter((s) => s.path === "/reach/roles")
        .every((s) => field(s.body, "granted") === true),
    ).toBe(true);
    expect((await call(w, "GET", PIN + "nobody-at-all", { auth })).status).toBe(
      404,
    );
  });

  it("says what a role leaves out: the branches writes are kept to, whose role caps an agent, and no role outside its grant", async () => {
    const asked = async (reach: {
      readonly roles: Record<number, string>;
      readonly refs?: Record<number, string[]>;
      readonly grant?: {
        repos: number[] | "all";
        refs: string[] | null;
        paths: string[] | null;
      };
    }) => {
      const w = fakeWorld({
        reach: {
          session: null,
          exhausted: false,
          ...reach,
          roles: { ...reach.roles, 102: "admin" },
        },
      });
      const r = await call(w, "GET", PIN + "mona/scout/permission", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status).toBe(200);
      return r.body;
    };
    const bot = ["refs/heads/bot/**"];
    // Its own grant, its role here and its owner's role each keep it to less.
    expect(
      await asked({
        roles: { 101: "write", [SCOUT_ID]: "write" },
        refs: { 101: ["refs/heads/m/**"] },
        grant: { repos: [501], refs: bot, paths: ["docs/"] },
      }),
    ).toMatchObject({
      permission: "write",
      limits: [
        { login: "mona/scout", ref_patterns: bot, paths: ["docs/"] },
        { login: "mona", ref_patterns: ["refs/heads/m/**"], paths: null },
      ],
      limited_by: null,
    });
    // Its owner's role is the lower: named, and a reader's writes have no limits to show.
    expect(
      await asked({
        roles: { 101: "write", [SCOUT_ID]: "admin" },
        grant: { repos: "all", refs: null, paths: null },
      }),
    ).toMatchObject({
      permission: "write",
      limits: [],
      limited_by: { login: "mona", role_name: "write" },
    });
    // A grant that leaves the repository out: no role, whatever someone gave it here.
    expect(
      await asked({
        roles: { 101: "admin", [SCOUT_ID]: "write" },
        grant: { repos: [999], refs: bot, paths: null },
      }),
    ).toMatchObject({ permission: "none", role_name: "none", limits: [] });
  });

  it("caps an agent by its chain, refuses a reader asking about another 403 and a stranger 401", async () => {
    const w = fakeWorld({
      reach: {
        session: null,
        exhausted: false,
        roles: { 101: "read", [SCOUT_ID]: "admin", 102: "admin" },
      },
    });
    const admin = "Bearer " + w.accounts.person.token;
    const p = await call(w, "GET", PIN + "mona/scout/permission", {
      auth: admin,
    });
    expect(p.body).toMatchObject({ permission: "read", role_name: "read" });
    const reader = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", PIN + "mona/scout/permission", { auth: reader }))
        .status,
    ).toBe(403);
    expect((await call(w, "GET", PIN + "mona/scout")).status).toBe(401);
  });
});

describe("the lists gh reads", () => {
  const AT = "/api/v3/repos/acceptance/pin/";

  it("answers an issue's comments and a pull's reviews as GitHub's arrays", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const comments = await call(w, "GET", AT + "issues/1/comments", { auth });
    expect(comments.status, JSON.stringify(comments.body)).toBe(200);
    expect(comments.body).toHaveLength(1);
    const comment: unknown = Array.isArray(comments.body)
      ? comments.body[0]
      : null;
    expect(typeof field(comment, "body")).toBe("string");
    const reviews = await call(w, "GET", AT + "pulls/5/reviews", { auth });
    expect(reviews.status, JSON.stringify(reviews.body)).toBe(200);
    // The caller's own pending review comes last, as on GitHub.
    expect(reviews.body).toMatchObject([
      { state: "APPROVED" },
      { state: "PENDING", body: "So far." },
    ]);
  });

  it("answers a commit's check runs in GitHub's envelope, the next page linked", async () => {
    const w = fakeWorld();
    const sha = "a".repeat(40);
    const r = await call(w, "GET", AT + "commits/" + sha + "/check-runs", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      total_count: 2,
      check_runs: [{ head_sha: sha, name: "test" }],
    });
    expect(r.headers.get("link") ?? "").toContain('rel="next"');
    const asked = w.sent.find((s) => s.path.startsWith("/ci/commits/"));
    expect(asked?.path).toContain("/ci/commits/" + sha + "/checks");
    // check_name and our sort=state go to the Repo as its name and order.
    const filtered = await call(
      w,
      "GET",
      AT + "commits/" + sha + "/check-runs?check_name=test&sort=state",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(filtered.status).toBe(200);
    const named = w.sent
      .filter((s) => s.path.startsWith("/ci/commits/"))
      .at(-1);
    expect(named?.path).toContain("name=test");
    expect(named?.path).toContain("order=state");
    // A filter not kept is refused rather than ignored.
    for (const q of ["status=completed", "app_id=1", "sort=age"]) {
      const refused = await call(
        w,
        "GET",
        AT + "commits/" + sha + "/check-runs?" + q,
        { auth: "Bearer " + w.accounts.person.token },
      );
      expect(refused.status, q).toBe(422);
    }
  });
});

describe("a repository's cache limit", () => {
  it("is read in GB and bytes, and set in either, one at a time", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const at = "/api/v3/repos/acceptance/pin/actions/cache/usage-policy";
    const got = await call(w, "GET", at, { auth });
    expect(got.body).toEqual({
      repo_cache_size_limit_in_gb: 10,
      repo_cache_size_limit_in_bytes: 10 * 1024 ** 3,
    });
    const set = async (body: unknown) => {
      const r = await call(w, "PATCH", at, { auth, body });
      const put = w.sent.filter((x) => x.path === "/ci/caches/policy").at(-1);
      return [r.status, put?.method === "PUT" ? put.body : undefined];
    };
    expect(await set({ repo_cache_size_limit_in_bytes: 500_000_000 })).toEqual([
      204,
      { bytes: 500_000_000 },
    ]);
    expect(await set({ repo_cache_size_limit_in_gb: 2 })).toEqual([
      204,
      { bytes: 2 * 1024 ** 3 },
    ]);
    for (const body of [
      {},
      { repo_cache_size_limit_in_gb: 2, repo_cache_size_limit_in_bytes: 5 },
      { repo_cache_size_limit_in_bytes: 0 },
      { repo_cache_size_limit_in_bytes: 10 * 1024 ** 3 + 1 },
      { repo_cache_size_limit_in_gb: 11 },
    ]) {
      const r = await call(w, "PATCH", at, { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(422);
    }
  });
});

describe("a repository's teams", () => {
  it("pages the org Tenant's grants as GitHub's teams, each with its permission", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const first = await call(w, "GET", "/api/v3/repos/acceptance/pin/teams", {
      auth,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual([
      expect.objectContaining({
        slug: "core",
        permission: "push",
        members_count: 2,
      }),
    ]);
    const team: unknown = Array.isArray(first.body) ? first.body[0] : null;
    expect(field(team, "permissions")).toMatchObject({
      push: true,
      maintain: false,
    });
    const link = first.headers.get("link") ?? "";
    const next = /<([^>]+)>; rel="next"/.exec(link)?.[1];
    expect(next).toBeDefined();
    const second = await call(
      w,
      "GET",
      new URL(next ?? "").pathname + new URL(next ?? "").search,
      { auth },
    );
    expect(second.body).toEqual([
      expect.objectContaining({ slug: "docs", permission: "pull" }),
    ]);
    expect(second.headers.get("link")).toBeNull();
    const asked = w.sent.filter((s) => s.to === "tenant");
    expect(asked.map((s) => s.path)).toEqual([
      "/reach/repos/501/teams?after=0&limit=30",
      "/reach/repos/501/teams?after=3&limit=30",
    ]);
  });

  it("refuses a stranger and an unreadable cursor", async () => {
    const w = fakeWorld();
    const at = "/api/v3/repos/acceptance/pin/teams";
    expect((await call(w, "GET", at)).status).toBe(401);
    expect(
      (
        await call(w, "GET", at + "?cursor=bogus", {
          auth: "Bearer " + w.accounts.person.token,
        })
      ).status,
    ).toBe(422);
  });
});

describe("a team's grant on an org repository", () => {
  const AT = "/api/v3/orgs/acceptance/teams/";
  it("checks, grants and withdraws it by slug through the org's Tenant", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const has = await call(w, "GET", AT + "core/repos/acceptance/pin", {
      auth,
    });
    expect(has.status).toBe(204);
    const none = await call(w, "GET", AT + "docs/repos/acceptance/pin", {
      auth,
    });
    expect(none.status).toBe(404);
    const put = await call(w, "PUT", AT + "core/repos/acceptance/pin", {
      auth,
      body: { permission: "maintain" },
    });
    expect(put.status).toBe(204);
    const sent = w.sent.find(
      (s) => s.method === "PUT" && s.path.startsWith("/reach/team-slugs/"),
    );
    expect(sent?.path).toBe("/reach/team-slugs/core/grants/501");
    expect(sent?.body).toEqual({ role: "maintain" });
    // No permission: GitHub's push.
    await call(w, "PUT", AT + "core/repos/acceptance/pin", { auth });
    expect(w.sent.filter((s) => s.method === "PUT").at(-1)?.body).toEqual({
      role: "write",
    });
    const custom = await call(w, "PUT", AT + "core/repos/acceptance/pin", {
      auth,
      body: { permission: "reviewer" },
    });
    expect(custom.status).toBe(422);
    // A team's grant has no limits: one asked for is refused, not dropped.
    const limited = await call(w, "PUT", AT + "core/repos/acceptance/pin", {
      auth,
      body: { permission: "push", refs: ["main"] },
    });
    expect(limited.status).toBe(422);
    expect(w.sent.filter((s) => s.method === "PUT")).toHaveLength(2);
    // Another org's path for this repository: not this org's.
    const elsewhere = await call(
      w,
      "PUT",
      "/api/v3/orgs/other/teams/core/repos/acceptance/pin",
      {
        auth,
        body: {},
      },
    );
    expect(elsewhere.status).toBe(422);
    const gone = await call(w, "DELETE", AT + "core/repos/acceptance/pin", {
      auth,
    });
    expect(gone.status).toBe(204);
    expect(
      (await call(w, "GET", AT + "core/repos/acceptance/pin")).status,
    ).toBe(401);
    expect(
      (await call(w, "POST", AT + "core/repos/acceptance/pin", { auth }))
        .status,
    ).toBe(405);
  });
});

describe("a repository's events", () => {
  it("answers the feed as GitHub's events, newest first, ending at 90 days", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/events", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject([
      {
        id: "1:5",
        type: "PushEvent",
        actor: { id: 101 },
        repo: { id: 501, name: "acceptance/pin" },
        payload: {
          ref: "refs/heads/main",
          before: "a".repeat(40),
          head: "b".repeat(40),
        },
        public: true,
      },
      { type: "CreateEvent", payload: { ref: "topic", ref_type: "branch" } },
      {
        type: "PushEvent",
        payload: { ref: "refs/heads/main", before: null, head: null },
      },
      {
        type: "PullRequestEvent",
        payload: {
          action: "opened",
          number: 5,
          pull_request: { number: 5, title: "Pins" },
        },
      },
    ]);
    // The resolved thread has no GitHub event, and the 100-day-old one is past the window, which
    // also ends the list.
    expect(r.body).toHaveLength(4);
    expect(r.headers.get("link")).toBeNull();
    const asked = w.sent.find((s) => s.path.startsWith("/reads/events?"));
    expect(asked?.path).toContain("repoId=501");
  });

  it("answers a merge as one PullRequestEvent closed with merged true", async () => {
    const merge = "d".repeat(40);
    const event = (
      seq: number,
      kind: string,
      payload: Record<string, unknown>,
    ) => ({
      tenantId: 1,
      seq,
      at: Date.now(),
      repoId: 501,
      actorId: 101,
      kind,
      payload,
      subject: { kind: "pull", id: "5" },
      title: "Pins",
    });
    const w = fakeWorld({
      service: (s) =>
        s.method === "GET" && s.path.startsWith("/reads/events?")
          ? {
              status: 200,
              body: {
                // Newest first: the merge closes its pull after saying it merged.
                events: [
                  event(3, "pulls.closed", {
                    event: "closed",
                    commitOid: merge,
                    merged: true,
                  }),
                  event(2, "pulls.merged", {
                    event: "merged",
                    commitOid: merge,
                    method: "squash",
                    baseRef: "refs/heads/main",
                  }),
                  event(1, "pulls.closed", {
                    event: "closed",
                    commitOid: null,
                  }),
                ],
                cursor: null,
                tail: null,
              },
            }
          : undefined,
    });
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/events", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject([
      {
        type: "PullRequestEvent",
        payload: {
          action: "closed",
          number: 5,
          pull_request: { number: 5, merged: true, merge_commit_sha: merge },
        },
      },
      { type: "PullRequestEvent", payload: { action: "closed", number: 5 } },
    ]);
    expect(r.body).toHaveLength(2);
    const unmerged = (r.body as { payload: { pull_request: object } }[])[1];
    expect(unmerged?.payload.pull_request).not.toHaveProperty("merged");
  });

  it("says a private repository's events aren't public", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path === "/"
          ? {
              status: 200,
              body: {
                ...REPO_VIEW,
                repo: { ...REPO_VIEW.repo, visibility: "private" },
              },
            }
          : undefined,
    });
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/events", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.body).toMatchObject([
      { type: "PushEvent", public: false },
      { type: "CreateEvent", public: false },
      { type: "PushEvent", public: false },
      { type: "PullRequestEvent", public: false },
    ]);
  });
});

describe("a pull request as text", () => {
  it("answers GitHub's diff media type with the engine's text, and 406 past its caps", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/pulls/5", {
      auth,
      headers: { accept: "application/vnd.github.v3.diff" },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(r.body).toMatch(/^diff --git a\/a b\/a\n/);
    const asked = w.sent.find((s) => s.path === "/code/rawdiff");
    expect(asked?.body).toMatchObject({
      repo: { owner: "acceptance", name: "pin" },
      params: { format: "diff" },
      pull: 5,
    });
    const patch = await call(w, "GET", "/api/v3/repos/acceptance/pin/pulls/5", {
      auth,
      headers: { accept: "application/vnd.github.patch" },
    });
    expect(patch.status).toBe(200);
    expect(
      w.sent.filter((s) => s.path === "/code/rawdiff").at(-1)?.body,
    ).toMatchObject({ params: { format: "patch" } });
    const big = await call(w, "GET", "/api/v3/repos/acceptance/pin/pulls/6", {
      auth,
      headers: { accept: "application/vnd.github.diff" },
    });
    expect(big.status).toBe(406);
    expect(String(field(big.body, "message"))).toContain(
      "maximum number of files (300)",
    );
    expect(field(big.body, "errors")).toEqual([
      { resource: "PullRequest", field: "diff", code: "too_large" },
    ]);
    // JSON stays JSON.
    const json = await call(w, "GET", "/api/v3/repos/acceptance/pin/pulls/5", {
      auth,
    });
    expect(json.headers.get("content-type")).toMatch(/json/);
  });
});

describe("a pull request's files and commits", () => {
  it("pages the files by GitHub's numbers, the engine building one page", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const first = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/pulls/5/files",
      { auth },
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toHaveLength(30);
    const one: unknown = Array.isArray(first.body) ? first.body[0] : null;
    expect(one).toMatchObject({
      filename: "f00",
      status: "modified",
      additions: 1,
    });
    expect(typeof field(one, "patch")).toBe("string");
    expect(first.headers.get("link")).toContain("page=2");
    expect(w.sent.find((s) => s.path === "/code/diff")?.body).toMatchObject({
      pull: 5,
      params: { page: 1, perPage: 30 },
    });
    const second = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/pulls/5/files?page=2",
      { auth },
    );
    expect(second.body).toMatchObject([{ filename: "f30" }]);
    expect(second.headers.get("link")).toBeNull();
    const bad = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/pulls/5/files?page=0",
      { auth },
    );
    expect(bad.status).toBe(422);
  });

  it("lists the commits oldest first as GitHub's commits", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/pulls/5/commits",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject([
      { sha: "b".repeat(40), commit: { message: "Pins b" } },
      { sha: "c".repeat(40), parents: [{ sha: "b".repeat(40) }] },
    ]);
    expect(r.headers.get("link")).toBeNull();
    expect(w.sent.find((s) => s.path === "/code/compare")?.body).toMatchObject({
      pull: 5,
      params: { files: false },
    });
  });
});

describe("what the caller's credential may do", () => {
  const PIN = "/api/v3/repos/acceptance/pin";
  const told = (h: Headers) => ({
    scopes: h.get("x-oauth-scopes"),
    asked: h.get("x-accepted-oauth-scopes"),
    permissions: h.get("x-githost-token-permissions"),
    accepted: h.get("x-accepted-github-permissions"),
  });

  it("tells a person's full credential its classic scopes, a fine-grained token its permissions, and an agent neither", async () => {
    const w = fakeWorld();
    const as = async (token: string) =>
      told((await call(w, "GET", PIN, { auth: "Bearer " + token })).headers);
    expect(await as(w.accounts.person.token)).toEqual({
      scopes:
        "admin:org, admin:repo_hook, delete_repo, notifications, repo, user, workflow",
      asked: "",
      permissions: null,
      accepted: null,
    });
    expect(await as(w.accounts.narrow.token)).toEqual({
      scopes: null,
      asked: null,
      permissions: "issues=write,metadata=read",
      accepted: null,
    });
    expect(await as(w.accounts.manager.token)).toEqual({
      scopes: null,
      asked: null,
      permissions: "issues=write,metadata=read,agents=write",
      accepted: null,
    });
    expect(await as(w.accounts.agent.token)).toEqual({
      scopes: null,
      asked: null,
      permissions: null,
      accepted: null,
    });
    // A stranger is told nothing of a credential.
    expect(told((await call(w, "GET", PIN)).headers)).toEqual({
      scopes: null,
      asked: null,
      permissions: null,
      accepted: null,
    });
  });

  it("names what a refused request takes, beside what the token has", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/user/repos", {
      auth: "Bearer " + w.accounts.narrow.token,
      body: { name: "kiosk" },
    });
    expect(r.status).toBe(403);
    expect(told(r.headers)).toEqual({
      scopes: null,
      asked: null,
      permissions: "issues=write,metadata=read",
      accepted: "administration=write",
    });
  });

  it("writes a token's end as GitHub does", () => {
    expect(expirationOf(Date.UTC(2026, 11, 31, 23, 59, 59, 250))).toBe(
      "2026-12-31 23:59:59 UTC",
    );
  });
});
