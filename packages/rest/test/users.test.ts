import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AGENTS_FIXTURES } from "@githost/auth/fixtures/agents";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, accountRepos, getUser, userRepos } from "../src/users.ts";
import {
  AGENT,
  DOCS,
  MONA,
  ORG,
  ORIGIN,
  SCOUT,
  SECRET,
  WEB,
  mona,
  stranger,
  total,
  within,
  RETIRED_AGENT,
  world,
} from "./fakes.ts";

const isNotFound = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404 && e.type === "not-found";

void describe("getUser", () => {
  void it("answers a person's full user from their Account", async () => {
    const { deps, counts } = world();
    const u = await getUser(deps, "MONA");
    assert.equal(u.login, "mona");
    assert.equal(u.id, MONA);
    assert.equal(u.type, "User");
    assert.equal("name" in u ? u.name : undefined, "Mona");
    assert.equal(u.url, ORIGIN + "/api/v3/users/mona");
    within(counts, BOUNDS.getUser, 2);
  });
  void it("answers an organization as anyone sees it", async () => {
    const { deps, counts } = world(mona);
    const o = await getUser(deps, "octo-org");
    assert.equal(o.type, "Organization");
    assert.equal(o.id, ORG);
    assert.equal("viewer_role" in o, false);
    within(counts, BOUNDS.getUser, 2);
  });
  void it("resolves an owned agent by owner/name, with its tree as auth shows it to the far", async () => {
    const { deps, counts } = world(stranger);
    const a = await getUser(deps, "mona/helper");
    assert.equal(a.login, "mona/helper");
    assert.equal(a.id, AGENT);
    assert.equal(a.type, "Bot");
    assert.deepEqual("agent_owner" in a ? a.agent_owner : undefined, {
      login: "mona",
      type: "User",
    });
    // auth's far tree: its creator and chain named, no grant and no narrowings.
    assert.deepEqual("creator" in a ? a.creator : undefined, {
      login: "mona",
      id: MONA,
    });
    assert.deepEqual("chain" in a ? a.chain : undefined, [
      { login: "mona", id: MONA, type: "User" },
    ]);
    assert.equal("cascade" in a ? a.cascade : undefined, null);
    assert.equal("stopped" in a ? a.stopped : undefined, null);
    assert.equal("retired_at" in a, false);
    assert.equal("grant" in a, false);
    assert.equal("narrowed" in a, false);
    assert.equal("narrowed_truncated" in a, false);
    within(counts, BOUNDS.getUser, 4);
  });
  void it("shows its owner the near tree: the grant in the gateway's wire names", async () => {
    const { deps, counts } = world(mona);
    const a = await getUser(deps, "mona/helper");
    assert.deepEqual("grant" in a ? a.grant : undefined, {
      permissions: { contents: "read" },
      repositories: "all",
      refs: null,
      paths: null,
      expires_at: null,
    });
    assert.deepEqual("narrowed" in a ? a.narrowed : undefined, []);
    assert.equal("narrowed_truncated" in a, false);
    within(counts, BOUNDS.getUser, 4);
  });
  void it("names a near tree's repositories, agents and limiters in the one batch", async () => {
    const near = AGENTS_FIXTURES.treeNear.answer;
    const at = Date.UTC(2026, 0, 3);
    const { deps, counts } = world(mona, {
      nearTree: {
        ...near,
        creatorId: SCOUT,
        // The agent's creator, then the creator's: an agent the index hasn't is left out.
        chain: [SCOUT, AGENT + 99, MONA],
        retired: { at, by: "mona", returned: 1_500_000 },
        cascade: {
          kind: "retire",
          startedAt: at,
          phase: "work",
          childrenMoved: 2,
          itemsHanded: 1,
        },
        stopped: { reason: "creator_left", orgId: ORG },
        grant: {
          grant: {
            scopes: { contents: "write" },
            repos: [WEB, 1998],
            refs: ["refs/heads/main"],
            paths: null,
            expiresAt: at,
            makesRepos: false,
          },
          version: 3,
        },
        narrowed: [
          { repoId: DOCS, was: "write", now: "read", byId: SCOUT, at },
        ],
        narrowedMore: true,
      },
    });
    const a = await getUser(deps, "mona/helper");
    const when = "2026-01-03T00:00:00Z";
    assert.deepEqual("creator" in a ? a.creator : undefined, {
      login: "mona/scout",
      id: SCOUT,
    });
    assert.deepEqual("chain" in a ? a.chain : undefined, [
      { login: "mona/scout", id: SCOUT, type: "Bot" },
      { login: "mona", id: MONA, type: "User" },
    ]);
    assert.equal("retired_at" in a ? a.retired_at : undefined, when);
    assert.equal("retired_by" in a ? a.retired_by : undefined, "mona");
    assert.equal("returned_usd" in a ? a.returned_usd : undefined, 1.5);
    assert.deepEqual("cascade" in a ? a.cascade : undefined, {
      kind: "retire",
      started_at: when,
      remaining: { phase: "work", children_moved: 2, items_handed: 1 },
    });
    assert.deepEqual("stopped" in a ? a.stopped : undefined, {
      reason: "creator_left",
      org: "octo-org",
    });
    // A repository the directory no longer names is `#id`, as the gateway's grantJson wrote it.
    assert.deepEqual("grant" in a ? a.grant : undefined, {
      permissions: { contents: "write" },
      repositories: ["hubber/web", "#1998"],
      refs: ["refs/heads/main"],
      paths: null,
      expires_at: when,
    });
    assert.deepEqual("narrowed" in a ? a.narrowed : undefined, [
      {
        repository: "octo-org/docs",
        was: "write",
        now: "read",
        limited_by: "mona/scout",
        at: when,
      },
    ]);
    assert.equal(
      "narrowed_truncated" in a ? a.narrowed_truncated : undefined,
      true,
    );
    within(counts, BOUNDS.getUser, 4);
  });
  void it("is 404 for a login the directory doesn't have, after one query", async () => {
    const { deps, counts } = world();
    await assert.rejects(getUser(deps, "nobody"), isNotFound);
    within(counts, BOUNDS.getUser, 1);
  });
  void it("answers a retired agent as who it was: its login, its owner and when it retired (#84)", async () => {
    // Retiring ends its work, not who it was: its commits and comments still name it.
    const { deps, counts } = world(stranger);
    const u = await getUser(deps, "mona/old");
    assert.equal(u.login, "mona/old");
    assert.equal(u.type, "Bot");
    assert.equal(u.id, RETIRED_AGENT);
    assert.equal(
      "retired_at" in u ? u.retired_at : undefined,
      "2023-11-14T22:13:20Z",
    );
    assert.equal("retired_by" in u ? u.retired_by : undefined, "mona");
    within(counts, BOUNDS.getUser, 4);
  });
  void it("says why its agent was suspended, as auth keeps it", async () => {
    const at = 1_700_000_000_000;
    const { deps } = world(mona, {
      nearTree: {
        ...AGENTS_FIXTURES.treeNear.answer,
        stopped: { reason: "stopped", at, by: "mona", why: "looping" },
      },
    });
    const u = await getUser(deps, "mona/helper");
    assert.deepEqual("stopped" in u ? u.stopped : undefined, {
      reason: "stopped",
      by: "mona",
      at: "2023-11-14T22:13:20Z",
      why: "looping",
    });
  });
  void it("answers a stranger an agent's public face, as it does a person's: no tree", async () => {
    // Signed out, as on the web's profile (apps/web/src/pages/-/profile): who it is and whose.
    const { deps, counts } = world();
    const a = await getUser(deps, "mona/helper");
    assert.equal(a.login, "mona/helper");
    assert.equal(a.type, "Bot");
    assert.deepEqual("agent_owner" in a ? a.agent_owner : undefined, {
      login: "mona",
      type: "User",
    });
    assert.equal("chain" in a, false);
    assert.equal("grant" in a, false);
    within(counts, BOUNDS.getUser, 2);
    // A retired one says when, from the directory.
    const old = world();
    const r = await getUser(old.deps, "mona/old");
    assert.equal(
      "retired_at" in r ? r.retired_at : undefined,
      "2023-11-14T22:13:20Z",
    );
    within(old.counts, BOUNDS.getUser, 2);
  });
  void it("is 404 for an agent the directory never had, after one query", async () => {
    const { deps, counts } = world();
    await assert.rejects(getUser(deps, "mona/ghost"), isNotFound);
    within(counts, BOUNDS.getUser, 1);
    await assert.rejects(getUser(deps, "mona/helper/x"), isNotFound);
    await assert.rejects(getUser(deps, "/helper"), isNotFound);
  });
});

