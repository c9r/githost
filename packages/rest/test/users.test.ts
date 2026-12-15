import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, accountRepos, getUser, userRepos } from "../src/users.ts";
import {
  AGENT,
  DOCS,
  MONA,
  ORG,
  ORIGIN,
  SECRET,
  WEB,
  mona,
  total,
  within,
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
  void it("resolves an owned agent by owner/name on its owner's Account", async () => {
    const { deps, counts } = world();
    const a = await getUser(deps, "mona/helper");
    assert.equal(a.login, "mona/helper");
    assert.equal(a.id, AGENT);
    assert.equal(a.type, "Bot");
    assert.deepEqual("agent_owner" in a ? a.agent_owner : undefined, {
      login: "mona",
      type: "User",
    });
    within(counts, BOUNDS.getUser, 3);
  });
  void it("is 404 for a login the directory doesn't have, after one query", async () => {
    const { deps, counts } = world();
    await assert.rejects(getUser(deps, "nobody"), isNotFound);
    within(counts, BOUNDS.getUser, 1);
  });
  void it("passes the owner's 404 through for an agent it doesn't have", async () => {
    const { deps, counts } = world();
    await assert.rejects(getUser(deps, "mona/ghost"), isNotFound);
    within(counts, BOUNDS.getUser, 2);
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
    within(counts, BOUNDS.userRepos, 2);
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
