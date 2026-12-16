// Decisions on REST v3 and the decisions asked of the caller, through api (rest/decisions-ops.ts):
// who may read, ask or act is the Repo's on the caller's seal (tested in repo); here, what api and
// rest add: logins become ids before the Repo is asked, 401 before any Domain, 422 for a malformed
// body, the user list kept to repositories the caller reads now, and each route's bound.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin/decisions";
const MONA = 101;

const bound = (method: string, path: string): number =>
  API_ROUTES.find((r) => r.method === method && r.path === path)?.subrequests ??
  0;

/** A decision as the Repo answers it: asked of mona by mona, on pull 3. */
const decision = (over: Record<string, unknown> = {}) => ({
  id: 7,
  kind: "ask",
  subject: 3,
  ref: "main",
  title: "Ship it",
  question: "Ship it?",
  state: "open",
  askedBy: { accountId: MONA, ownerId: null },
  askedOf: MONA,
  holder: MONA,
  chain: [],
  author: null,
  decidedBy: null,
  decidedAt: null,
  note: null,
  counts: null,
  head: null,
  createdAt: 1,
  updatedAt: 2,
  viewer: null,
  ...over,
});

/** The Repo's decisions routes, answered as the Repo would. */
const repo = (s: Sent) => {
  const path = s.path.split("?")[0];
  if (path === "/decisions" && s.method === "GET")
    return { status: 200, body: { items: [decision()], total: 1, v: 1 } };
  if (path === "/decisions" && s.method === "POST")
    return { status: 201, body: decision() };
  if (path === "/decisions/7") return { status: 200, body: decision() };
  return undefined;
};

const repoCalls = (sent: readonly Sent[]) =>
  sent.filter((s) => s.to === "repo" && s.path.startsWith("/decisions"));

describe("/repos/:owner/:repo/decisions", () => {
  it("lists as the caller, a `for` login read as its id, with GitHub's users and X-Total-Count", async () => {
    const w = fakeWorld({ repo });
    const r = await call(w, "GET", PIN + "?for=mona&state=all", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-total-count")).toBe("1");
    expect(r.body).toMatchObject([
      {
        id: 7,
        kind: "ask",
        subject: { type: "PullRequest", number: 3, title: "Ship it" },
        asked_of: { login: "mona", id: MONA },
        holder: { login: "mona" },
      },
    ]);
    const asked = repoCalls(w.sent);
    expect(asked.map((s) => s.method)).toEqual(["GET"]);
    expect(asked[0]?.path).toContain("for=" + String(MONA));
    expect(asked[0]?.path).toContain("state=all");
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/v3/repos/:owner/:repo/decisions"),
    );
  });

  it("refuses a bad filter 422 before the Repo", async () => {
    const w = fakeWorld({ repo });
    const auth = "Bearer " + w.accounts.person.token;
    for (const q of ["?state=done", "?kind=vote", "?subject=x"]) {
      const r = await call(w, "GET", PIN + q, { auth });
      expect([q, r.status]).toEqual([q, 422]);
    }
    expect(repoCalls(w.sent)).toEqual([]);
  });

  it("asks as the caller, asked_of read as its id: 201; anonymous 401 and a malformed ask 422 before any Domain", async () => {
    const w = fakeWorld({ repo });
    const auth = "Bearer " + w.accounts.person.token;
    const anon = await call(w, "POST", PIN, {
      body: { kind: "ask", subject: 3, asked_of: "mona", question: "?" },
    });
    expect(anon.status).toBe(401);
    for (const body of [
      { kind: "review", subject: 3, asked_of: "mona" },
      { kind: "ask", subject: 3, asked_of: "mona" },
      { kind: "ask", subject: 0, asked_of: "mona", question: "?" },
      { kind: "merge", subject: 3 },
    ]) {
      const bad = await call(w, "POST", PIN, { auth, body });
      expect([body, bad.status]).toEqual([body, 422]);
    }
    expect(repoCalls(w.sent)).toEqual([]);
    const unknown = await call(w, "POST", PIN, {
      auth,
      body: { kind: "merge", subject: 3, asked_of: "nobody-here" },
    });
    expect(unknown.status).toBe(422);
    expect(repoCalls(w.sent)).toEqual([]);
    const before = w.subrequests();
    const made = await call(w, "POST", PIN, {
      auth,
      body: { kind: "ask", subject: 3, asked_of: "mona", question: "Ship it?" },
    });
    expect(made.status).toBe(201);
    expect(repoCalls(w.sent).at(-1)?.body).toEqual({
      kind: "ask",
      subject: 3,
      askedOf: MONA,
      question: "Ship it?",
    });
    expect(w.subrequests() - before).toBeLessThanOrEqual(
      bound("POST", "/api/v3/repos/:owner/:repo/decisions"),
    );
  });

  it("acts as the caller: a delegate's login read as its id, `asker` passed on; a bad action 422 first", async () => {
    const w = fakeWorld({ repo });
    const auth = "Bearer " + w.accounts.person.token;
    const bad = await call(w, "POST", PIN + "/7", {
      auth,
      body: { action: "veto" },
    });
    expect(bad.status).toBe(422);
    expect(repoCalls(w.sent)).toEqual([]);
    const handed = await call(w, "POST", PIN + "/7", {
      auth,
      body: { action: "delegate", to: "mona", note: "yours" },
    });
    expect(handed.status).toBe(200);
    expect(repoCalls(w.sent).at(-1)?.body).toEqual({
      action: "delegate",
      to: MONA,
      note: "yours",
    });
    await call(w, "POST", PIN + "/7", {
      auth,
      body: { action: "delegate", to: "asker" },
    });
    expect(repoCalls(w.sent).at(-1)?.body).toMatchObject({ to: "asker" });
    // The docs' spelling, "@asker", is the asker too, never a login to look up.
    const atAsker = await call(w, "POST", PIN + "/7", {
      auth,
      body: { action: "delegate", to: "@asker" },
    });
    expect(atAsker.status).toBe(200);
    expect(repoCalls(w.sent).at(-1)?.body).toMatchObject({ to: "asker" });
    // A merge decision's ref is the full ref, as the docs give it.
    expect(atAsker.body).toMatchObject({ ref: "refs/heads/main" });
    // Feedback's note is the review's body: it carries whom it names.
    const note = "@mona and @acceptance/core, see the header";
    await call(w, "POST", PIN + "/7", {
      auth,
      body: { action: "feedback", note },
    });
    expect(repoCalls(w.sent).at(-1)?.body).toEqual({
      action: "feedback",
      note,
      mentions: [MONA],
      mentionedTeams: ["core"],
    });
    const one = await call(w, "GET", PIN + "/7", { auth });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: 7 });
    expect(JSON.stringify(one.body)).toMatch(/\/decisions\/7"/);
    const notId = await call(w, "GET", PIN + "/x", { auth });
    expect(notId.status).toBe(404);
  });
});

