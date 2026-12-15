import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, getRepo, getRepoById } from "../src/repos.ts";
import {
  BLANK,
  HUBBER,
  ORIGIN,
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
    within(counts, BOUNDS.getRepo, 2);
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
