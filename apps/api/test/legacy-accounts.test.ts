// main's account-making routes at main's paths, as scripts/backup.ts's restore calls them
// (src/rest/legacy-accounts-ops.ts; program tests/parity/backup.ts B-25).
import { describe, expect, it } from "vitest";
import { MADE_ACCOUNT_ID, claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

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
    expect(base.body).toEqual({ base: "write" });
    expect(await claimAt(base, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("gives an ownerless organization main's default base role, read", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/orgs", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { name: "octo-labs" },
    });
    expect(r.status).toBe(201);
    expect(w.sent.at(-1)?.body).toEqual({ base: "read" });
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
