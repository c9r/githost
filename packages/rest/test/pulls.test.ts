import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  createPull,
  createReply,
  createReview,
  createReviewComment,
  editPull,
  enqueuePull,
  getPull,
  listPulls,
  listReviewComments,
  mergePull,
  mergeQueue,
} from "../src/pulls.ts";
import { KIOSK, ORIGIN, WEB, mona, within, world } from "./fakes.ts";

const is422 = (e: unknown): boolean =>
  e instanceof HttpError && e.status === 422;

void describe("createPull", () => {
  void it("opens a pull from a fork's branch: its repository, then its tip from its own refs", async () => {
    const { deps, counts, collabCalls } = world(mona);
    await createPull(deps, "mona", "kiosk", {
      title: "Patch",
      head: "hubber:patch",
      head_repo: "hubber/web",
      base: "main",
    });
    assert.deepEqual(
      collabCalls.map((c) => [c.object, c.method, c.path, c.search]),
      [
        [
          "r" + String(WEB),
          "GET",
          "/refs",
          "?prefix=refs%2Fheads%2Fpatch&limit=1",
        ],
        ["r" + String(KIOSK), "POST", "/pulls", ""],
      ],
    );
    assert.deepEqual(collabCalls.at(1)?.body, {
      title: "Patch",
      head: { ref: "patch", repoId: WEB, oid: "f".repeat(40) },
      base: { ref: "main", repoId: KIOSK },
    });
    within(counts, BOUNDS.createPull, 6);
  });

  void it("shows the base and a fork head private as the caller reads them: public, or not readable", async () => {
    const seen = async (headRepo: string) => {
      const { deps } = world(mona);
      const p = await createPull(deps, "mona", "kiosk", {
        title: "Patch",
        head: "hubber:patch",
        head_repo: headRepo,
        base: "main",
      });
      return [p.base.repo.private, p.head.repo?.private];
    };
    assert.deepEqual(await seen("hubber/web"), [false, false]);
    // hubber/secret is one Mona can't read, so she can't open from it: 422, as for none at all
    // (docs/api/pulls.md), never the read's 404.
    await assert.rejects(
      seen("hubber/secret"),
      (e: unknown) =>
        e instanceof HttpError &&
        e.status === 422 &&
        e.message === "head: no repository hubber/secret",
    );
  });

  void it("refuses a fork head with no such repository or branch, opening nothing (422)", async () => {
    const { deps, collabCalls } = world(mona);
    await assert.rejects(
      createPull(deps, "mona", "kiosk", {
        title: "t",
        head: "hubber:patch",
        base: "main",
      }),
      is422,
    );
    await assert.rejects(
      createPull(deps, "mona", "kiosk", {
        title: "t",
        head: "hubber:nothing",
        head_repo: "hubber/web",
        base: "main",
      }),
      is422,
    );
    await assert.rejects(
      createPull(deps, "mona", "kiosk", {
        title: "t",
        head: "patch",
        head_repo: "web",
        base: "main",
      }),
      is422,
    );
    assert.equal(collabCalls.filter((c) => c.path === "/pulls").length, 0);
  });

  void it("opens the pull on the Repo object and answers GitHub's pull request", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const p = await createPull(deps, "Mona", "kiosk", {
      title: "Trim the footer",
      head: "mona:trim-footer",
      base: "main",
      body: "Shorter.",
    });
    assert.deepEqual(collabCalls, [
      {
        object: "r" + String(KIOSK),
        method: "POST",
        path: "/pulls",
        search: "",
        body: {
          title: "Trim the footer",
          body: "Shorter.",
          head: { ref: "trim-footer", repoId: KIOSK },
          base: { ref: "main", repoId: KIOSK },
        },
      },
    ]);
    assert.equal(p.number, 5);
    assert.equal(p.state, "open");
    assert.equal(p.head.ref, "trim-footer");
    assert.equal(p.base.ref, "main");
    assert.equal(p.url, ORIGIN + "/api/v3/repos/mona/kiosk/pulls/5");
    within(counts, BOUNDS.createPull, 4);
  });

  void it("refuses a body without title, head or base, and a fork's head, before any call", async () => {
    const { deps, counts } = world(mona);
    for (const body of [
      { head: "a", base: "main" },
      { title: "t", base: "main" },
      { title: "t", head: "a" },
      { title: "t", head: "a", base: "main", draft: "yes" },
    ])
      await assert.rejects(createPull(deps, "mona", "kiosk", body), is422);
    assert.equal(counts.repo, 0);
    await assert.rejects(
      createPull(deps, "mona", "kiosk", {
        title: "t",
        head: "octo:feature",
        base: "main",
      }),
      is422,
    );
  });

  void it("answers 404 for a repository the directory doesn't name", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      createPull(deps, "mona", "nope", { title: "t", head: "a", base: "b" }),
      (e) => e instanceof HttpError && e.status === 404,
    );
  });
});

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("pulls: list, read, edit, merge", () => {
  void it("lists a page of GitHub's pull requests, filters passed to Repo, its cursor wrapped", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const page = await listPulls(
      deps,
      "mona",
      "kiosk",
      { state: "all", head: "mona:trim-footer", sort: "updated" },
      { limit: 1 },
    );
    const asked = new URL("http://x" + (collabCalls[0]?.path ?? ""));
    assert.equal(asked.pathname, "/pulls");
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.head.ref, "trim-footer");
    assert.notEqual(page.next, null);
    within(counts, BOUNDS.listPulls, 4);
    await assert.rejects(
      listPulls(deps, "mona", "kiosk", { state: "merged" }, {}),
      status(422),
    );
    await assert.rejects(
      listPulls(deps, "mona", "kiosk", {}, { cursor: "bm9wZQ" }),
      status(422),
    );
  });

  void it("filters by a fork's head by the owner named: no such fork, an empty page, asking Repo nothing", async () => {
    const { deps, counts, collabCalls } = world(mona);
    assert.deepEqual(
      await listPulls(deps, "hubber", "web", { head: "nobody:patch" }, {}),
      { items: [], next: null },
    );
    assert.equal(collabCalls.length, 0);
    within(counts, BOUNDS.listPulls, 2);
  });

  void it("reads, and edits a body and the base, a branch of this repository", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const p = await getPull(deps, "mona", "kiosk", 5);
    assert.equal(
      p.url,
      ORIGIN + "/api/v3/repos/mona/kiosk/pulls/" + String(p.number),
    );
    assert.equal(p.base.repo.private, false);
    // What the merge gate says: GitHub's mergeable_state, and each blocker with what to do.
    assert.equal(p.mergeable_state, "blocked");
    assert.deepEqual(
      p.merge_blockers?.map((b) => [b.rule, b.reason, b.scope]),
      [["required_pull_request_reviews", "approval required", "pull"]],
    );
    // The people a blocker is about are named.
    assert.equal(
      p.merge_blockers?.[0]?.hint,
      "someone with write access approves its head. Owners: hubber, ghost",
    );
    // Who it waits on is named, never "ghost".
    assert.deepEqual(p.waiting_on, { kind: "merger", logins: ["hubber"] });
    within(counts, BOUNDS.getPull, 5);
    const rendered = await getPull(deps, "mona", "kiosk", 5, true);
    assert.equal(
      rendered.body_html,
      rendered.body === null || rendered.body === ""
        ? ""
        : `<p>${rendered.body}</p>`,
    );
    assert.equal("body_html" in p, false);
    const e = await editPull(deps, "mona", "kiosk", 5, { body: "Shorter." });
    assert.equal(e.body, "Shorter.");
    await editPull(deps, "mona", "kiosk", 5, { base: "next" });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      base: { ref: "next", repoId: KIOSK },
    });
    await assert.rejects(
      editPull(deps, "mona", "kiosk", 5, { base: 7 }),
      status(422),
    );
  });

  void it("merges with GitHub's method names and answers {sha, merged, message}", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const m = await mergePull(deps, "mona", "kiosk", 5, {
      merge_method: "rebase",
    });
    assert.deepEqual(m, {
      status: 200,
      body: {
        sha: "f".repeat(40),
        merged: true,
        message: "Pull Request successfully merged",
        bypass: null,
      },
    });
    assert.deepEqual(collabCalls.at(-1)?.body, { method: "rebase" });
    within(counts, BOUNDS.mergePull, 2);
    await assert.rejects(
      mergePull(deps, "mona", "kiosk", 5, { merge_method: "octopus" }),
      status(422),
    );
  });

  void it("answers a refused merge 405 with what blocks it and what conflicts", async () => {
    const { deps, counts } = world(mona);
    const refused = await mergePull(deps, "mona", "kiosk", 9, {});
    within(counts, BOUNDS.mergePull, 3);
    assert.deepEqual(refused, {
      status: 405,
      body: {
        message: "protected branch",
        merge_blockers: [
          {
            rule: "required_pull_request_reviews",
            reason: "approval required",
            hint: "someone with write access approves its head. Owners: hubber",
            scope: "pull",
          },
        ],
        conflicts: ["src/a.ts"],
      },
    });
  });
});

