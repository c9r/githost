import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  deleteRepo,
  editRepo,
  getRepo,
  getRepoById,
} from "../src/repos.ts";
import {
  BLANK,
  HUBBER,
  ORIGIN,
  SECRET,
  SECRET_ERROR,
  WEB,
  mona,
  stranger,
  within,
  world,
} from "./fakes.ts";

void describe("getRepo", () => {
  void it("answers the repository with the caller's permission from Repo.View", async () => {
    const { deps, counts } = world(mona);
    const a = await getRepo(deps, "Hubber", "WEB");
    assert.equal(a.redirected, false);
    assert.equal(a.repository.id, WEB);
    assert.equal(a.repository.full_name, "hubber/web");
    assert.equal(a.repository.owner.id, HUBBER);
    assert.equal(a.repository.role_name, "write");
    assert.deepEqual(a.repository.permissions, {
      admin: false,
      maintain: false,
      push: true,
      triage: true,
      pull: true,
    });
    assert.equal(a.repository.clone_url, ORIGIN + "/hubber/web.git");
    assert.equal(a.version, "7");
    // A repository with refs names its default branch; the protected patterns come as Repo has them.
    assert.equal(a.repository.default_branch, "main");
    assert.deepEqual(a.repository.protected_refs, ["main", "release/*"]);
    // A writer isn't shown how pulls may be merged; GitHub shows that to an administrator.
    assert.equal("allow_auto_merge" in a.repository, false);
    assert.equal("security_and_analysis" in a.repository, false);
    within(counts, BOUNDS.getRepo, 2);
  });

  void it("shows a fork's parent and source, each as the caller reads it, and leaves out one it can't", async () => {
    const { deps, counts } = world(mona);
    // BLANK as a fork of WEB, in a network that grew from `source`.
    const forkOf = (source: number): typeof deps => ({
      ...deps,
      repo: {
        get: async (ref) => {
          const v = await deps.repo.get(ref);
          return ref.repoId === BLANK
            ? { ...v, repo: { ...v.repo, parentId: WEB }, sourceId: source }
            : v;
        },
      },
    });
    const a = await getRepo(forkOf(WEB), "hubber", "blank");
    assert.equal(a.redirected, false);
    assert.equal(a.repository.parent?.full_name, "hubber/web");
    assert.equal(a.repository.parent.role_name, "write");
    assert.equal(a.repository.source?.full_name, "hubber/web");
    within(counts, BOUNDS.getRepo, 4);
    // A source the caller can't read isn't shown; the parent still is.
    const b = await getRepo(forkOf(SECRET), "hubber", "blank");
    assert.equal(b.redirected, false);
    assert.equal(b.repository.parent?.full_name, "hubber/web");
    assert.equal("source" in b.repository, false);
    // A repository that isn't a fork has neither, and asks nothing more.
    const c = world(mona);
    const plain = await getRepo(c.deps, "hubber", "web");
    assert.equal(plain.redirected, false);
    assert.equal("parent" in plain.repository, false);
    within(c.counts, 2, 2);
  });

  void it("shows an administrator the merge settings an edit sets, so they can read back what they set", async () => {
    const { deps } = world(mona);
    const a = await getRepo(deps, "hubber", "blank");
    assert.equal(a.redirected, false);
    assert.equal(a.repository.role_name, "admin");
    const r: Readonly<Record<string, unknown>> = a.repository;
    assert.deepEqual(
      [
        r["allow_merge_commit"],
        r["allow_squash_merge"],
        r["allow_rebase_merge"],
        r["allow_auto_merge"],
        r["delete_branch_on_merge"],
      ],
      [true, true, true, false, false],
    );
    // And, as GitHub shows an administrator, secret scanning (always on) and push protection (on by default).
    assert.deepEqual(r["security_and_analysis"], {
      secret_scanning: { status: "enabled" },
      secret_scanning_push_protection: { status: "enabled" },
    });
  });
  void it("answers an empty repository's default branch as null, as GitHub does", async () => {
    const { deps, counts } = world(mona);
    const a = await getRepo(deps, "hubber", "blank");
    assert.equal(a.redirected, false);
    assert.equal(a.repository.id, BLANK);
    assert.equal(a.repository.default_branch, null);
    assert.deepEqual(a.repository.protected_refs, []);
    within(counts, BOUNDS.getRepo, 2);
  });
  void it("answers an old name as moved, once the Repo has answered the caller", async () => {
    const { deps, counts } = world(mona);
    assert.deepEqual(await getRepo(deps, "hubber", "website"), {
      redirected: true,
      repoId: WEB,
      fullName: "hubber/web",
      url: ORIGIN + "/api/v3/repositories/" + String(WEB),
    });
    within(counts, BOUNDS.getRepo, 2);
  });
  void it("passes the Repo's not-found through for a private one the caller can't read", async () => {
    const { deps, counts } = world(stranger);
    await assert.rejects(getRepo(deps, "hubber", "secret"), (e) => {
      assert.equal(e, SECRET_ERROR);
      return true;
    });
    within(counts, BOUNDS.getRepo, 2);
  });
  void it("is 404 not-found for a name the directory doesn't have, after one query", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(
      getRepo(deps, "hubber", "nope"),
      (e) =>
        e instanceof HttpError && e.status === 404 && e.type === "not-found",
    );
    within(counts, BOUNDS.getRepo, 1);
  });
});

