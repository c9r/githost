import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  listDeletedRepos,
  purgeDeletedRepo,
  restoreDeletedRepo,
  viewerDeletedRepos,
} from "../src/deleted.ts";
import {
  DELETED,
  HUBOT,
  admin,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

void describe("listDeletedRepos", () => {
  void it("lists a person's own deleted repositories, with when the window closes", async () => {
    const { deps, counts } = world(mona);
    const page = await listDeletedRepos(deps, "mona", {});
    assert.deepEqual(page.items, [
      {
        id: DELETED.monaSite,
        name: "site",
        full_name: "mona/site",
        created_at: "1970-01-01T00:00:00Z",
        deleted_at: "1970-01-01T00:00:01Z",
        restorable_until: "1970-04-01T00:00:01Z",
      },
    ]);
    assert.equal(page.next, null);
    assert.ok(total(counts) <= BOUNDS.deletedRepos);
  });

  void it("lists an org's to its owner, newest deletion first, a page at a time", async () => {
    const { deps, counts } = world(mona);
    const first = await listDeletedRepos(deps, "octo-org", { limit: 1 });
    assert.deepEqual(
      first.items.map((r) => r.full_name),
      ["octo-org/wiki"],
    );
    assert.notEqual(first.next, null);
    assert.equal(total(counts), BOUNDS.deletedRepos);
    const second = await listDeletedRepos(deps, "octo-org", {
      limit: 1,
      cursor: first.next ?? undefined,
    });
    assert.deepEqual(
      second.items.map((r) => r.id),
      [DELETED.orgOld],
    );
    assert.equal(second.next, null);
  });

  void it("shows a stranger, a site administrator or a member nothing: 404, as a missing page", async () => {
    for (const [viewer, login] of [
      [stranger, "mona"],
      [stranger, "octo-org"],
      [admin, "mona"],
      [{ accountId: HUBOT }, "octo-org"],
      [mona, "stranger"],
    ] as const) {
      const { deps } = world(viewer);
      await assert.rejects(listDeletedRepos(deps, login, {}), (e) => {
        assert.equal(status(e), 404, login);
        return true;
      });
    }
  });

  void it("asks an anonymous caller to sign in, and refuses another list's cursor", async () => {
    await assert.rejects(listDeletedRepos(world().deps, "mona", {}), (e) => {
      assert.equal(status(e), 401);
      return true;
    });
    await assert.rejects(
      listDeletedRepos(world(mona).deps, "mona", { cursor: "bi5tb25h" }),
      (e) => {
        assert.equal(status(e), 422);
        return true;
      },
    );
  });

  void it("lists the caller's own without naming them, and none for an agent", async () => {
    const { deps, counts } = world(mona);
    const page = await viewerDeletedRepos(deps, {});
    assert.deepEqual(
      page.items.map((r) => r.full_name),
      ["mona/site"],
    );
    assert.equal(total(counts), BOUNDS.viewerDeletedRepos);
    const bot = world({ accountId: HUBOT, ownerId: mona.accountId });
    assert.deepEqual((await viewerDeletedRepos(bot.deps, {})).items, []);
  });

  void it("restores and deletes for good by id, the Repo deciding; an anonymous caller signs in first", async () => {
    const w = world(mona);
    await purgeDeletedRepo(w.deps, DELETED.monaSite);
    assert.deepEqual(
      w.collabCalls.map((c) => [c.object, c.method, c.path]),
      [["r" + String(DELETED.monaSite), "POST", "/purge"]],
    );
    assert.ok(total(w.counts) <= BOUNDS.purgeDeletedRepo);
    const back = world(mona);
    const repo = await restoreDeletedRepo(back.deps, DELETED.monaSite);
    assert.equal(repo.full_name.endsWith("/" + repo.name), true);
    assert.ok(total(back.counts) <= BOUNDS.restoreDeletedRepo);
    for (const act of [restoreDeletedRepo, purgeDeletedRepo])
      await assert.rejects(act(world().deps, 1), (e) => status(e) === 401);
  });
});
