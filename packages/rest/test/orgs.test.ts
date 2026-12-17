import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  getOrg,
  orgMembers,
  orgMembership,
  orgRepos,
  orgTeams,
  userOrgs,
} from "../src/orgs.ts";
import {
  ACME,
  AGENT,
  DOCS,
  HUBOT,
  MONA,
  ORG,
  admin,
  mona,
  stranger,
  total,
  within,
  world,
} from "./fakes.ts";

const isNotFound = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404 && e.type === "not-found";

void describe("getOrg", () => {
  void it("shows a member the base role and their own role, from the org's Tenant", async () => {
    const { deps, counts } = world(mona);
    const o = await getOrg(deps, "octo-org");
    assert.equal(o.id, ORG);
    assert.equal(o.name, "Octo");
    assert.equal("viewer_role" in o ? o.viewer_role : undefined, "owner");
    assert.equal(
      "default_repository_permission" in o
        ? o.default_repository_permission
        : undefined,
      "read",
    );
    within(counts, BOUNDS.getOrg, 4);
  });
  void it("shows a non-member the public view", async () => {
    const { deps, counts } = world(stranger);
    const o = await getOrg(deps, "octo-org");
    // The base role is members' to see, though it was read alongside.
    assert.equal("viewer_role" in o, false);
    assert.equal("default_repository_permission" in o, false);
    within(counts, BOUNDS.getOrg, 4);
  });
  void it("asks the Tenant nothing for an anonymous caller", async () => {
    const anon = world();
    assert.equal("viewer_role" in (await getOrg(anon.deps, "octo-org")), false);
    within(anon.counts, BOUNDS.getOrg, 2);
  });
  void it("gives a site administrator who isn't a member the public view: rest widens nothing", async () => {
    const site = world(admin);
    const o = await getOrg(site.deps, "octo-org");
    assert.equal("viewer_role" in o, false);
    within(site.counts, BOUNDS.getOrg, 4);
  });
  void it("is 404 for a person's login and a missing one", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(getOrg(deps, "mona"), isNotFound);
    await assert.rejects(getOrg(deps, "nobody"), isNotFound);
    assert.equal(total(counts), 2);
  });
});

void describe("orgRepos", () => {
  void it("lists the org's repositories its Tenant lets the caller reach", async () => {
    const { deps, counts } = world(mona);
    const p = await orgRepos(deps, "octo-org", {});
    assert.deepEqual(
      p.items.map((r) => r.id),
      [DOCS],
    );
    // The listing's role and creation, shaped as GitHub's permissions and created_at.
    const docs = p.items.find((r) => r.id === DOCS);
    assert.ok(docs !== undefined);
    assert.equal(docs.role_name, "admin");
    assert.equal(docs.permissions.admin, true);
    assert.equal(
      docs.created_at,
      new Date(Date.UTC(2026, 0, (DOCS % 28) + 1))
        .toISOString()
        .replace(".000Z", "Z"),
    );
    assert.equal(p.next, null);
    within(counts, BOUNDS.orgRepos, 2);
  });
  void it("is 404 for a person", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(orgRepos(deps, "hubber", {}), isNotFound);
    within(counts, BOUNDS.orgRepos, 1);
  });
});

void describe("orgMembers", () => {
  void it("lists the active members to a member, paged by id", async () => {
    const { deps, counts } = world(mona);
    const first = await orgMembers(deps, "octo-org", { limit: 2 });
    assert.deepEqual(
      first.items.map((u) => [u.id, u.login]),
      [
        [MONA, "mona"],
        [HUBOT, "hubot"],
      ],
    );
    assert.notEqual(first.next, null);
    // The Tenant's count of the role asked: the pending invitee too.
    assert.equal(first.total, 3);
    within(counts, BOUNDS.orgMembers, 4);
    const again = world(mona);
    const rest = await orgMembers(again.deps, "octo-org", {
      limit: 2,
      cursor: first.next ?? undefined,
    });
    // The pending invitee is not a member yet, though the Tenant counts it.
    assert.deepEqual(rest, { items: [], next: null, total: 3 });
  });
  void it("filters by role: admin is the owners", async () => {
    const { deps, counts } = world(mona);
    const owners = await orgMembers(deps, "octo-org", { role: "admin" });
    assert.deepEqual(
      owners.items.map((u) => u.id),
      [MONA],
    );
    assert.equal(owners.total, 1);
    within(counts, BOUNDS.orgMembers, 4);
    const members = await orgMembers(world(mona).deps, "octo-org", {
      role: "member",
    });
    assert.deepEqual(
      members.items.map((u) => u.id),
      [HUBOT],
    );
  });
  void it("answers a non-member an empty page, reading no members", async () => {
    const { deps, counts } = world(stranger);
    assert.deepEqual(await orgMembers(deps, "octo-org", {}), {
      items: [],
      next: null,
    });
    within(counts, BOUNDS.orgMembers, 2);
  });
});

