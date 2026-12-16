import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  listCollaborators,
  putCollaborator,
} from "../src/collaborators.ts";
import {
  createOrgRepo,
  createUserRepo,
  type RepoCreate,
} from "../src/repos.ts";
import { putSiteAdmin, updateViewer } from "../src/users.ts";
import { BOUNDS as USER_BOUNDS } from "../src/users.ts";
import { BOUNDS as REPO_BOUNDS } from "../src/repos.ts";
import { invitationId } from "@githost/github-shapes/invitations";
import {
  MONA,
  ORG,
  ORIGIN,
  WEB,
  admin,
  mona,
  stranger,
  within,
  world,
} from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("collaborators", () => {
  void it("invites a person (GitHub's repository invitation) and grants an agent at once", async () => {
    const { deps, counts } = world(mona);
    const put = await putCollaborator(deps, "mona", "kiosk", "stranger", {
      permission: "pull",
    });
    assert.ok("invited" in put);
    const inv = put.invited;
    assert.deepEqual(
      [inv.id, inv.permissions, inv.invitee.login, inv.inviter.login],
      [invitationId(MONA, 12), "read", "stranger", "mona"],
    );
    assert.equal(inv.repository.full_name, "mona/kiosk");
    assert.equal(
      inv.url,
      ORIGIN + "/api/v3/user/repository_invitations/" + String(inv.id),
    );
    assert.equal(inv.expired, false);
    // The login and repository (1), the grant the Tenant answers invite-them (1), the invitation
    // (1) and the names (1).
    within(counts, BOUNDS.putCollaborator, 4);
    const agent = await putCollaborator(deps, "mona", "kiosk", "mona/helper", {
      permission: "push",
    });
    assert.deepEqual(agent, {
      granted: { role: "write", refs: null, paths: null },
    });
  });

  void it("refuses an unknown permission or login 422, an organization 404, a stranger 401", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(
      putCollaborator(deps, "mona", "kiosk", "stranger", { permission: "own" }),
      status(422),
    );
    await assert.rejects(
      putCollaborator(deps, "mona", "kiosk", "nobody", {}),
      status(422),
    );
    // An organization is no one to invite: 404, as main answered, and no invitation made.
    const tenantBefore = counts.tenant;
    await assert.rejects(
      putCollaborator(deps, "mona", "kiosk", "octo-org", {}),
      status(404),
    );
    assert.equal(counts.tenant, tenantBefore);
    await assert.rejects(
      putCollaborator(world(undefined).deps, "mona", "kiosk", "stranger", {}),
      status(401),
    );
    // main's limits: a non-empty list of ref patterns, and folders or files with no wildcards.
    for (const b of [
      { ref_patterns: [] },
      { ref_patterns: ["has space"] },
      { paths: ["docs/*"] },
      { paths: "docs/" },
      // Bounds in UTF-8 bytes, as a claims seal counts them: 256 "é" are 512 bytes.
      { ref_patterns: ["é".repeat(256)] },
      { paths: ["文".repeat(134)] },
      { paths: ["a\u007f/"] },
      { paths: ["\uD800"] },
    ])
      await assert.rejects(
        putCollaborator(deps, "mona", "kiosk", "stranger", b),
        status(422),
      );
    const limited = await putCollaborator(deps, "mona", "kiosk", "stranger", {
      ref_patterns: ["docs/*", "é".repeat(128)],
      paths: ["docs/", "文".repeat(133)],
    });
    assert.ok("invited" in limited);
    assert.equal(limited.invited.permissions, "write");
    assert.deepEqual(limited.invited.paths, ["docs/", "文".repeat(133)]);
  });

  void it("sends the Tenant the refs and paths asked for, by either name, and refuses a field it would ignore", async () => {
    for (const limit of [{ refs: ["bot/**"] }, { ref_patterns: ["bot/**"] }]) {
      const { deps, tenantCalls } = world(mona);
      await putCollaborator(deps, "mona", "kiosk", "mona/helper", {
        permission: "push",
        paths: ["docs/"],
        ...limit,
      });
      assert.deepEqual(tenantCalls.at(-1)?.body, {
        role: "write",
        refs: ["refs/heads/bot/**"],
        paths: ["docs/"],
      });
    }
    // Left out, a limit is the Tenant's to keep; null lifts it.
    const kept = world(mona);
    await putCollaborator(kept.deps, "mona", "kiosk", "mona/helper", {
      permission: "pull",
      paths: null,
    });
    assert.deepEqual(kept.tenantCalls.at(-1)?.body, {
      role: "read",
      paths: null,
    });
    const { deps, counts } = world(mona);
    for (const b of [
      { refs: [] },
      { refs: ["a"], ref_patterns: ["a"] },
      { branches: ["bot/**"] },
      { path: ["docs/"] },
    ])
      await assert.rejects(
        putCollaborator(deps, "mona", "kiosk", "mona/helper", b),
        status(422),
      );
    assert.equal(counts.tenant, 0);
  });
});

