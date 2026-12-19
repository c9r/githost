// main's account-making routes at main's paths, as scripts/backup.ts's restore calls them
// (src/rest/legacy-accounts-ops.ts; program tests/parity/backup.ts B-25).
import { describe, expect, it } from "vitest";
import { MADE_ACCOUNT_ID, claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** What POST /api/principals says with a person: how they get in. */
const SIGN_IN_LINK =
  'A person makes their own tokens once signed in. Give them a one-time sign-in link, from a session you signed in to: POST /api/admin/signin/links {"login":"octocat"}';

describe("POST /api/orgs", () => {
  it("makes a site administrator's organization with no owner, its bio and its base role, as a restore asks", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        login: "octo-labs",
        fullName: "Octo Labs",
        bio: "Restored",
        baseRole: "write",
        owners: [],
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        login: "octo-labs",
        id: MADE_ACCOUNT_ID,
        type: "Organization",
        baseRole: "write",
        owners: [],
        invited: [],
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["auth", "POST", "/service/accounts"],
      ["tenant", "PUT", "/reach/restore/base"],
    ]);
    expect(w.sent[2]?.body).toEqual({
      login: "octo-labs",
      type: "Organization",
      name: "Octo Labs",
      bio: "Restored",
      ownerless: true,
    });
    const create = w.sent[2];
    const base = w.sent[3];
    if (create === undefined || base === undefined) throw new Error("no call");
    expect(await claimAt(create, "auth")).toEqual({
      iss: "api",
      purpose: "create",
      acting: "on",
    });
    expect(base.name).toBe("t" + String(MADE_ACCOUNT_ID));
    // Not said to be a restore: the audit log says it was set with the organization.
    expect(base.body).toEqual({ base: "write", restored: false });
    expect(await claimAt(base, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("says a backup's restore made it when asked, and takes that only with owners: []", async () => {
    const w = fakeWorld();
    const make = (body: object) =>
      call(w, "POST", "/api/orgs", {
        auth: "Bearer " + w.accounts.admin.token,
        body,
      });
    expect(
      (await make({ name: "octo-labs", owners: [], restore: true })).status,
    ).toBe(201);
    expect(w.sent.at(-1)).toMatchObject({
      to: "tenant",
      path: "/reach/restore/base",
      body: { base: "read", restored: true },
    });
    const sent = w.sent.length;
    expect((await make({ name: "octo-b", restore: true })).status).toBe(400);
    expect(
      (await make({ name: "octo-c", owners: [], restore: "yes" })).status,
    ).toBe(400);
    // Refused before anything is made.
    expect(
      w.sent
        .slice(sent)
        .filter((s) => s.to === "tenant" || s.path === "/service/accounts"),
    ).toEqual([]);
  });

  it("gives an ownerless organization main's default base role, read", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { name: "octo-labs", owners: [] },
    });
    expect(r.status).toBe(201);
    expect(w.sent.at(-1)?.body).toEqual({ base: "read", restored: false });
  });

  it("makes an administrator the owner of the organization they create, unless they say no one is", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "acme" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ owners: ["mona"], baseRole: "read" });
    expect(
      w.sent.find((s) => s.path === "/service/accounts")?.body,
    ).toMatchObject({ ownerless: false });
  });

  it("makes a person's organization theirs, whatever owners says; the Tenant's own base role needs no call", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.person.token,
      body: { login: "hubots", owners: ["mona"] },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ owners: ["hubot"], baseRole: "read" });
    expect(w.sent.map((s) => s.path)).toEqual([
      "/service/credentials/verify",
      "/service/site-admin",
      "/service/accounts",
    ]);
    expect(w.sent[2]?.body).toMatchObject({ ownerless: false });

    // Another base role is set on the owner's own seal.
    const none = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.person.token,
      body: { login: "hubots2", baseRole: "none" },
    });
    expect(none.body).toMatchObject({ baseRole: "none" });
    expect(w.sent.at(-1)).toMatchObject({
      to: "tenant",
      method: "PUT",
      path: "/reach/base",
      body: { base: null },
    });
  });

  it("lets an administrator name themselves as owner, and no one else (422), only existing people (422)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const self = await call(w, "POST", "/api/orgs", {
      auth,
      body: { login: "mine", owners: ["Mona"] },
    });
    expect(self.status).toBe(201);
    expect(self.body).toMatchObject({ owners: ["mona"] });
    expect(
      w.sent.find((s) => s.path === "/service/accounts")?.body,
    ).toMatchObject({
      ownerless: false,
    });
    for (const owners of [["acceptance-agents"], ["nobody"], ["acceptance"]]) {
      const r = await call(w, "POST", "/api/orgs", {
        auth,
        body: { login: "theirs", owners },
      });
      expect(r.status, owners.join()).toBe(422);
    }
    expect(w.sent.filter((s) => s.path === "/service/accounts")).toHaveLength(
      1,
    );
  });

  it("is for people and administrators: 403 for an agent, 401 for none", async () => {
    const w = fakeWorld();
    const agent = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.agent.token,
      body: { login: "bots" },
    });
    expect(agent.status).toBe(403);
    const none = await call(w, "POST", "/api/orgs", { body: { login: "x" } });
    expect(none.status).toBe(401);
    expect(w.sent.some((s) => s.path === "/service/accounts")).toBe(false);
  });

  it("answers 400 for a login that isn't valid or a bad body, 409 for one taken", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      {},
      { login: "-dash" },
      { login: "x".repeat(101) },
      { login: "ok", bio: "x".repeat(161) },
      { login: "ok", baseRole: "maintain" },
      { login: "ok", owners: ["a", "b", "c"] },
      { login: "ok", owners: "mona" },
    ]) {
      const r = await call(w, "POST", "/api/orgs", { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const taken = await call(w, "POST", "/api/orgs", {
      auth,
      body: { login: "taken" },
    });
    expect(taken.status).toBe(409);
  });
});