void describe("an agent reading an org's people (#64)", () => {
  // An agent has no member row of its own: the org's Tenant judges it inside, through its grant
  // (every repository) and its owner (the org, or an active member), and says so as `caller`.
  const agent = { accountId: AGENT, ownerId: MONA };
  void it("reads the members as a member does when the Tenant has it inside", async () => {
    const { deps, counts } = world(agent, { insideAgent: true });
    const p = await orgMembers(deps, "octo-org", {});
    assert.deepEqual(
      p.items.map((u) => u.id),
      [MONA, HUBOT],
    );
    within(counts, BOUNDS.orgMembers, 4);
    const m = await orgMembership(
      world(agent, { insideAgent: true }).deps,
      "octo-org",
      "mona",
    );
    assert.equal(m.role, "admin");
  });
  void it("is answered exactly as an outsider is when the Tenant has it outside", async () => {
    // A grant narrowed to some repositories, an owner who left, a retired agent: the Tenant says
    // 404, and nothing tells that apart from a stranger's answer.
    const [asAgent, asStranger] = await Promise.all([
      orgMembers(world(agent).deps, "octo-org", {}),
      orgMembers(world(stranger).deps, "octo-org", {}),
    ]);
    assert.deepEqual(asAgent, asStranger);
    const refusal = async (viewer: typeof agent | typeof stranger) => {
      try {
        await orgMembership(world(viewer).deps, "octo-org", "mona");
      } catch (e) {
        return e instanceof HttpError
          ? [e.status, e.type, e.message]
          : String(e);
      }
      return "answered";
    };
    assert.deepEqual(await refusal(agent), await refusal(stranger));
    assert.deepEqual(await refusal(agent), [404, "not-found", "Not Found"]);
  });
  void it("isn't itself a member for a membership read", async () => {
    // Inside gives a member's view of others; it doesn't make the agent a member.
    await assert.rejects(
      orgMembership(
        world(agent, { insideAgent: true }).deps,
        "octo-org",
        "mona/helper",
      ),
      isNotFound,
    );
  });
});

void describe("orgTeams", () => {
  void it("lists the teams to a member, with the gateway's ids", async () => {
    const { deps, counts } = world(mona);
    const p = await orgTeams(deps, "octo-org", { limit: 1 });
    assert.deepEqual(
      p.items.map((t) => [t.id, t.slug, t.members_count]),
      [[ORG * 1_000_000 + 1, "core", 2]],
    );
    assert.notEqual(p.next, null);
    assert.equal(p.total, 2);
    within(counts, BOUNDS.orgTeams, 3);
  });
  void it("is 404 to a non-member", async () => {
    const { deps, counts } = world(stranger);
    await assert.rejects(orgTeams(deps, "octo-org", {}), isNotFound);
    within(counts, BOUNDS.orgTeams, 2);
  });
});

void describe("userOrgs", () => {
  void it("pages the orgs the caller's home reads, by id", async () => {
    const { deps, counts } = world(mona);
    const first = await userOrgs(deps, { limit: 1 });
    // The caller's role as each source said it, in GitHub's names: an owner is "admin".
    assert.deepEqual(
      first.items.map((o) => [o.id, o.login, "role" in o ? o.role : undefined]),
      [[ORG, "octo-org", "admin"]],
    );
    assert.notEqual(first.next, null);
    within(counts, BOUNDS.userOrgs, 2);
    const again = world(mona);
    const second = await userOrgs(again.deps, {
      limit: 1,
      cursor: first.next ?? undefined,
    });
    assert.deepEqual(
      second.items.map((o) => [o.id, "role" in o ? o.role : undefined]),
      [[ACME, "member"]],
    );
    assert.equal(second.next, null);
    within(again.counts, BOUNDS.userOrgs, 2);
  });
  void it("refuses an anonymous caller and answers an agent nothing, with no call", async () => {
    // GitHub's /user/orgs wants a sign-in (orgs-rest-1): an anonymous caller is 401.
    const anon = world();
    await assert.rejects(
      userOrgs(anon.deps, {}),
      (e: unknown) => e instanceof HttpError && e.status === 401,
    );
    within(anon.counts, BOUNDS.userOrgs, 0);
    const agent = world({ accountId: AGENT });
    assert.deepEqual(await userOrgs(agent.deps, {}), {
      items: [],
      next: null,
    });
    within(agent.counts, BOUNDS.userOrgs, 0);
  });
});
