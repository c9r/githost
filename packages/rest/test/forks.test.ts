import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  createFork,
  listForks,
  mergeUpstream,
  type ForkCreate,
} from "../src/forks.ts";
import { cursorOf } from "../src/page.ts";
import {
  BLANK,
  MONA,
  ORG,
  WEB,
  mona,
  stranger,
  within,
  world,
} from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

/** A create that records what it was asked and answers `repoId` (a row the directory has). */
function creating(repoId: number) {
  const asked: Parameters<ForkCreate>[0][] = [];
  const create: ForkCreate = (body) => {
    asked.push(body);
    return Promise.resolve({ repoId });
  };
  return { asked, create };
}

void describe("forks", () => {
  void it("forks into the caller's own account under the parent's name, answering the new repository", async () => {
    const { deps, counts } = world(mona);
    const { asked, create } = creating(BLANK);
    const fork = await createFork(deps, create, "hubber", "web", {});
    assert.deepEqual(asked, [
      {
        parent: { id: WEB },
        owner: { id: MONA },
        name: "web",
        defaultBranchOnly: false,
      },
    ]);
    assert.equal(fork.repository.full_name, "hubber/blank");
    // GitHub's answer names what it's a fork of; a fork of an original is its own source.
    assert.equal(fork.repository.parent?.full_name, "hubber/web");
    assert.equal(fork.repository.source?.full_name, "hubber/web");
    // The parent's row, the new row, its Repo and the parent's; the create is the front's, not
    // counted here.
    within(counts, BOUNDS.createFork, 4);
  });

  void it("forks into an org, under a name asked, its default branch only", async () => {
    const { deps, counts } = world(mona);
    const { asked, create } = creating(BLANK);
    await createFork(deps, create, "hubber", "web", {
      organization: "octo-org",
      name: "web-fork",
      default_branch_only: true,
    });
    assert.deepEqual(asked, [
      {
        parent: { id: WEB },
        owner: { id: ORG },
        name: "web-fork",
        defaultBranchOnly: true,
      },
    ]);
    within(counts, BOUNDS.createFork, 5);
  });

  void it("names a fork in the parent's own owner after the caller, where the parent's name is taken", async () => {
    const { deps, counts } = world(mona);
    const { asked, create } = creating(BLANK);
    await createFork(deps, create, "mona", "kiosk", {});
    assert.equal(asked.at(0)?.name, "kiosk-mona");
    within(counts, BOUNDS.createFork, 5);
  });

  void it("refuses a stranger to the call, an empty name, an unknown parent or org, creating nothing", async () => {
    const { asked, create } = creating(BLANK);
    await assert.rejects(
      createFork(world().deps, create, "hubber", "web", {}),
      status(401),
    );
    await assert.rejects(
      createFork(world(mona).deps, create, "hubber", "web", { name: "" }),
      status(422),
    );
    await assert.rejects(
      createFork(world(mona).deps, create, "hubber", "nothing", {}),
      status(404),
    );
    await assert.rejects(
      createFork(world(mona).deps, create, "hubber", "web", {
        organization: "hubot",
      }),
      status(404),
    );
    assert.deepEqual(asked, []);
  });

  void it("lists the forks newest first as minimal repositories as they are now, one whose owner is gone left out, with a next page", async () => {
    const { deps, counts, collabCalls } = world(stranger);
    const page = await listForks(deps, "hubber", "web", undefined, {
      limit: 2,
    });
    assert.deepEqual(
      [collabCalls.at(0)?.path, collabCalls.at(0)?.search],
      ["/forks", "?per_page=2"],
    );
    assert.deepEqual(
      page.items.map((f) => [
        f.id,
        f.full_name,
        f.private,
        f.fork,
        f.created_at,
      ]),
      // 4002's owner is gone, and its repository with it: the directory has no row for it.
      [[4001, "mona/web", false, true, "2026-12-15T08:00:00Z"]],
    );
    assert.equal(page.next, cursorOf("forks", "1797235200000.4002"));
    // The parent's row, its forks page, which of them the caller reads, and their rows now.
    within(counts, BOUNDS.listForks, 4);
  });

  void it("pages on with repo's own cursor, and refuses another sort or another list's cursor", async () => {
    const { deps, collabCalls } = world(stranger);
    const page = await listForks(deps, "hubber", "web", "newest", {
      cursor: cursorOf("forks", "1797235200000.4002"),
    });
    assert.equal(
      collabCalls.at(0)?.search,
      "?per_page=30&cursor=1797235200000.4002",
    );
    assert.deepEqual(page, { items: [], next: null });
    await assert.rejects(
      listForks(deps, "hubber", "web", "stargazers", {}),
      status(422),
    );
    await assert.rejects(
      listForks(deps, "hubber", "web", undefined, {
        cursor: cursorOf("id", 3),
      }),
      status(422),
    );
    await assert.rejects(
      listForks(deps, "hubber", "nothing", undefined, {}),
      status(404),
    );
  });

  void it("syncs a fork's branch: fast-forwarded, merged or already level, named as GitHub's upstream owner:branch", async () => {
    const { deps, counts, collabCalls } = world(mona);
    assert.deepEqual(
      await mergeUpstream(deps, "mona", "kiosk", { branch: "behind" }),
      {
        message:
          "Successfully fetched and fast-forwarded from upstream hubber:behind.",
        merge_type: "fast-forward",
        base_branch: "hubber:behind",
      },
    );
    assert.deepEqual(
      collabCalls.map((c) => [c.method, c.path, c.body]),
      [["POST", "/forks/merge-upstream", { branch: "behind" }]],
    );
    within(counts, BOUNDS.mergeUpstream, 3);
    assert.equal(
      (await mergeUpstream(deps, "mona", "kiosk", { branch: "main" }))
        .merge_type,
      "none",
    );
    assert.deepEqual(
      await mergeUpstream(deps, "mona", "kiosk", { branch: "diverged" }),
      {
        message:
          "Successfully fetched and merged from upstream hubber:diverged.",
        merge_type: "merge",
        base_branch: "hubber:diverged",
      },
    );
  });

  void it("refuses a sync with no branch, or by a stranger to the call, asking nothing", async () => {
    const { deps, collabCalls } = world(mona);
    await assert.rejects(mergeUpstream(deps, "mona", "kiosk", {}), status(422));
    await assert.rejects(
      mergeUpstream(world().deps, "mona", "kiosk", { branch: "main" }),
      status(401),
    );
    assert.equal(collabCalls.length, 0);
  });
});
