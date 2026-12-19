// A container start's codespace secrets at api (src/runner/secrets-ops.ts): the agent, its person and its
// repository come from auth alone, on the engine's claim for that container; each level's keys object is
// asked on api's own `codespaces-start` claim; the nearer level's name wins; a secret with a place carries
// no box. What each keys object answers is repo's (apps/repo/src/codespaces).
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const CLAIM = "Bearer v2.engine-claim.signature";
const OWNER = 9;
const AGENT = 2 ** 40 + 77;
const PATH = "/api/runner/secrets";
const HEADERS = { "x-githost-owner": String(OWNER) };
const PLACE = {
  hosts: ["registry.npmjs.org"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: null,
};

interface Start {
  readonly repo: string | null;
  readonly remoteControl?: boolean;
  /** Whether R's Repo says the agent may write it (default yes). */
  readonly mayWrite?: boolean;
}

/** auth at the owner: the agent's start, as POST /runner/start-secrets answers it, on the claim alone. */
const account =
  (start: Start) =>
  (s: Sent): Answer | undefined => {
    if (s.path !== "/runner/start-secrets") return undefined;
    if (s.authorization !== CLAIM)
      return { status: 401, body: { type: "claims-invalid", message: "No" } };
    return {
      status: 200,
      body: {
        agentId: AGENT,
        ownerId: OWNER,
        personId: 101,
        chain: [101],
        repo: start.repo,
        remoteControl: start.remoteControl ?? false,
        remoteControlBy: start.remoteControl === true ? 101 : null,
      },
    };
  };

const secret = (name: string, box: string | null, place: unknown = null) => ({
  name,
  box,
  place,
  updatedAt: 1,
});

/** Each level's object: the repository's (r501), its org's (a1, acceptance), the person's (a101). */
function keys(s: Sent): Answer | undefined {
  if (s.path === "/codespaces/use")
    return {
      status: 200,
      body:
        s.name === "r501"
          ? { may: true, box: "b1.held", place: PLACE }
          : { may: false, message: "MINE isn't held back any more" },
    };
  if (s.path !== "/codespaces/start") return undefined;
  const by: Record<string, unknown[]> = {
    r501: [secret("SHARED", "b1.repo"), secret("NPM_TOKEN", null, PLACE)],
    a1: [secret("SHARED", "b1.org"), secret("ORG_ONLY", "b1.org-only")],
    a101: [
      secret("SHARED", "b1.user"),
      secret("ORG_ONLY", "b1.user-org"),
      secret("MINE", "b1.mine"),
    ],
  };
  const secrets = by[s.name];
  return secrets === undefined
    ? { status: 404, body: { message: "none" } }
    : { status: 200, body: { secrets } };
}

/** R's Repo: whether the agent may write it, as it stands (POST /codespaces/may-write). */
const repo =
  (start: Start) =>
  (s: Sent): Answer | undefined =>
    s.path === "/codespaces/may-write"
      ? { status: 200, body: { may: start.mayWrite ?? true } }
      : undefined;

const world = (start: Start) =>
  fakeWorld({ account: account(start), keys, repo: repo(start) });

describe("a container start's codespace secrets", () => {
  it("are each level's, the repository's over the org's over the person's, a name once, on api's own claim", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toEqual({
      secrets: [
        {
          name: "MINE",
          level: "user",
          scope: "a101",
          box: "b1.mine",
          standIn: null,
        },
        {
          name: "NPM_TOKEN",
          level: "repository",
          scope: "r501",
          box: null,
          // No shape kept (a secret held back before 0002): the stand-in says nothing of the key.
          standIn: {
            secret: "r501:NPM_TOKEN",
            where: PLACE,
            shape: { prefix: "", length: 40, alphabet: "base62" },
          },
        },
        {
          name: "ORG_ONLY",
          level: "organization",
          scope: "a1",
          box: "b1.org-only",
          standIn: null,
        },
        {
          name: "SHARED",
          level: "repository",
          scope: "r501",
          box: "b1.repo",
          standIn: null,
        },
      ],
      more: false,
      remoteControl: false,
    });
    const asked = w.sent.filter((s) => s.to === "keys");
    expect(asked.map((s) => [s.name, s.method, s.path, s.body])).toEqual(
      ["r501", "a1", "a101"].map((name) => [
        name,
        "POST",
        "/codespaces/start",
        { repoId: 501, private: false, agentId: AGENT },
      ]),
    );
    for (const s of asked) {
      expect(s.authorization).not.toBe(CLAIM);
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "codespaces-start",
        acting: "for",
      });
    }
    const may = w.sent.filter((s) => s.path === "/codespaces/may-write");
    expect(may.map((s) => s.body)).toEqual([{ ownerId: OWNER, chain: [101] }]);
    expect(await claimAt(may[0]!, "repo")).toEqual({
      iss: "api",
      purpose: "codespaces-start",
      acting: "for",
    });
    // auth (1), the directory (1), R's Repo (1), and three keys objects.
    expect(w.subrequests()).toBe(6);
  });

  it("asks only the person's for a goal with no repository, and says Remote Control as auth read it", async () => {
    const w = world({ repo: null, remoteControl: true });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    expect(w.sent.filter((s) => s.to === "keys").map((s) => s.name)).toEqual([
      "a101",
    ]);
    expect(w.sent.find((s) => s.to === "keys")?.body).toEqual({
      repoId: null,
      private: false,
      agentId: AGENT,
    });
    expect(r.body).toMatchObject({ remoteControl: true });
  });

  it("gives a goal at a repository the agent may not write neither its secrets nor its org's", async () => {
    const w = world({ repo: "acceptance/pin", mayWrite: false });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    const asked = w.sent.filter((s) => s.to === "keys");
    expect(asked.map((s) => s.name)).toEqual(["a101"]);
    expect(asked[0]?.body).toEqual({
      repoId: null,
      private: false,
      agentId: AGENT,
    });
    expect(r.body).toMatchObject({
      secrets: [
        { name: "MINE", level: "user" },
        { name: "ORG_ONLY", level: "user" },
        { name: "SHARED", level: "user" },
      ],
    });
  });

  it("asks no organization for a person's repository, nor any level for one that isn't there", async () => {
    const w = world({ repo: "nobody/nothing" });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    expect(w.sent.filter((s) => s.to === "keys").map((s) => s.name)).toEqual([
      "a101",
    ]);
  });

  it("is refused before any keys object for anyone but the engine's claim at an owner", async () => {
    const w = world({ repo: "acceptance/pin" });
    const person = "Bearer " + w.accounts.person.token;
    for (const sent of [
      { auth: person, headers: HEADERS },
      { auth: CLAIM },
      { auth: CLAIM, headers: { "x-githost-owner": "9e3" } },
    ])
      expect((await call(w, "POST", PATH, sent)).status).toBe(404);
    // A claim auth doesn't take: refused, and its address charged, but never a keys object asked.
    const forged = await call(w, "POST", PATH, {
      auth: "Bearer v2.forged.signature",
      headers: HEADERS,
    });
    expect(forged.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
  });
});

