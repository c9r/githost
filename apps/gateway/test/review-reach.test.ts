// A review's reach (src/issues/reach.ts, pulls/store.ts submitReview and lineComment): the ask is
// judged for the summary and each line comment, handed to notify on each text's mention
// participants, kept on each (verdicts.reach, comments.reach) and read back as `reach`. A pending review's ask
// is made when it's submitted.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { marksOf } from "../src/issues/reach";

const A = "a".repeat(40);
const who = { repo: "rr", name: "ana", kind: "user" } as const;
const line = (body: string) => ({
  body,
  path: "README.md",
  line: 1,
  side: "RIGHT" as const,
  startLine: null,
  startSide: null,
  inReplyTo: null,
  commitId: null,
});

type Told = { login: string; reason: string; reach?: "now" | "send" };

describe("a review's reach", () => {
  it("is judged for the summary and each line comment, kept, and told", async () => {
    const stub = await constructed(repoStub(env, `review-reach-${Date.now()}`));
    const { review: n } = await stub.propose(who, {
      target: "refs/heads/main",
      topic: "",
      head: A,
      title: "t",
      description: null,
      reason: "api",
    });
    const ask = {
      asked: { kin: "now" as const, yo: "send" as const },
      mayNow: true,
    };
    const r = await stub.collab(who, {
      op: "review",
      n: n.id,
      event: "COMMENT",
      body: "@kin, a look?",
      commitId: null,
      comments: [line("@yo and @kin: this line")],
      reach: ask,
    });
    expect("ok" in r).toBe(true);
    const one = await stub.collab(
      { ...who, name: "bo" },
      {
        op: "lineComment",
        n: n.id,
        comment: line("@kin here"),
        reach: { asked: { kin: "now" }, mayNow: false },
      },
    );
    expect("ok" in one).toBe(true);
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      const comments = sql
        .exec<{ body: string; reach: string | null }>(
          "SELECT body, reach FROM comments ORDER BY id",
        )
        .toArray();
      expect(comments.map((c) => [c.body, c.reach])).toEqual([
        // In the order the text mentions them.
        ["@yo and @kin: this line", JSON.stringify({ yo: "send", kin: "now" })],
        // bo may not write here: the `now` is sent.
        ["@kin here", JSON.stringify({ kin: "send" })],
      ]);
      const told = sql
        .exec<{ type: string; notify: string }>(
          "SELECT type, notify FROM repo_events WHERE type IN ('pull_request_review', 'pull_request_review_comment') ORDER BY seq",
        )
        .toArray()
        .map((e) => [
          e.type,
          (JSON.parse(e.notify) as { participants: Told[] }).participants
            .filter((p) => p.reason === "mention")
            .map((p) => [p.login, p.reach]),
        ]);
      expect(told).toEqual([
        [
          "pull_request_review_comment",
          [
            ["yo", "send"],
            ["kin", "now"],
          ],
        ],
        ["pull_request_review", [["kin", "now"]]],
        ["pull_request_review_comment", [["kin", "send"]]],
      ]);
    });
  });

  it("asks for a pending review's comments when it's submitted", async () => {
    const stub = await constructed(
      repoStub(env, `pending-reach-${Date.now()}`),
    );
    const { review: n } = await stub.propose(who, {
      target: "refs/heads/main",
      topic: "",
      head: A,
      title: "t",
      description: null,
      reason: "api",
    });
    const started = await stub.collab(who, {
      op: "startPending",
      n: n.id,
      body: "",
      commitId: null,
      comments: [line("@kin, this?")],
    });
    if (!("ok" in started)) throw new Error(JSON.stringify(started));
    const done = await stub.collab(who, {
      op: "submitPending",
      n: n.id,
      id: started.ok as number,
      event: "COMMENT",
      body: "Done, @yo.",
      reach: { asked: { kin: "now", yo: "now" }, mayNow: true },
    });
    expect("ok" in done).toBe(true);
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      expect(
        sql
          .exec<{ reach: string | null }>("SELECT reach FROM comments")
          .toArray()
          .map((c) => marksOf(c.reach)),
      ).toEqual([[{ agent: "kin", act: "now" }]]);
      // The summary's choice is told with its mention.
      const summary = sql
        .exec<{ notify: string }>(
          "SELECT notify FROM repo_events WHERE type = 'pull_request_review'",
        )
        .toArray()
        .map((e) =>
          (JSON.parse(e.notify) as { participants: Told[] }).participants
            .filter((p) => p.reason === "mention")
            .map((p) => [p.login, p.reach]),
        );
      expect(summary).toEqual([[["yo", "now"]]]);
      expect(
        sql
          .exec<{ reach: string | null }>("SELECT reach FROM verdicts")
          .toArray()
          .map((v) => marksOf(v.reach)),
      ).toEqual([[{ agent: "yo", act: "now" }]]);
    });
  });

  it("is asked over GitHub's review routes and read back as `reach`", async () => {
    const ADMIN = {
      authorization: "Bearer test-admin",
      "content-type": "application/json",
    };
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await SELF.fetch(`http://h${path}`, {
        method,
        headers: ADMIN,
        body: body === undefined ? null : JSON.stringify(body),
      });
      const text = await res.text();
      return {
        status: res.status,
        json: (text === "" ? null : JSON.parse(text)) as Record<
          string,
          unknown
        >,
      };
    };
    const name = `rr-${Date.now()}`;
    expect(
      (await call("POST", "/api/repos", { name, writers: [] })).status,
    ).toBe(201);
    const stub = await constructed(repoStub(env, `acceptance/${name}`));
    const { review: n } = await stub.propose(
      { repo: name, name: "admin", kind: "admin" },
      {
        target: "refs/heads/main",
        topic: "",
        head: A,
        title: "t",
        description: null,
        reason: "api",
      },
    );
    const base = `/api/repos/${name}/pulls/${n.id}`;
    expect(
      (
        await call("POST", `${base}/reviews`, {
          event: "COMMENT",
          body: "@kin",
          reach: ["kin"],
        })
      ).status,
      "reach as a list",
    ).toBe(422);
    expect(
      (
        await call("POST", `${base}/reviews`, {
          body: "@kin",
          reach: { kin: "now" },
        })
      ).status,
      "a pending review chooses at submit",
    ).toBe(422);
    const rv = await call("POST", `${base}/reviews`, {
      event: "COMMENT",
      body: "@kin, a look?",
      reach: { kin: "now" },
    });
    expect(rv.status).toBe(200);
    expect(rv.json.reach).toEqual([{ agent: "kin", act: "now" }]);
    // A reply to a line comment: the same field on review comments.
    const root = await stub.collab(
      { repo: name, name: "admin", kind: "admin" },
      { op: "lineComment", n: n.id, comment: line("root") },
    );
    if (!("ok" in root)) throw new Error(JSON.stringify(root));
    const reply = await call(
      "POST",
      `${base}/comments/${String(root.ok)}/replies`,
      {
        body: "@yo, this?",
        reach: { yo: "now" },
      },
    );
    expect(reply.status).toBe(201);
    expect(reply.json.reach).toEqual([{ agent: "yo", act: "now" }]);
    const plain = await call(
      "POST",
      `${base}/comments/${String(root.ok)}/replies`,
      {
        body: "@yo",
      },
    );
    expect(plain.json.reach).toBeUndefined();
  });
});