void describe("pulls: reviews and line comments", () => {
  void it("submits a review with line comments in Repo's words", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const r = await createReview(deps, "mona", "kiosk", 5, {
      event: "COMMENT",
      body: "Two notes.",
      comments: [{ path: "a.ts", line: 3, body: "Why?" }],
    });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      event: "COMMENT",
      body: "Two notes.",
      comments: [{ path: "a.ts", line: 3, body: "Why?" }],
    });
    assert.equal(r.user.login, "mona");
    within(counts, BOUNDS.createReview, 3);
    await assert.rejects(
      createReview(deps, "mona", "kiosk", 5, {
        event: "COMMENT",
        comments: [{ path: "a.ts", position: 4, body: "?" }],
      }),
      status(422),
    );
  });

  void it("lists line comments, comments on a line, and replies with only a body", async () => {
    const { deps, collabCalls } = world(mona);
    const page = await listReviewComments(deps, "mona", "kiosk", 5, {});
    assert.deepEqual(
      page.items.map((m) => [m.id, m.pull_request_review_id]),
      [[7, null]],
    );
    const c = await createReviewComment(deps, "mona", "kiosk", 5, {
      body: "Here.",
      path: "a.ts",
      line: 2,
      side: "LEFT",
    });
    assert.equal(c.body, "Here.");
    // The commit it was read at goes along, so a moved head is refused, not guessed at.
    const head = "a".repeat(40);
    await createReviewComment(deps, "mona", "kiosk", 5, {
      body: "Here.",
      path: "a.ts",
      line: 2,
      commit_id: head,
    });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      path: "a.ts",
      line: 2,
      body: "Here.",
      commitOid: head,
    });
    const reply = await createReply(deps, "mona", "kiosk", 5, 7, {
      body: "Because.",
    });
    assert.equal(reply.in_reply_to_id, 7);
    assert.deepEqual(collabCalls.at(-1)?.body, {
      path: "",
      line: 1,
      body: "Because.",
      inReplyTo: 7,
    });
    const viaInReplyTo = await createReviewComment(deps, "mona", "kiosk", 5, {
      body: "Also.",
      in_reply_to: 7,
    });
    assert.equal(viaInReplyTo.in_reply_to_id, 7);
    await assert.rejects(
      createReviewComment(deps, "mona", "kiosk", 5, { body: "x" }),
      status(422),
    );
  });
});

void describe("pulls: the merge queue", () => {
  void it("enqueues a pull and reads its base's queue, each entry's group named", async () => {
    const { deps, counts } = world(mona);
    const e = await enqueuePull(deps, "mona", "kiosk", 5, {});
    assert.deepEqual(
      [e.pull_number, e.state, e.base_ref],
      [5, "AWAITING_CHECKS", "main"],
    );
    assert.equal(e.merge_group?.head_ref, "gh-readonly-queue/main/pr-5");
    within(counts, BOUNDS.enqueuePull, 3);
    const q = await mergeQueue(deps, "mona", "kiosk", "main");
    assert.equal(q.branch, "main");
    assert.equal(q.entries[0]?.enqueuer.login, "mona");
    await assert.rejects(mergeQueue(deps, "mona", "kiosk", ""), status(422));
  });
});
