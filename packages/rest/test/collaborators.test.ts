import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, putCollaborator } from "../src/collaborators.ts";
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
    const inv = await putCollaborator(deps, "mona", "kiosk", "stranger", {
      permission: "pull",
    });
    assert.ok(inv !== undefined);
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
    within(counts, BOUNDS.putCollaborator, 3);
    const agent = await putCollaborator(deps, "mona", "kiosk", "mona/helper", {
      permission: "push",
    });
    assert.equal(agent, undefined);
  });

  void it("refuses an unknown permission or login 422, a stranger 401", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      putCollaborator(deps, "mona", "kiosk", "stranger", { permission: "own" }),
      status(422),
    );
    await assert.rejects(
      putCollaborator(deps, "mona", "kiosk", "nobody", {}),
      status(422),
    );
    await assert.rejects(
      putCollaborator(world(undefined).deps, "mona", "kiosk", "stranger", {}),
      status(401),
    );
  });
});

void describe("repositories and profiles", () => {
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
    await assert.rejects(
      createUserRepo(deps, create, { name: "x", auto_init: true }),
      status(422),
    );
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
