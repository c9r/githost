import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orgListShape, orgShape, teamNodeId, teamShape } from "../src/orgs.ts";
import { repoListShape } from "../src/repos.ts";

const ORIGIN = "https://githost.test";
const acme = {
  id: 3,
  login: "acme",
  name: "Acme",
  description: "Makes everything",
  createdAt: Date.UTC(2026, 0, 2),
};

void describe("organizations", () => {
  void it("answers the gateway's fields, and nothing a non-member shouldn't see", () => {
    const o = orgShape(ORIGIN, acme, {
      member: false,
      role: null,
      baseRole: "write",
    });
    assert.equal(o.login, "acme");
    assert.equal(o.node_id, btoa("O_3").replace(/=+$/, ""));
    assert.equal(o.url, ORIGIN + "/api/v3/orgs/acme");
    assert.equal(o.members_url, ORIGIN + "/api/v3/orgs/acme/members{/member}");
    assert.equal(o.name, "Acme");
    assert.equal(o.description, "Makes everything");
    assert.equal(o.created_at, "2026-01-02T00:00:00Z");
    assert.equal(o.type, "Organization");
    assert.equal("default_repository_permission" in o, false);
    assert.equal("viewer_role" in o, false);
  });
  void it("shows a member the base role and their own", () => {
    const o = orgShape(
      ORIGIN,
      { ...acme, name: "", description: "" },
      { member: true, role: "member", baseRole: null },
    );
    assert.equal(o.name, null);
    assert.equal(o.description, null);
    assert.deepEqual(
      {
        default_repository_permission: o.default_repository_permission,
        members_can_create_repositories: o.members_can_create_repositories,
        viewer_role: o.viewer_role,
      },
      {
        default_repository_permission: "none",
        members_can_create_repositories: false,
        viewer_role: "member",
      },
    );
  });
  void it("lists an org with the caller's role only when it's known", () => {
    assert.equal(orgListShape(ORIGIN, acme, "admin").role, "admin");
    assert.equal("role" in orgListShape(ORIGIN, acme), false);
    assert.equal(
      orgListShape(ORIGIN, { id: 3, login: "a b" }).url,
      ORIGIN + "/api/v3/orgs/a%20b",
    );
  });
});

void describe("teams", () => {
  void it("shows a team by the id its organization gave it", () => {
    const t = teamShape(ORIGIN, acme, {
      id: 3_000_007,
      slug: "core",
      name: "Core",
      members: null,
    });
    assert.equal(t.id, 3_000_007);
    assert.equal(t.node_id, teamNodeId(3_000_007));
    assert.equal(t.url, ORIGIN + "/api/v3/orgs/acme/teams/core");
    assert.equal(t.html_url, ORIGIN + "/orgs/acme/teams/core");
    assert.equal(t.members_count, null);
    assert.equal(t.privacy, "closed");
    assert.equal(t.permission, "pull");
  });
});

void describe("listed repositories", () => {
  void it("shapes what a listing settles and leaves out what it doesn't", () => {
    const r = repoListShape(
      {
        repoId: 42,
        name: "cat",
        visibility: "private",
        createdAt: Date.UTC(2026, 0, 2),
        role: "write",
      },
      {
        origin: ORIGIN,
        owner: { id: 7, login: "octo", type: "User" },
        cloneUrl: ORIGIN + "/octo/cat.git",
      },
    );
    assert.equal(r.full_name, "octo/cat");
    assert.equal(r.private, true);
    assert.equal(r.owner.login, "octo");
    assert.equal(r.clone_url, ORIGIN + "/octo/cat.git");
    assert.equal(r.created_at, "2026-01-02T00:00:00Z");
    assert.equal(r.role_name, "write");
    assert.deepEqual(r.permissions, {
      admin: false,
      maintain: false,
      push: true,
      triage: true,
      pull: true,
    });
    assert.equal("default_branch" in r, false);
    assert.equal("description" in r, false);
  });

  void it("says the facts a listing carries, as GitHub's repository object does", () => {
    const r = repoListShape(
      {
        repoId: 42,
        name: "cat",
        visibility: "public",
        createdAt: Date.UTC(2026, 0, 2),
        role: "read",
        description: "Cats",
        defaultBranch: "refs/heads/main",
        parentId: 41,
        updatedAt: Date.UTC(2026, 0, 3),
        pushedAt: null,
      },
      {
        origin: ORIGIN,
        owner: { id: 7, login: "octo", type: "User" },
        cloneUrl: ORIGIN + "/octo/cat.git",
      },
    );
    assert.equal(r.default_branch, "main");
    assert.equal(r.description, "Cats");
    assert.equal(r.fork, true);
    assert.equal(r.updated_at, "2026-01-03T00:00:00Z");
    assert.equal(r.pushed_at, null);
  });
});