describe("POST /api/principals", () => {
  it("makes a person as a restore asks: no token, a site administrator's flag, their bio", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "octocat",
        kind: "user",
        admin: true,
        fullName: "The Octocat",
        bio: "Restored",
        token: false,
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "octocat",
        kind: "user",
        admin: true,
        id: MADE_ACCOUNT_ID,
        type: "User",
        owner: null,
        token: null,
        message: SIGN_IN_LINK,
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["auth", "POST", "/service/accounts"],
      ["account", "PUT", "/site-admin"],
    ]);
    expect(w.sent[2]?.body).toEqual({
      login: "octocat",
      type: "User",
      name: "The Octocat",
      bio: "Restored",
    });
    expect(w.sent[3]?.name).toBe("a" + String(MADE_ACCOUNT_ID));
    expect(w.sent[3]?.body).toEqual({ siteAdmin: true });
  });

  it("makes a person in one request without their token, which only they make, and points to their sign-in link", async () => {
    for (const asked of [{}, { token: true }]) {
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/principals", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "octocat", kind: "user", ...asked },
      });
      expect([r.status, r.body]).toEqual([
        201,
        {
          name: "octocat",
          kind: "user",
          admin: false,
          id: MADE_ACCOUNT_ID,
          type: "User",
          owner: null,
          token: null,
          message: SIGN_IN_LINK,
        },
      ]);
      expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
        ["auth", "POST", "/service/credentials/verify"],
        ["auth", "GET", "/service/site-admin"],
        ["auth", "POST", "/service/accounts"],
      ]);
    }
  });

  it("rebuilds an agent at its owner with S(api, admin), its creator and its grant to come", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/builder",
        kind: "agent",
        owner: "mona",
        fullName: "Builder",
        token: false,
        restore: { creator: "mona", grant: "pending" },
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "mona/builder",
        kind: "agent",
        admin: false,
        id: 2 ** 40 + 77,
        type: "Bot",
        owner: "mona",
        token: null,
        restore: { creator: "ok", grant: "pending" },
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["account", "POST", "/agents/restore"],
    ]);
    const made = w.sent[3];
    if (made === undefined) throw new Error("no call");
    expect(made.name).toBe("a101");
    expect(made.body).toEqual({
      name: "builder",
      displayName: "Builder",
      creator: "mona",
      grant: "pending",
      token: false,
    });
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("names a retired agent of an organization for a backup's history: a placeholder, with S(api, admin) and no token", async () => {
    const answer = {
      status: 201,
      body: {
        agent: {
          accountId: 2 ** 40 + 7,
          ownerId: 3,
          name: "left",
          login: "octo-org/left",
          revoked: false,
        },
        created: true,
      },
    };
    const w = fakeWorld({
      account: (s) => (s.path === "/agents/placeholders" ? answer : undefined),
    });
    const r = await call(w, "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "octo-org/left",
        kind: "agent",
        owner: "octo-org",
        placeholder: true,
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "octo-org/left",
        kind: "agent",
        admin: false,
        id: 2 ** 40 + 7,
        type: "Bot",
        owner: "octo-org",
        token: null,
        placeholder: true,
      },
    ]);
    const made = w.sent.find((s) => s.path === "/agents/placeholders");
    if (made === undefined) throw new Error("no call");
    expect(made.body).toEqual({ name: "left", createdAt: null });
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    expect(w.sent.some((s) => s.path === "/agents/restore")).toBe(false);
    // Nobody but a site administrator: refused before the organization is asked.
    const other = fakeWorld();
    const refused = await call(other, "POST", "/api/principals", {
      auth: "Bearer " + other.accounts.person.token,
      body: {
        name: "octo-org/left",
        kind: "agent",
        owner: "octo-org",
        placeholder: true,
      },
    });
    expect(refused.status).toBe(403);
    expect(other.sent.some((s) => s.path === "/agents/placeholders")).toBe(
      false,
    );
    // A person's agents have no placeholders.
    const persons = await call(fakeWorld(), "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/left",
        kind: "agent",
        owner: "mona",
        placeholder: true,
      },
    });
    expect(persons.status).toBe(422);
  });

  it('reads a backup\'s grant as main did: only null or absent is none, "empty" is empty, anything else is to come', async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const [restore, grant] of [
      [{ creator: null, grant: null }, null],
      [{ grant: "empty" }, "empty"],
      [{ grant: { permissions: {} } }, "pending"],
      [{ grant: false }, "pending"],
    ] as const) {
      await call(w, "POST", "/api/principals", {
        auth,
        body: { name: "mona/x", owner: "mona", restore },
      });
      expect(w.sent.at(-1)?.body, JSON.stringify(restore)).toMatchObject({
        grant,
        creator: null,
        token: true,
      });
    }
  });

  it("is for site administrators only: 403 for a person or an agent, 401 for none", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", "/api/principals", {
        auth: "Bearer " + w.accounts[who].token,
        body: { name: "octocat", kind: "user" },
      });
      expect(r.status, who).toBe(403);
    }
    const none = await call(w, "POST", "/api/principals", {
      body: { name: "octocat", kind: "user" },
    });
    expect(none.status).toBe(401);
    expect(
      w.sent.some(
        (s) => s.path === "/service/accounts" || s.path === "/agents/restore",
      ),
    ).toBe(false);
  });

  it("answers 400 for a kind, a name or a body that isn't one, 422 for no such owner, 409 for a name taken", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      { name: "x", kind: "robot" },
      { name: "x".repeat(101), kind: "user" },
      { name: "-dash", kind: "user" },
      { name: "scout", owner: "mona" },
      { name: "hubot/scout", owner: "mona" },
      { name: "mona/-x", owner: "mona" },
      { name: "octocat", kind: "user", bio: "x".repeat(161) },
    ]) {
      const r = await call(w, "POST", "/api/principals", { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    for (const owner of ["nobody", "acceptance-agents/w"]) {
      const r = await call(w, "POST", "/api/principals", {
        auth,
        body: { name: owner + "/x", owner },
      });
      expect(r.status, owner).toBe(owner === "nobody" ? 422 : 400);
    }
    expect(
      (
        await call(w, "POST", "/api/principals", {
          auth,
          body: { name: "mona/taken", owner: "mona" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(w, "POST", "/api/principals", {
          auth,
          body: { name: "taken", kind: "user" },
        })
      ).status,
    ).toBe(409);
  });
});
