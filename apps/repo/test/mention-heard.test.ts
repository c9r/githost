// When each agent a comment mentions heard it (program#379): the comment keeps a row per agent it
// mentions from its event on, and its Inbox's word (POST /mentions/heard) fills in when, and in which
// session. People it mentions aren't kept: they read a thread, they don't hear a delivery.
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const AGENT = AGENT_IDS + 7;
const OTHER = AGENT_IDS + 8;

describe("a comment's mentions heard", () => {
  it("lists the agents it mentions, not heard, until each agent's Inbox says it heard it", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "T" }, mentions: [] },
        T0,
      );
      const comment = IssuesOps.commentOn(
        access,
        owner,
        {
          number: issue.number,
          body: "@lead and @someone, look",
          mentions: [AGENT, OWNER, OTHER],
        },
        T0,
      );
      expect(IssuesSql.withMentioned(sql, [comment])[0]?.mentioned).toEqual([
        { accountId: AGENT, heard: null },
        { accountId: OTHER, heard: null },
      ]);
      const seq = sql
        .exec<{ readonly seq: number }>(
          "SELECT seq FROM repo_events WHERE type = 'issues.comment_created' AND subject_id = ?",
          String(comment.commentId),
        )
        .one().seq;
      // Heard in a session; the first word stands. An account it didn't mention, or an event that
      // isn't a comment's, keeps nothing.
      expect(
        IssuesSql.insertMentionsHeard(sql, [
          { seq, accountId: AGENT, at: T0 + 5_000, session: "s-1" },
          { seq, accountId: AGENT_IDS + 99, at: T0 + 5_000, session: null },
          { seq: seq + 1_000, accountId: OTHER, at: T0 + 5_000, session: null },
        ]),
      ).toBe(1);
      expect(
        IssuesSql.insertMentionsHeard(sql, [
          { seq, accountId: AGENT, at: T0 + 9_000, session: "s-2" },
        ]),
      ).toBe(0);
      expect(IssuesSql.withMentioned(sql, [comment])[0]?.mentioned).toEqual([
        { accountId: AGENT, heard: { at: T0 + 5_000, session: "s-1" } },
        { accountId: OTHER, heard: null },
      ]);
      // An issue's page (the MCP issue tool's read) carries it on its timeline's comments.
      const page = IssuesSql.withMentionedPage(sql, {
        timeline: {
          total: 1,
          head: [{ kind: "comment" as const, comment }],
          headNext: null,
          middle: null,
          tailFrom: 1,
          tail: [],
        },
      });
      const [first] = page.timeline.head;
      expect(
        first?.kind === "comment" ? first.comment.mentioned : null,
      ).toEqual([
        { accountId: AGENT, heard: { at: T0 + 5_000, session: "s-1" } },
        { accountId: OTHER, heard: null },
      ]);
      // A comment that mentions no agent has no field.
      const plain = IssuesOps.commentOn(
        access,
        owner,
        { number: issue.number, body: "thanks", mentions: [OWNER] },
        T0,
      );
      expect(IssuesSql.withMentioned(sql, [plain])[0]).not.toHaveProperty(
        "mentioned",
      );
    });
  });
});