describe("a held-back secret's use at the key door", () => {
  const USE = "/api/runner/secrets/use";

  it("asks the one level the stand-in names, by the start's own rule: 4 calls", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toEqual({ may: true, box: "b1.held", place: PLACE });
    const asked = w.sent.filter((s) => s.to === "keys");
    expect(asked.map((s) => [s.name, s.path, s.body])).toEqual([
      [
        "r501",
        "/codespaces/use",
        { repoId: 501, private: false, agentId: AGENT, name: "NPM_TOKEN" },
      ],
    ]);
    // auth (1), the directory (1), R's Repo (1), the one keys object.
    expect(w.subrequests()).toBe(4);
  });

  it("refuses a level the start no longer reads, without asking it", async () => {
    const w = world({ repo: "acceptance/pin", mayWrite: false });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ may: false });
    expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
  });

  it("judges a shadowed level by that level's own rule, and refuses anyone else's unasked", async () => {
    // The start put the repository's NPM_TOKEN in the machine. An id the machine writes itself gets only what
    // already applies to this agent: the person's same-named secret is asked of the person's level, as a start
    // asks it (the agent's own id, so a deselected agent is refused there)...
    const w = world({ repo: "acceptance/pin" });
    const use = (secret: string) =>
      call(w, "POST", USE, {
        auth: CLAIM,
        headers: HEADERS,
        body: { secret },
      });
    await use("a101:NPM_TOKEN");
    const asked = () => w.sent.filter((s) => s.to === "keys");
    expect(asked().map((s) => [s.name, s.path, s.body])).toEqual([
      [
        "a101",
        "/codespaces/use",
        { repoId: 501, private: false, agentId: AGENT, name: "NPM_TOKEN" },
      ],
    ]);
    // ...and another repository's, another person's or another organization's is never asked for at all.
    for (const secret of ["r502:NPM_TOKEN", "a102:NPM_TOKEN", "a2:NPM_TOKEN"])
      expect((await use(secret)).body).toMatchObject({ may: false });
    expect(asked()).toHaveLength(1);
  });

  it("passes a level's refusal on, in its words, and refuses an id of no known form", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "a101:MINE" },
    });
    expect(r.body).toEqual({
      may: false,
      message: "MINE isn't held back any more",
    });
    const bad = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r12.7" },
    });
    expect(bad.body).toMatchObject({ may: false });
  });

  it("answers only the engine's claim for that container", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: "Bearer someone-else",
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status).not.toBe(200);
  });
});