void describe("the collaborators list", () => {
  void it("lists by the Tenant's login order with each role's sources, a page at a time, skipping an account the directory doesn't name", async () => {
    const { deps, counts } = world(mona);
    const first = await listCollaborators(deps, "mona", "kiosk", { limit: 2 });
    assert.deepEqual(
      first.items.map((c) => [c.login, c.role_name, c.sources]),
      [["mona", "admin", [{ kind: "owner", role_name: "admin" }]]],
    );
    assert.equal(first.items[0]?.permissions.admin, true);
    assert.equal(first.trimmed, false);
    assert.ok(first.next !== null);
    within(counts, BOUNDS.listCollaborators, 3);
    const second = await listCollaborators(deps, "mona", "kiosk", {
      limit: 2,
      cursor: first.next,
    });
    assert.deepEqual(
      second.items.map((c) => [
        c.login,
        c.role_name,
        c.permissions.push,
        c.permissions.maintain,
        c.ref_patterns,
        c.paths,
        c.sources,
      ]),
      [
        [
          "stranger",
          "write",
          true,
          false,
          ["refs/heads/docs/*"],
          ["docs/**"],
          [{ kind: "direct", role_name: "write" }],
        ],
        [
          "mona/helper",
          "maintain",
          true,
          true,
          null,
          null,
          [{ kind: "direct", role_name: "maintain" }],
        ],
      ],
    );
    // An agent says what its owner takes away (named in the page's one batch); a person doesn't.
    assert.deepEqual(
      second.items.map((c) => c.limited_by),
      [undefined, { login: "mona", role_name: "write" }],
    );
    // An agent helper made acts with its role and names it; a retired one isn't listed.
    assert.ok(second.next !== null);
    const third = await listCollaborators(deps, "mona", "kiosk", {
      limit: 2,
      cursor: second.next,
    });
    assert.deepEqual(
      third.items.map((c) => [c.role_name, c.sources, c.limited_by]),
      [
        [
          "write",
          [{ kind: "maker", maker: "mona/helper", role_name: "write" }],
          null,
        ],
      ],
    );
    assert.equal(third.next, null);
    // The Tenant says when the list is trimmed; rest passes it on.
    const trimmed = await listCollaborators(deps, "mona", "kiosk", {
      affiliation: "direct",
    });
    assert.equal(trimmed.trimmed, true);
  });

  void it("refuses a signed-out caller 401, a missing repository 404, and another list's cursor 422", async () => {
    await assert.rejects(
      listCollaborators(world(undefined).deps, "mona", "kiosk", {}),
      status(401),
    );
    const { deps } = world(mona);
    await assert.rejects(
      listCollaborators(deps, "mona", "nothing-here", {}),
      status(404),
    );
    const other = await listCollaborators(deps, "mona", "kiosk", { limit: 1 });
    assert.ok(other.next !== null);
    await assert.rejects(
      listCollaborators(deps, "mona", "kiosk", { cursor: "bm90LW1pbmU" }),
      status(422),
    );
  });
});

