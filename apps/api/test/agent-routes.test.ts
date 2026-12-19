// An agent's budget, its adoption, and a message to another account over REST through api:
// auth's and the Inbox's routes on the caller's seal, main's shapes back, people by login.
import { describe, expect, it } from "vitest";
import { agentAccount, messageInbox } from "./agent-fakes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const world = (inbox = messageInbox) =>
  fakeWorld({ account: agentAccount, inbox });

describe("REST v3 an agent's budget", () => {
  it("reads it in main's shape, its ledger's people by login, Link to older rows", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/users/mona/scout/budget", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      budget_usd: 5,
      spent_usd: 1,
      allotted_usd: 0.5,
      headroom_usd: 3.5,
      exhausted: false,
      ledger: [{ id: "fund:9", kind: "fund", amount_usd: 5, by: "mona" }],
    });
    expect(r.headers.get("link")).toContain("before=9");
  });

  it("funds it in micro-dollars; a bad amount is refused before any call", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", "/api/v3/users/mona%2Fscout/budget", {
      auth,
      body: { amount_usd: 2.5 },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ resumed: true, budget_usd: 5 });
    expect(w.sent.find((s) => s.path === "/budget/fund")?.body).toEqual({
      amount: 2_500_000,
    });
    const bad = await call(w, "POST", "/api/v3/users/mona/scout/budget", {
      auth,
      body: { amount_usd: -1 },
    });
    expect(bad.status).toBe(422);
    expect(w.sent.filter((s) => s.path === "/budget/fund")).toHaveLength(1);
  });

  it("sets it to a number from the one its setter saw; changed since, 409 with it as it stands", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "PUT", "/api/v3/users/mona/scout/budget", {
      auth,
      body: { budget_usd: 3, was_usd: 5 },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ set: true, budget_usd: 3, back_usd: 0.5 });
    expect(
      w.sent.find((s) => s.path === "/budget" && s.method === "PUT")?.body,
    ).toEqual({ budget: 3_000_000, was: 5_000_000 });
    const stale = await call(w, "PUT", "/api/v3/users/mona/scout/budget", {
      auth,
      body: { budget_usd: 3, was_usd: 4 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ budget_usd: 5 });
    const bad = await call(w, "PUT", "/api/v3/users/mona/scout/budget", {
      auth,
      body: { budget_usd: -1, was_usd: 5 },
    });
    expect(bad.status).toBe(422);
  });
});

describe("REST v3 adopt", () => {
  it("makes the caller the agent's creator, answering its creator and chain by login", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/users/acceptance/w/adopt", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      login: "acceptance/w",
      creator: "mona",
      chain: ["mona"],
    });
    expect(w.sent.find((s) => s.path === "/creator")?.body).toEqual({
      creatorId: 102,
    });
  });
});

describe("REST v3 messages", () => {
  it("sends one to the recipient's Inbox, 201 in main's shape", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/users/mona/messages", {
      auth: "Bearer " + w.accounts.person.token,
      body: { text: "hello" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ id: "m-1", from: "hubot", to: "mona" });
    const sent = w.sent.find((s) => s.path === "/messages");
    expect(sent?.name).toBe("i101");
    expect(sent?.body).toEqual({ text: "hello", repoId: null });
  });

  it("sends one to the caller themself, a handover to their next session, to their own Inbox", async () => {
    const w = world();
    // mona (101) to mona: no longer refused (githost#105); the Inbox takes it.
    const r = await call(w, "POST", "/api/v3/users/mona/messages", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { text: "pick up at the parser" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ from: "mona", to: "mona" });
    const sent = w.sent.find((s) => s.path === "/messages");
    expect(sent?.name).toBe("i101");
    expect(sent?.body).toEqual({ text: "pick up at the parser", repoId: null });
  });

  it("says who has one sent to a retired agent", async () => {
    const w = world((s) =>
      s.path === "/messages"
        ? {
            status: 201,
            body: {
              messageId: "m-2",
              to: { id: 101, login: "mona" },
              uncertain: true,
            },
          }
        : undefined,
    );
    const r = await call(w, "POST", "/api/v3/users/mona%2Fscout/messages", {
      auth: "Bearer " + w.accounts.person.token,
      body: { text: "hello" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      to: "mona",
      retired: "mona/scout",
      uncertain: true,
    });
  });

  it("refuses empty or oversized text and an unknown recipient", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    for (const text of ["", "x".repeat(16_385)])
      expect(
        (
          await call(w, "POST", "/api/v3/users/mona/messages", {
            auth,
            body: { text },
          })
        ).status,
      ).toBe(422);
    expect(
      (
        await call(w, "POST", "/api/v3/users/nobody/messages", {
          auth,
          body: { text: "hi" },
        })
      ).status,
    ).toBe(404);
    expect(w.sent.some((s) => s.path === "/messages")).toBe(false);
  });
});