void describe("userRepos", () => {
  void it("pages an account's repositories from its Tenant by name, with an opaque next", async () => {
    const { deps, counts } = world();
    const first = await userRepos(deps, "hubber", { limit: 1 });
    assert.deepEqual(
      first.items.map((r) => r.id),
      [SECRET],
    );
    assert.equal(first.items[0]?.full_name, "hubber/secret");
    assert.notEqual(first.next, null);
    within(counts, BOUNDS.userRepos, 2);
    const again = world();
    const second = await userRepos(again.deps, "hubber", {
      limit: 1,
      cursor: first.next ?? undefined,
    });
    assert.deepEqual(
      second.items.map((r) => r.id),
      [WEB],
    );
    assert.equal(second.next, null);
    within(again.counts, BOUNDS.userRepos, 2);
  });
  void it("answers an org's repositories too, as GitHub does", async () => {
    const { deps, counts } = world();
    const p = await userRepos(deps, "octo-org", {});
    assert.deepEqual(
      p.items.map((r) => r.full_name),
      ["octo-org/docs"],
    );
    assert.equal(p.items[0]?.owner.type, "Organization");
    within(counts, BOUNDS.userRepos, 2);
  });
  void it("answers an owned agent's (none) once it's found", async () => {
    const { deps, counts } = world();
    assert.deepEqual(await userRepos(deps, "mona/helper", {}), {
      items: [],
      next: null,
    });
    within(counts, BOUNDS.userRepos, 1);
  });
  void it("refuses another list's cursor and an out-of-range limit before any call", async () => {
    const { deps, counts } = world();
    const bad = (e: unknown): boolean =>
      e instanceof HttpError && e.status === 422;
    await assert.rejects(userRepos(deps, "hubber", { cursor: "!!" }), bad);
    await assert.rejects(userRepos(deps, "hubber", { limit: 101 }), bad);
    assert.equal(total(counts), 0);
  });
});

void describe("accountRepos", () => {
  void it("answers nothing to an anonymous caller, with no call", async () => {
    const { deps, counts } = world();
    assert.deepEqual(await accountRepos(deps, {}), { items: [], next: null });
    within(counts, BOUNDS.accountRepos, 0);
  });
  void it("pages the caller's merged reads, owners from one directory read", async () => {
    const { deps, counts } = world(mona);
    const p = await accountRepos(deps, { limit: 2 });
    assert.deepEqual(
      p.items.map((r) => [r.id, r.owner.login, r.owner.type]),
      [
        [DOCS, "octo-org", "Organization"],
        [WEB, "hubber", "User"],
      ],
    );
    assert.notEqual(p.next, null);
    within(counts, BOUNDS.accountRepos, 2);
    const again = world(mona);
    const last = await accountRepos(again.deps, {
      cursor: p.next ?? undefined,
    });
    assert.deepEqual(last, { items: [], next: null });
  });
});
