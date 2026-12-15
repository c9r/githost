// Unit and API tests in the Workers runtime (no engine: everything here avoids object reads).
import { constructed } from "./construct";
import { SELF, env } from "cloudflare:test";
import type { Role } from "../src/auth/actions";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { matchesAny } from "../src/patterns";
import { pushPolicy, reviewTarget } from "../src/policy";
import type { RepoPolicy, Subject } from "../src/auth/can";
import { decide } from "../src/auth/authorize";

/** Collaborator grants by lowercased login, as the policy keeps them. */
const grants = (
  o: Record<string, { role: Role; refs: string[] | undefined }>,
): RepoPolicy["collaborators"] => new Map(Object.entries(o));

const ADMIN = { authorization: "Bearer test-admin" };
const A = "a".repeat(40);
const B = "b".repeat(40);

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text !== "" ? JSON.parse(text) : null) as T,
    headers: res.headers,
  };
}

/** The cross-repository index is fed by queues: poll until `ok` holds (or 10 s pass). */
async function until<T>(
  f: () => Promise<T>,
  ok: (v: T) => boolean,
): Promise<T> {
  const end = Date.now() + 10_000;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** One event as `/api/events` and an agent's activity list it. */
interface FeedEvent {
  type: string;
  action: string;
  state: string;
}
interface Feed {
  events: FeedEvent[];
  cursor: string;
}

async function principal(name: string, kind = "agent", admin = false) {
  const r = await call<{ token: string }>("POST", "/api/principals", {
    name,
    kind,
    admin,
  });
  expect(r.status).toBe(201);
  return {
    name,
    token: r.json.token,
    auth: { authorization: `Bearer ${r.json.token}` },
  };
}

describe("patterns and push policy", () => {
  it("matches * within a component and ** across", () => {
    expect(matchesAny("refs/heads/agents/x/y", ["refs/heads/agents/**"])).toBe(
      true,
    );
    expect(matchesAny("refs/heads/agents/x/y", ["refs/heads/agents/*"])).toBe(
      false,
    );
    expect(matchesAny("refs/heads/main", ["main"])).toBe(true);
    expect(matchesAny("refs/tags/v1.2", ["refs/tags/v*"])).toBe(true);
    expect(matchesAny("refs/heads/mainx", ["main"])).toBe(false);
  });
  it("parses review refs", () => {
    expect(reviewTarget("refs/for/main")).toEqual({
      target: "refs/heads/main",
      topic: null,
    });
    expect(reviewTarget("refs/for/feat/x%topic=t1")).toEqual({
      target: "refs/heads/feat/x",
      topic: "t1",
    });
    expect(reviewTarget("refs/heads/main")).toBeNull();
  });
  it("enforces scope and protection", () => {
    const pol: RepoPolicy = {
      id: 1,
      owner: "acceptance",
      ownerType: "Organization",
      name: "r",
      visibility: "private",
      baseRole: null,
      collaborators: grants({
        bob: { role: "write", refs: ["refs/heads/bob/**"] },
      }),
      teams: {},
      protected: ["refs/heads/main"],
    };
    const subj = (login: string, siteAdmin = false): Subject => ({
      id: 1,
      login,
      type: "Bot",
      siteAdmin,
      owner: null,
      orgs: {},
      chain: [],
      token: null,
    });
    const acc = {
      can: (a: "contents:write", ref?: string) =>
        decide(subj("bob"), pol, a, ref),
    };
    expect(
      pushPolicy({ ref: "refs/heads/bob/x", new: A }, acc, "commit"),
    ).toBeNull();
    expect(
      pushPolicy({ ref: "refs/heads/other", new: A }, acc, "commit"),
    ).toMatch(/not permitted/);
    const admin = {
      can: (a: "contents:write", ref?: string) =>
        decide(subj("root", true), pol, a, ref),
    };
    expect(
      pushPolicy({ ref: "refs/heads/main", new: A }, admin, "commit"),
    ).toMatch(/protected/);
    expect(
      pushPolicy({ ref: "refs/for/main", new: A }, acc, "commit"),
    ).toBeNull();
    expect(
      pushPolicy({ ref: "refs/reviews/1", new: A }, admin, "commit"),
    ).toMatch(/managed/);
  });
});

describe("API", () => {
  it("authenticates, scopes visibility, and runs a review through verdicts and events", async () => {
    expect((await call("GET", "/api/me", undefined, {})).status).toBe(401);
    const alice = await principal("alice");
    const rita = await principal("rita");
    const olga = await principal("olga");
    const hana = await principal("hana", "user", true);
    expect(
      (await call("POST", "/api/principals", { name: "alice" })).status,
    ).toBe(409);
    // A person's kind is "user"; the old word isn't an alias (users-and-agents).
    expect(
      (await call("POST", "/api/principals", { name: "hal", kind: "human" }))
        .status,
    ).toBe(400);
    expect(
      (
        await call("POST", "/api/repos", {
          name: "r1",
          writers: [alice.name],
          readers: [rita.name],
          protected: ["main"],
        })
      ).status,
    ).toBe(201);

    expect(
      (await call("GET", "/api/me", undefined, rita.auth)).json,
    ).toMatchObject({
      name: "rita",
      kind: "agent",
      admin: false,
      login: "rita",
      type: "Bot",
    });
    expect(
      (await call("GET", "/api/repos", undefined, olga.auth)).json,
    ).toEqual([]);
    expect(
      (await call("GET", "/api/repos/r1", undefined, olga.auth)).status,
    ).toBe(404);
    expect(
      (
        await call<{ protected: string[] }>(
          "GET",
          "/api/repos/r1",
          undefined,
          rita.auth,
        )
      ).json.protected,
    ).toEqual(["refs/heads/main"]);
    expect(
      (
        await call(
          "PUT",
          "/api/repos/r1/protected",
          { patterns: [] },
          alice.auth,
        )
      ).status,
    ).toBe(403);

    // Open a review as alice directly in the repo's DO (a push would need the engine).
    const stub = await constructed(repoStub(env, "acceptance/r1"));
    const { review } = await stub.propose(
      { repo: "r1", name: "alice", kind: "agent" },
      {
        target: "refs/heads/main",
        topic: "",
        head: A,
        title: "t",
        description: null,
        reason: "push",
      },
    );
    const again = await stub.propose(
      { repo: "r1", name: "alice", kind: "agent" },
      {
        target: "refs/heads/main",
        topic: "",
        head: B,
        title: "t",
        description: null,
        reason: "push",
      },
    );
    expect(again.created).toBe(false);
    expect(again.review.revision).toBe(2);
    const refs = (
      await call<unknown[]>("GET", "/api/repos/r1/refs", undefined, rita.auth)
    ).json;
    // refs/reviews/<n> is internal: the API lists no refs for a repository with only a pull request.
    expect(refs).toEqual([]);

    // The old review routes (removed in v0.3.0) answer 404; the pull request routes serve them.
    expect(
      (await call("GET", "/api/repos/r1/reviews", undefined, rita.auth)).status,
    ).toBe(404);
    expect(
      (
        await call(
          "POST",
          `/api/repos/r1/reviews/${review.id}/verdicts`,
          { verdict: "approve" },
          hana.auth,
        )
      ).status,
    ).toBe(404);
    expect(
      (await call("GET", "/api/reviews", undefined, rita.auth)).status,
    ).toBe(404);

    const v = `/api/repos/r1/pulls/${review.id}/reviews`;
    // The author never approves (the store's rule: 422); a reader may not review (403).
    expect(
      (await call("POST", v, { event: "APPROVE" }, alice.auth)).status,
    ).toBe(422);
    expect(
      (await call("POST", v, { event: "APPROVE" }, rita.auth)).status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          `/api/repos/r1/issues/${review.id}/comments`,
          { body: "redo it" },
          rita.auth,
        )
      ).status,
    ).toBe(201);

    // A human signs in; the cookie works for GET and same-origin JSON POST, not cross-site.
    const s = await call<{ session: string }>(
      "POST",
      "/api/session",
      { name: "hana", token: hana.token },
      {},
    );
    expect(s.status).toBe(201);
    expect(s.headers.get("set-cookie")).toMatch(/githost_session=.*HttpOnly/);
    const cookie = { cookie: `githost_session=${s.json.session}` };
    expect(
      (await call<{ kind: string }>("GET", "/api/me", undefined, cookie)).json
        .kind,
    ).toBe("user");
    expect(
      (
        await call(
          "POST",
          v,
          { event: "REQUEST_CHANGES", body: "no" },
          { ...cookie, origin: "http://evil" },
        )
      ).status,
    ).toBe(403);
    const rej = await call<{ state: string }>(
      "POST",
      v,
      { event: "REQUEST_CHANGES", body: "no" },
      cookie,
    );
    expect(rej.status).toBe(200);
    expect(rej.json.state).toBe("CHANGES_REQUESTED");
    const pr = (
      await call<{ number: number; review_state: string }[]>(
        "GET",
        "/api/repos/r1/pulls?state=all",
        undefined,
        rita.auth,
      )
    ).json.find((p) => p.number === review.id);
    expect(pr?.review_state).toBe("rejected");
    // main is protected (the migrated rule: an approval of the head, by the merger): unapproved,
    // the merge is blocked before any engine call.
    const m = await call<{ merge_blockers: unknown[] }>(
      "PUT",
      `/api/repos/r1/pulls/${review.id}/merge`,
      {},
      cookie,
    );
    expect(m.status).toBe(405);
    expect(m.json.merge_blockers.length).toBeGreaterThan(0);

    // Events: everything, in order; last=N; cursor; outsiders see none. One event per act, from
    // the pull_request family; a pull request's internal refs/reviews/<n> moves emit no
    // ref.updated, and the deprecated review.* aliases are gone (docs/API.md, Events).
    const t0 = Date.now();
    const all = (
      await until(
        () => call<Feed>("GET", "/api/events", undefined, rita.auth),
        (r) => r.json.events.length >= 4,
      )
    ).json;
    console.log(`index lag: ${Date.now() - t0} ms`);
    const types = all.events.map((e) => e.type);
    expect(
      types.filter((t) => t.startsWith("review.") || t === "ref.updated"),
    ).toEqual([]);
    expect(
      all.events.filter((e) => e.type === "pull_request").map((e) => e.action),
    ).toEqual(["opened", "synchronize"]);
    expect(
      (
        await call<Feed>(
          "GET",
          "/api/events?types=review.opened,review.verdict",
          undefined,
          rita.auth,
        )
      ).json.events,
    ).toEqual([]);
    const last2 = (
      await call<Feed>("GET", "/api/events?last=2", undefined, rita.auth)
    ).json;
    expect(last2.events.map((e) => e.type)).toEqual(types.slice(-2));
    // last=N puts the cursor at the feed's head, so nothing matching is newer than either cursor.
    expect(
      (
        await call<Feed>(
          "GET",
          `/api/events?after=${last2.cursor}`,
          undefined,
          rita.auth,
        )
      ).json.events,
    ).toEqual([]);
    expect(
      (
        await call<Feed>(
          "GET",
          `/api/events?after=${all.cursor}`,
          undefined,
          rita.auth,
        )
      ).json.events,
    ).toEqual([]);
    expect(
      (await call<Feed>("GET", "/api/events", undefined, olga.auth)).json
        .events,
    ).toEqual([]);
    const act = (
      await call<Feed>("GET", "/api/agents/hana/activity", undefined, rita.auth)
    ).json;
    expect(
      act.events
        .filter((e) => e.type.startsWith("pull_request_review"))
        .map((e) => [e.type, e.state]),
    ).toEqual([["pull_request_review", "CHANGES_REQUESTED"]]);
    expect(act.events.some((e) => e.type.startsWith("review."))).toBe(false);

    // Rotation and revocation.
    expect(
      (await call("POST", "/api/principals/rita/token", undefined, olga.auth))
        .status,
    ).toBe(403);
    const rot = await call<{ token: string }>(
      "POST",
      "/api/principals/rita/token",
      undefined,
      rita.auth,
    );
    expect(rot.status).toBe(201);
    expect((await call("GET", "/api/me", undefined, rita.auth)).status).toBe(
      401,
    );
    const rita2 = { authorization: `Bearer ${rot.json.token}` };
    expect((await call("GET", "/api/me", undefined, rita2)).status).toBe(200);
    expect(
      (await call("DELETE", "/api/principals/rita/token", undefined, rita2))
        .status,
    ).toBe(403);
    expect((await call("DELETE", "/api/principals/rita/token")).status).toBe(
      204,
    );
    expect((await call("GET", "/api/me", undefined, rita2)).status).toBe(401);
    const listed = (
      await call<{ name: string; revoked: boolean }[]>("GET", "/api/agents")
    ).json.find((a) => a.name === "rita");
    expect(listed?.revoked).toBe(true);
    expect((await call("DELETE", "/api/principals/nobody/token")).status).toBe(
      404,
    );

    await call("DELETE", "/api/session", undefined, cookie);
    expect((await call("GET", "/api/me", undefined, cookie)).status).toBe(401);
  });
});
