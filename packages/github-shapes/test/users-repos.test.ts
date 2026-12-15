import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseNodeId } from "../src/ids.ts";
import { repoShape, type RepoFacts } from "../src/repos.ts";
import { iso, textOrNull } from "../src/time.ts";
import { accountNodeId, fullUser, simpleUser } from "../src/users.ts";

const ORIGIN = "https://githost.test";
const octo = { id: 7, login: "octo", type: "User" } as const;
const facts: RepoFacts = {
  repoId: 42,
  name: "cat",
  visibility: "private",
  description: null,
  homepage: null,
  defaultBranch: "refs/heads/main",
  parentId: null,
  settings: {
    hasIssues: true,
    hasProjects: false,
    hasWiki: false,
    archived: false,
  },
  createdAt: Date.UTC(2026, 0, 2, 3, 4, 5, 678),
  updatedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  pushedAt: null,
};

void describe("times and texts", () => {
  void it("writes ISO 8601 without milliseconds", () => {
    assert.equal(
      iso(Date.UTC(2026, 0, 2, 3, 4, 5, 678)),
      "2026-01-02T03:04:05Z",
    );
    assert.equal(iso(null), null);
    assert.equal(iso(undefined), null);
  });
  void it("writes an empty text as null", () => {
    assert.equal(textOrNull(""), null);
    assert.equal(textOrNull("x"), "x");
  });
});

void describe("users", () => {
  void it("shapes a person, an organization and an agent", () => {
    const u = simpleUser(ORIGIN, octo);
    assert.equal(u.url, "https://githost.test/api/v3/users/octo");
    assert.equal(u.node_id, accountNodeId("User", 7));
    assert.equal(u.site_admin, false);
    assert.equal("agent_owner" in u, false);
    const org = simpleUser(ORIGIN, {
      id: 8,
      login: "acme",
      type: "Organization",
    });
    assert.equal(org.url, "https://githost.test/api/v3/orgs/acme");
    assert.equal(org.repos_url, "https://githost.test/api/v3/orgs/acme/repos");
    const bot = simpleUser(ORIGIN, {
      id: 2 ** 40 + 1,
      login: "acme/ops",
      type: "Bot",
      owner: { login: "acme", type: "Organization" },
    });
    assert.equal(bot.html_url, "https://githost.test/acme%2Fops");
    assert.deepEqual(bot.agent_owner, { login: "acme", type: "Organization" });
    assert.equal(
      simpleUser(ORIGIN, { id: 9, login: "b", type: "Bot" }).agent_owner,
      null,
    );
  });

  void it("adds the profile in full", () => {
    const u = fullUser(ORIGIN, {
      ...octo,
      name: "Octo",
      createdAt: Date.UTC(2026, 0, 1),
    });
    assert.equal(u.name, "Octo");
    assert.equal(u.bio, null);
    assert.equal(u.created_at, "2026-01-01T00:00:00Z");
    assert.equal(u.updated_at, u.created_at);
  });
});

void describe("repositories", () => {
  void it("shapes Repo's value with its owner and the caller's role", () => {
    const r = repoShape(facts, {
      origin: ORIGIN,
      owner: octo,
      role: "write",
      cloneUrl: "https://githost.test/octo/cat.git",
    });
    assert.equal(r.id, 42);
    assert.equal(r.full_name, "octo/cat");
    assert.equal(r.private, true);
    assert.equal(r.fork, false);
    assert.equal(r.default_branch, "main");
    assert.equal(r.created_at, "2026-01-02T03:04:05Z");
    assert.equal(r.pushed_at, null);
    assert.deepEqual(r.permissions, {
      admin: false,
      maintain: false,
      push: true,
      triage: true,
      pull: true,
    });
    assert.equal(r.role_name, "write");
    assert.equal("protected_refs" in r, false);
    assert.deepEqual(parseNodeId(r.node_id), {
      type: "Repository",
      repoId: 42,
      owner: "octo",
      name: "cat",
      key: "",
    });
  });

  void it("says a fork is one, and shows settings and protected refs as given", () => {
    const r = repoShape(
      {
        ...facts,
        parentId: 1,
        visibility: "public",
        settings: { ...facts.settings, archived: true },
      },
      {
        origin: ORIGIN,
        owner: octo,
        role: null,
        cloneUrl: "x",
        protectedRefs: ["main"],
      },
    );
    assert.equal(r.fork, true);
    assert.equal(r.private, false);
    assert.equal(r.archived, true);
    assert.equal(r.permissions.pull, false);
    assert.deepEqual(r.protected_refs, ["main"]);
  });

  void it("answers an empty repository's default branch as null", () => {
    const r = repoShape(
      { ...facts, defaultBranch: null },
      { origin: ORIGIN, owner: octo, role: "read", cloneUrl: "x" },
    );
    assert.equal(r.default_branch, null);
  });
});