describe("GET /api/user/decisions", () => {
  /** The Inbox holds decisions in 501 (acceptance/pin, readable) and 777 (not readable). */
  const inbox = (s: Sent) => {
    if (s.path.startsWith("/decisions/repos"))
      return { status: 200, body: { repoIds: [501, 777], more: true } };
    if (s.path.startsWith("/decisions"))
      return {
        status: 200,
        body: {
          decisions: [
            {
              repoId: 501,
              path: "projects/p/decisions/ship.md",
              v: 1,
              open: true,
              askedAt: 1,
              card: { kind: "file", title: "Ship?" },
            },
          ],
          total: 1,
        },
      };
    return undefined;
  };

  it("lists only repositories the caller reads now, by their current names", async () => {
    const w = fakeWorld({ inbox });
    const r = await call(w, "GET", "/api/user/decisions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      items: [
        {
          kind: "file",
          title: "Ship?",
          repo: "acceptance/pin",
          path: "projects/p/decisions/ship.md",
        },
      ],
      total: 1,
      incomplete_results: true,
    });
    expect(JSON.stringify(r.body)).toContain(
      '/acceptance/pin/decisions/projects/p/decisions/ship.md"',
    );
    const page = w.sent.find(
      (s) =>
        s.to === "inbox" &&
        s.path.startsWith("/decisions") &&
        !s.path.startsWith("/decisions/repos"),
    );
    // Only the readable one is asked for: 777 never reaches the Inbox's page.
    expect(decodeURIComponent(page?.path ?? "")).toContain("repoIds=501");
    expect(decodeURIComponent(page?.path ?? "")).not.toContain("777");
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/user/decisions"),
    );
  });

  it("asks the Inbox for no page when none is readable, and refuses the anonymous 401", async () => {
    const w = fakeWorld({
      inbox: (s) =>
        s.path.startsWith("/decisions/repos")
          ? { status: 200, body: { repoIds: [777], more: false } }
          : undefined,
    });
    const r = await call(w, "GET", "/api/user/decisions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.body).toEqual({ items: [], total: 0, incomplete_results: false });
    expect(
      w.sent.filter(
        (s) => s.to === "inbox" && !s.path.startsWith("/decisions/repos"),
      ),
    ).toEqual([]);
    const anon = await call(fakeWorld(), "GET", "/api/user/decisions", {});
    expect(anon.status).toBe(401);
    const closed = await call(w, "GET", "/api/user/decisions?state=closed", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(closed.status).toBe(422);
  });
});
