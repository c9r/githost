import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, MAX_FILES, getCommit, getProvenance } from "../src/commits.ts";
import { HEAD, PARENT, TREE } from "./code-fake.ts";
import { ORIGIN, mona, within, world } from "./fakes.ts";

/** The commit's i-th listed file. */
function fileAt(files: unknown, i: number): Readonly<Record<string, unknown>> {
  assert.ok(Array.isArray(files));
  const f: unknown = files[i];
  assert.ok(typeof f === "object" && f !== null);
  return Object.fromEntries(Object.entries(f));
}

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("commits", () => {
  void it("gives a commit at a branch as GitHub's, its author named, its chain named, its files capped and said so", async () => {
    const { deps, counts } = world(mona);
    const { body: c, paging } = await getCommit(deps, "mona", "kiosk", "main", {
      page: null,
      perPage: null,
    });
    assert.equal(c["sha"], HEAD);
    assert.deepEqual(c["commit"], {
      author: {
        name: "Mona",
        email: "101+mona@noreply.githost.test",
        date: "2026-12-14T12:00:00Z",
      },
      committer: {
        name: "Mona",
        email: "101+mona@noreply.githost.test",
        date: "2026-12-14T12:00:00Z",
      },
      message: "Wrap the header",
      tree: {
        sha: TREE,
        url: ORIGIN + "/api/v3/repos/mona/kiosk/git/trees/" + TREE,
      },
      url: ORIGIN + "/api/v3/repos/mona/kiosk/git/commits/" + HEAD,
      comment_count: 0,
      verification: {
        verified: false,
        reason: "unsigned",
        signature: null,
        payload: null,
        verified_at: null,
      },
    });
    // GitHub's simple user, with the account's id, beside commit.author.
    assert.deepEqual(
      c["author"],
      simpleUser(ORIGIN, { id: 101, login: "mona", type: "User" }),
    );
    assert.deepEqual(c["parents"], [
      {
        sha: PARENT,
        url: ORIGIN + "/api/v3/repos/mona/kiosk/commits/" + PARENT,
        html_url: ORIGIN + "/mona/kiosk/commit/" + PARENT,
      },
    ]);
    assert.deepEqual(c["provenance"], {
      pushed_by: { login: "mona/scout", id: null, type: "Bot", kind: "agent" },
      on_behalf_of: { login: "mona", id: 101 },
      chain: [{ login: "mona", id: 101, type: "User" }],
      chain_ids: [101],
      sessions: [{ url: "https://claude.ai/code/session_01", via: "push" }],
    });
    const files = c["files"];
    assert.ok(Array.isArray(files));
    assert.equal(files.length, MAX_FILES);
    assert.equal(c["total_files"], 302);
    assert.equal(c["files_truncated"], true);
    // Its sums are every file's, and the pages go on from the 300 listed.
    assert.deepEqual(c["stats"], { additions: 302, deletions: 1, total: 303 });
    assert.deepEqual(paging, { page: 3, perPage: 100, listed: 302 });
    // The engine made no patch for the first file: it says so rather than leaving it out silently.
    assert.equal(fileAt(files, 0)["patch_too_large"], true);
    assert.equal("patch" in fileAt(files, 0), false);
    assert.equal(fileAt(files, 1)["patch"], "@@ -1 +1,2 @@\n x\n+y");
    // The code read and the sums', mona's account by login, the chain's names: no agent author, so
    // no owners read.
    within(counts, BOUNDS.getCommit, 4);
    assert.equal(counts.code, 2);
  });

  void it("pages a commit's files past the first 300, up to 3,000, and refuses an unknown ref as GitHub does", async () => {
    const { deps, counts } = world(mona);
    const { body, paging, beyond } = await getCommit(
      deps,
      "mona",
      "kiosk",
      HEAD,
      { page: 4, perPage: 100 },
    );
    const files = body["files"];
    assert.ok(Array.isArray(files));
    assert.equal(files.length, 2);
    assert.equal(fileAt(files, 0)["filename"], "src/f300.ts");
    assert.equal(body["files_truncated"], false);
    assert.equal(beyond, false);
    assert.deepEqual(paging, { page: 4, perPage: 100, listed: 302 });
    within(counts, BOUNDS.getCommit, 4);
    const past = await getCommit(deps, "mona", "kiosk", HEAD, {
      page: 31,
      perPage: 100,
    });
    assert.deepEqual(past.body["files"], []);
    await assert.rejects(
      getCommit(deps, "mona", "kiosk", "nowhere", {
        page: null,
        perPage: null,
      }),
      status(422),
    );
  });

  void it("gives a commit's provenance alone, in at most two calls", async () => {
    const { deps, counts } = world(mona);
    const p = await getProvenance(deps, "mona", "kiosk", "main");
    assert.equal(p["sha"], HEAD);
    assert.equal(
      p["commit_url"],
      ORIGIN + "/api/v3/repos/mona/kiosk/commits/" + HEAD,
    );
    assert.deepEqual(p["chain"], [{ login: "mona", id: 101, type: "User" }]);
    within(counts, BOUNDS.getProvenance, 2);
    await assert.rejects(
      getProvenance(deps, "mona", "kiosk", "nowhere"),
      status(422),
    );
  });
});