void describe("getRepoById", () => {
  void it("answers the repository by its id, as by its name", async () => {
    const { deps, counts } = world(mona);
    const a = await getRepoById(deps, WEB);
    assert.equal(a.repository.full_name, "hubber/web");
    assert.equal(a.version, "7");
    within(counts, BOUNDS.getRepoById, 2);
  });
  void it("answers 404 for an id the directory doesn't have", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      getRepoById(deps, 424242),
      (e) => e instanceof HttpError && e.status === 404,
    );
  });
});

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("editRepo and deleteRepo", () => {
  void it("edits on the caller's seal and answers the repository; the Repo holds who may", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const a = await editRepo(deps, "hubber", "web", {
      description: "",
      private: true,
      default_branch: "main",
      allow_auto_merge: true,
      delete_branch_on_merge: false,
      // Push protection is the repository's setting; secret scanning, always on, may be named enabled.
      security_and_analysis: {
        secret_scanning: { status: "enabled" },
        secret_scanning_push_protection: { status: "disabled" },
      },
    });
    assert.equal(a.repository.id, WEB);
    assert.deepEqual(collabCalls.at(-1)?.body, {
      settings: {
        allowAutoMerge: true,
        deleteBranchOnMerge: false,
        secretScanningPushProtection: false,
      },
      description: null,
      visibility: "private",
      defaultBranch: "main",
    });
    within(counts, BOUNDS.editRepo, 3);
    const d = world(mona);
    await deleteRepo(d.deps, "hubber", "web");
    assert.equal(d.collabCalls.at(-1)?.method, "DELETE");
    within(d.counts, BOUNDS.deleteRepo, 2);
  });

  void it("refuses a field githost doesn't take, a long description, a bad visibility 422, a stranger 401, before any call", async () => {
    const { deps, counts } = world(mona);
    for (const b of [
      // Secret scanning can't be turned off, a status is enabled or disabled, and githost has nothing else there.
      { security_and_analysis: { secret_scanning: { status: "disabled" } } },
      {
        security_and_analysis: {
          secret_scanning_push_protection: { status: "off" },
        },
      },
      { security_and_analysis: { advanced_security: { status: "enabled" } } },
      { security_and_analysis: "enabled" },
      { allow_auto_merge: "yes" },
      { description: "x".repeat(351) },
      { visibility: "internal" },
      { private: "yes" },
      { default_branch: "refs/heads/main" },
      { name: "" },
    ])
      await assert.rejects(editRepo(deps, "hubber", "web", b), status(422));
    assert.equal(counts.repo + counts.d1, 0);
    await assert.rejects(
      editRepo(world(undefined).deps, "hubber", "web", {}),
      status(401),
    );
    await assert.rejects(
      deleteRepo(world(undefined).deps, "hubber", "web"),
      status(401),
    );
    await assert.rejects(deleteRepo(deps, "hubber", "nope"), status(404));
  });
});
