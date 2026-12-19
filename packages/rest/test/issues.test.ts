import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  createComment,
  createIssue,
  createLabel,
  createMilestone,
  createReaction,
  editIssue,
  getComment,
  getIssue,
} from "../src/issues.ts";
import {
  AGENT,
  HUBBER,
  KIOSK,
  MONA,
  ORIGIN,
  STRANGER,
  mona,
  within,
  world,
} from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("issues", () => {
  void it("opens an issue, its assignees' logins (a person, an agent) sent as ids", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const i = await createIssue(deps, "mona", "kiosk", {
      title: "The header overlaps on narrow screens",
      labels: ["bug", { name: "ui" }],
      assignees: ["Mona", "mona/helper"],
    });
    assert.deepEqual(
      collabCalls.map((c) => [c.object, c.method, c.path]),
      [["r" + String(KIOSK), "POST", "/issues"]],
    );
    assert.deepEqual(collabCalls[0]?.body, {
      title: "The header overlaps on narrow screens",
      labels: ["bug", "ui"],
      assignees: [MONA, AGENT],
    });
    assert.equal(i.number, 1);
    assert.equal(i.user.login, "mona");
    assert.equal(i.url, ORIGIN + "/api/v3/repos/mona/kiosk/issues/1");
    assert.deepEqual(
      i.labels.map((l) => l.name),
      ["bug"],
    );
    within(counts, BOUNDS.createIssue, 3);
  });

  void it("refuses a missing title, an unknown login and a bad milestone 422, Repo asked only to read the repository for the login", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(createIssue(deps, "mona", "kiosk", {}), status(422));
    await assert.rejects(
      createIssue(deps, "mona", "kiosk", { title: "t", assignees: ["nobody"] }),
      status(422),
    );
    await assert.rejects(
      createIssue(deps, "mona", "kiosk", { title: "t", milestone: "one" }),
      status(422),
    );
    // The unknown login's 422 reads the repository to the caller first (names.ts writeNames), so a
    // stranger gets the 404 a missing repository gets; nothing else asks Repo.
    assert.equal(counts.repo, 1);
    await assert.rejects(
      createIssue(deps, "mona", "nope", { title: "t" }),
      status(404),
    );
  });

  void it("adds the body as HTML when it's asked for, an empty one without rendering", async () => {
    const { deps, counts } = world(mona);
    const one = await getIssue(deps, "mona", "kiosk", 1, "full");
    assert.equal(one.body ?? "", "");
    assert.equal(one.body_html, "");
    assert.equal(counts.code, 0);
    assert.equal(
      "body_html" in (await getIssue(deps, "mona", "kiosk", 1)),
      false,
    );
  });

  void it("adds a comment's body as HTML when it's asked for, and only then", async () => {
    const { deps } = world(mona);
    const plain = await getComment(deps, "mona", "kiosk", 5);
    const rendered = await getComment(deps, "mona", "kiosk", 5, "html");
    assert.equal(
      rendered.body_html,
      plain.body === "" ? "" : `<p>${plain.body}</p>`,
    );
    assert.equal("body_html" in plain, false);
  });

  void it("reads and edits an issue: state and state_reason in GitHub's words", async () => {
    const { deps, collabCalls } = world(mona);
    const got = await getIssue(deps, "mona", "kiosk", 1);
    assert.equal(got.title, "The header overlaps on narrow screens");
    const closed = await editIssue(deps, "mona", "kiosk", 1, {
      state: "closed",
      state_reason: "completed",
      assignees: ["mona"],
    });
    assert.equal(closed.state, "closed");
    assert.equal(closed.state_reason, "completed");
    assert.deepEqual(collabCalls.at(-1)?.body, {
      state: "closed",
      stateReason: "completed",
      assignees: [MONA],
    });
    await assert.rejects(
      editIssue(deps, "mona", "kiosk", 1, { state: "done" }),
      status(422),
    );
  });

  void it("shows whom a comment mentioned and whether each heard it to its author, each agent to its owner and itself, and none to anyone else", async () => {
    const heard = {
      login: "mona/helper",
      type: "Bot",
      read_at: "2023-11-14T22:14:20Z",
      read_in: { session: "s-1", at: "2023-11-14T22:14:20Z" },
    };
    const author = await getComment(
      world({ accountId: HUBBER }).deps,
      "mona",
      "kiosk",
      5,
    );
    const { mentioned: told = [] } = author;
    assert.deepEqual(told[0], heard);
    assert.deepEqual(
      told.map((m) => [m.login, m.read_at]),
      [
        ["mona/helper", heard.read_at],
        [told[1]?.login, null],
      ],
    );
    // Mona owns both agents, though she didn't write the comment.
    const owner = await getComment(world(mona).deps, "mona", "kiosk", 5);
    const { mentioned: own = [] } = owner;
    assert.equal(own.length, 2);
    const stranger = await getComment(
      world({ accountId: STRANGER }).deps,
      "mona",
      "kiosk",
      5,
    );
    assert.equal("mentioned" in stranger, false);
    // The mentioned agent sees its own entry, and only its own (githost#70).
    const itself = await getComment(
      world({ accountId: AGENT }).deps,
      "mona",
      "kiosk",
      5,
    );
    assert.deepEqual(itself.mentioned, [heard]);
    assert.equal(MONA, mona.accountId);
  });

  void it("comments, and reacts to an issue and a comment", async () => {
    const { deps, collabCalls } = world(mona);
    const c = await createComment(deps, "mona", "kiosk", 1, {
      body: "Reproduced on 390 px.",
    });
    assert.equal(c.body, "Reproduced on 390 px.");
    assert.equal(c.issue_url, ORIGIN + "/api/v3/repos/mona/kiosk/issues/1");
    const r = await createReaction(deps, "mona", "kiosk", "issue-comment", 1, {
      content: "rocket",
    });
    assert.deepEqual(
      [r.reaction.content, r.reaction.user.login, r.created],
      ["rocket", "mona", true],
    );
    assert.equal(collabCalls.at(-1)?.path, "/issues/comments/1/reactions");
    // One the caller had already made: 200, as GitHub answers.
    const again = await createReaction(deps, "mona", "kiosk", "issue", 1, {
      content: "+1",
    });
    assert.equal(again.created, false);
    await assert.rejects(
      createReaction(deps, "mona", "kiosk", "issue", 1, { content: "wave" }),
      status(422),
    );
  });

  void it("sends whom a comment @mentions as ids, in the repository's one directory batch", async () => {
    const { deps, counts, collabCalls } = world(mona);
    // A person; a bare name the owner's agent has (it wins, as the engine links it); code and an
    // unknown name mention no one.
    await createComment(deps, "mona", "kiosk", 1, {
      body: "@Mona and @helper, see `@nobody`; @nobody else.",
    });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      body: "@Mona and @helper, see `@nobody`; @nobody else.",
      mentions: [MONA, AGENT],
    });
    within(counts, BOUNDS.createComment, 3);
    // Naming an agent by its owner's name mentions the agent, never its owner.
    await createComment(deps, "mona", "kiosk", 1, {
      body: "@mona/helper, go.",
    });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      body: "@mona/helper, go.",
      mentions: [AGENT],
    });
    // A text that mentions no one sends no mentions.
    await createIssue(deps, "mona", "kiosk", { title: "t", body: "Plain." });
    assert.deepEqual(collabCalls.at(-1)?.body, { title: "t", body: "Plain." });
  });

  void it("sends whom a comment mentions, by id, and no say in how they hear it: the Repo judges that from who wrote it", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const body = "@helper, please look.";
    await createComment(deps, "mona", "kiosk", 1, {
      body,
      reach: { "@Mona/helper": "send" },
    });
    assert.deepEqual(collabCalls.at(-1)?.body, { body, mentions: [AGENT] });
    within(counts, BOUNDS.createComment, 3);
  });

  void it("makes a label and a milestone", async () => {
    const { deps, counts } = world(mona);
    const l = await createLabel(deps, "mona", "kiosk", {
      name: "needs-human",
      color: "#fbca04",
    });
    assert.deepEqual([l.name, l.color], ["needs-human", "fbca04"]);
    within(counts, BOUNDS.createLabel, 2);
    const m = await createMilestone(deps, "mona", "kiosk", {
      title: "v0.2",
    });
    assert.deepEqual([m.number, m.title, m.creator.login], [1, "v0.2", "mona"]);
  });
});