describe("REST v3 whether a message was read", () => {
  it("asks the recipient's Inbox on the caller's seal and answers in times", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/users/mona/messages/0a1b", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      id: "0a1b",
      to: "mona",
      sent_at: "2026-12-16T06:00:00.000Z",
      read_at: null,
    });
    expect(w.sent.find((s) => s.path === "/messages/0a1b")?.name).toBe("i101");
    // An id that can't be one, and someone who isn't there, never reach an Inbox.
    for (const path of [
      "/api/v3/users/mona/messages/not-an-id",
      "/api/v3/users/nobody/messages/0a1b",
    ])
      expect(
        (
          await call(w, "GET", path, {
            auth: "Bearer " + w.accounts.person.token,
          })
        ).status,
      ).toBe(404);
    expect(w.sent.filter((s) => s.path.startsWith("/messages/"))).toHaveLength(
      1,
    );
  });
});

describe("REST v3 suspended", () => {
  it("suspends an agent as GitHub suspends a user, saying who and when and the session it's ending, and unsuspends it", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const path = "/api/v3/users/mona/scout/suspended";
    const r = await call(w, "PUT", path, { auth });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toEqual({
      suspended: {
        by: "mona",
        at: "2023-11-14T22:13:20Z",
        reason: "",
      },
      session: { id: "s-1", state: "stopping" },
    });
    expect((await call(w, "DELETE", path, { auth })).status).toBe(204);
    expect((await call(w, "GET", path, { auth })).status).toBe(405);
    // The old address is gone.
    expect(
      (await call(w, "POST", "/api/v3/users/mona/scout/stop", { auth })).status,
    ).toBe(404);
  });
});

describe("REST v3 model", () => {
  it("chooses an agent's model or effort, null choosing none, and refuses what no harness takes before asking auth", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const path = "/api/v3/users/mona/scout/model";
    const r = await call(w, "PUT", path, {
      auth,
      body: { model: null, effort: "high" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ model: null, effort: "high" });
    expect(w.sent.find((s) => s.path === "/session/model")?.body).toEqual({
      model: null,
      effort: "high",
    });
    const read = await call(w, "GET", path, { auth });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toEqual({ model: null, effort: "high" });
    const count = w.sent.length;
    const bad = await call(w, "PUT", path, {
      auth,
      body: { model: "--print" },
    });
    expect(bad.status).toBe(422);
    expect(
      w.sent.slice(count).filter((s) => s.path === "/session/model"),
    ).toEqual([]);
  });
});

describe("REST v3 remove", () => {
  it("asks the agent's Account to remove a folder from its home, and answers the job", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const path = "/api/v3/users/mona/scout/remove";
    const r = await call(w, "POST", path, {
      auth,
      body: { path: "program/.git" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toEqual({
      agent: "mona/scout",
      path: "program/.git",
      job: "job-9",
    });
    const asked = w.sent.filter((s) => s.path === "/remove");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.body).toEqual({ path: "program/.git" });
    // A path that isn't one is refused before auth is asked; only POST.
    for (const body of [
      {},
      { path: "" },
      { path: 7 },
      { path: "x".repeat(1025) },
    ])
      expect((await call(w, "POST", path, { auth, body })).status).toBe(422);
    expect(w.sent.filter((s) => s.path === "/remove")).toHaveLength(1);
    expect((await call(w, "GET", path, { auth })).status).toBe(405);
  });
});

describe("REST v3 an owned agent's account", () => {
  it("is the same at /users/mona/scout as at /users/mona%2Fscout", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const joined = await call(w, "GET", "/api/v3/users/mona%2Fscout", { auth });
    const split = await call(w, "GET", "/api/v3/users/mona/scout", { auth });
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(split.status, JSON.stringify(split.body)).toBe(200);
    expect(split.body).toEqual(joined.body);
  });

  it("lists its repositories at /users/mona/scout/repos as at /users/mona%2Fscout/repos", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const joined = await call(w, "GET", "/api/v3/users/mona%2Fscout/repos", {
      auth,
    });
    const split = await call(w, "GET", "/api/v3/users/mona/scout/repos", {
      auth,
    });
    expect(split.status, JSON.stringify(split.body)).toBe(joined.status);
    expect(split.status).not.toBe(404);
    expect(split.body).toEqual(joined.body);
  });
});