void describe("repositories and profiles", () => {
  void it("gives a repository made with auto_init a first commit with GitHub's README", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const create: RepoCreate = () => Promise.resolve({ repoId: WEB });
    await createUserRepo(deps, create, {
      name: "field-guide",
      description: "Notes.",
      auto_init: true,
    });
    const commits = collabCalls.filter((c) => c.path === "/commits");
    assert.deepEqual(
      commits.map((c) => c.body),
      [
        {
          message: "Initial commit",
          edits: [
            {
              path: "README.md",
              content: "# field-guide\n\nNotes.\n",
              base: null,
            },
          ],
        },
      ],
    );
    within(counts, REPO_BOUNDS.createUserRepo - 1, 3);
    // Without a description, the title alone.
    const bare = world(mona);
    await createUserRepo(bare.deps, create, { name: "x", auto_init: true });
    assert.equal(
      JSON.stringify(bare.collabCalls.find((c) => c.path === "/commits")?.body),
      JSON.stringify({
        message: "Initial commit",
        edits: [{ path: "README.md", content: "# x\n", base: null }],
      }),
    );
  });

  void it("makes a repository under the caller's account and answers it as GitHub's", async () => {
    const { deps, counts } = world(mona);
    const asked: Parameters<RepoCreate>[0][] = [];
    const create: RepoCreate = (body) => {
      asked.push(body);
      return Promise.resolve({ repoId: WEB });
    };
    const made = await createUserRepo(deps, create, {
      name: "field-guide",
      private: false,
      description: "Notes.",
    });
    assert.deepEqual(asked, [
      {
        owner: { id: mona.accountId },
        name: "field-guide",
        visibility: "public",
        description: "Notes.",
      },
    ]);
    assert.equal(made.repository.id, WEB);
    // The create itself is the function api passes, counted by api; here, the directory and Repo.
    within(counts, REPO_BOUNDS.createUserRepo - 1, 2);
    // GitHub's templates aren't taken: refused, naming them, before anything is made.
    const before = asked.length;
    await assert.rejects(
      createUserRepo(deps, create, { name: "x", gitignore_template: "Node" }),
      status(422),
    );
    assert.equal(asked.length, before);
    // What it can't do is refused, unless it's asked not to; its homepage and settings are passed on.
    await createUserRepo(deps, create, {
      name: "x",
      auto_init: false,
      license_template: "",
      homepage: "https://x.test",
      has_issues: false,
      delete_branch_on_merge: true,
    });
    assert.deepEqual(asked.at(-1), {
      owner: { id: mona.accountId },
      name: "x",
      visibility: "private",
      description: undefined,
      homepage: "https://x.test",
      settings: { hasIssues: false, deleteBranchOnMerge: true },
    });
    await assert.rejects(
      createUserRepo(world(undefined).deps, create, { name: "x" }),
      status(401),
    );
  });

  void it("makes a repository in an org by its login; a person's login isn't an org", async () => {
    const { deps, counts } = world(mona);
    const asked: Parameters<RepoCreate>[0][] = [];
    const create: RepoCreate = (body) => {
      asked.push(body);
      return Promise.resolve({ repoId: WEB });
    };
    const made = await createOrgRepo(deps, create, "octo-org", {
      name: "field-guide",
      visibility: "private",
    });
    assert.deepEqual(asked, [
      {
        owner: { id: ORG },
        name: "field-guide",
        visibility: "private",
        description: undefined,
      },
    ]);
    assert.equal(made.repository.id, WEB);
    within(counts, REPO_BOUNDS.createOrgRepo - 1, 3);
    await assert.rejects(
      createOrgRepo(deps, create, "mona", { name: "x" }),
      status(404),
    );
    await assert.rejects(
      createOrgRepo(deps, create, "nobody", { name: "x" }),
      status(404),
    );
    await assert.rejects(
      createOrgRepo(world(undefined).deps, create, "octo-org", { name: "x" }),
      status(401),
    );
    assert.equal(asked.length, 1);
  });

  void it("changes the caller's own name and bio; refuses fields githost doesn't keep", async () => {
    const { deps, counts } = world(mona);
    const u = await updateViewer(deps, { name: "Mona L.", bio: "Lists." });
    assert.deepEqual([u.login, u.name, u.bio], ["mona", "Mona L.", "Lists."]);
    within(counts, USER_BOUNDS.updateViewer, 2);
    await assert.rejects(updateViewer(deps, { blog: "x" }), status(422));
  });

  void it("promotes a person to site administrator on the caller's seal; an org is refused", async () => {
    const { deps, counts } = world(admin);
    await putSiteAdmin(deps, "stranger", true);
    within(counts, USER_BOUNDS.putSiteAdmin, 2);
    await assert.rejects(putSiteAdmin(deps, "octo-org", true), status(422));
    await assert.rejects(
      putSiteAdmin(world(stranger).deps, "nobody", true),
      status(404),
    );
  });
});
