// The notify recorder (event-path D) over real DO SQL: an issue's events, appended by the issues
// aspect's own ops, recorded against a fake outbox (piece A's writer stands in), and the rule's
// edges in the pure recipients function.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyRecipients from "../src/notify/notify-recipients.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import * as NotifyTeams from "../src/notify/notify-teams.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const person = acting(PERSON, "read");
const agent = acting(AGENT, "write", OWNER);

interface Put {
  readonly dest: string;
  readonly item: Notify.DeliveryItem;
}

/** Record every event after `after` into a fake outbox; what was put, by event type. */
function recordAll(
  access: Repo.ContextAccess,
  after = 0,
): { readonly type: string; readonly puts: readonly Put[] }[] {
  return EventsSql.selectAfter(access.context.sql, after, 100).map((event) => {
    const puts: Put[] = [];
    NotifyRecord.record(access.context, event, {
      put: (dest, item) => {
        // Deliveries only: a decision card (record-feed) isn't a notification.
        if (item.type === "inbox/delivery") puts.push({ dest, item });
      },
    });
    return { type: event.type, puts };
  });
}

const told = (puts: readonly Put[]): Record<string, Inbox.Reason | "look"> =>
  Object.fromEntries(
    puts.map((p) => [
      p.dest,
      p.item.delivery.look ? "look" : (p.item.delivery.reason ?? "look"),
    ]),
  );

describe("notify at ingest: the recorder", () => {
  it("tells an issue's assignee and mentions when it's opened, and gives the author a look", async () => {
    const out = await withCollab((access) => {
      IssuesOps.openIssue(
        access,
        owner,
        {
          create: { title: "Kiosk drops a frame", assignees: [PERSON] },
          mentions: [OTHER],
        },
        T0,
      );
      return recordAll(access);
    });
    const opened = out.find((e) => e.type === "issues.opened");
    expect(told(opened?.puts ?? [])).toEqual({
      ["inbox:" + String(PERSON)]: "assign",
      ["inbox:" + String(OTHER)]: "mention",
      ["inbox:" + String(OWNER)]: "look",
    });
    const d = opened?.puts[0]?.item.delivery;
    expect(d).toMatchObject({
      repo: { repoId: 1001 },
      subject: { type: "Issue", number: 1, title: "Kiosk drops a frame" },
      actor: { accountId: OWNER, kind: "User", ownerId: null },
      involved: { kind: "issue", key: "1", authorId: OWNER },
      at: T0,
    });
    // Every recipient's delivery is the same event, so the Inbox counts it once wherever it lands.
    expect(new Set(opened?.puts.map((p) => p.item.delivery.event)).size).toBe(
      1,
    );
    // Labeling notifies no one. (The assignment's own event tells the assignee again; the Inbox's
    // slot folds both into the one thread.)
    for (const e of out.filter((e) => e.type === "issues.labeled"))
      expect(e.puts.filter((p) => !p.item.delivery.look)).toEqual([]);
  });

  it("tells the author of a comment as `comment`, not the commenter, and an agent's change is a Bot's", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Mine" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(access.context.sql);
      IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "On it.", mentions: [] },
        T0 + 1,
      );
      return recordAll(access, after);
    });
    const c = out.find((e) => e.type === "issues.comment_created");
    expect(told(c?.puts ?? [])).toEqual({
      ["inbox:" + String(PERSON)]: "comment",
      ["inbox:" + String(AGENT)]: "look",
    });
    expect(c?.puts[0]?.item.delivery.actor).toEqual({
      accountId: AGENT,
      kind: "Bot",
      ownerId: OWNER,
    });
  });

  it("tells who commented before of a later comment, as on GitHub", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        agent,
        { create: { title: "Theirs" }, mentions: [] },
        T0,
      ).number;
      IssuesOps.commentOn(
        access,
        person,
        { number: n, body: "Change of plan.", mentions: [] },
        T0 + 1,
      );
      const after = EventsSql.lastSeq(access.context.sql);
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Done.", mentions: [] },
        T0 + 2,
      );
      return recordAll(access, after);
    });
    const c = out.find((e) => e.type === "issues.comment_created");
    expect(told(c?.puts ?? [])).toEqual({
      ["inbox:" + String(AGENT)]: "comment",
      ["inbox:" + String(PERSON)]: "comment",
      ["inbox:" + String(OWNER)]: "look",
    });
  });

  it("says how a comment asked each agent it mentions to hear it, a reader's `now` only sent", async () => {
    const reaches = async (by: ReturnType<typeof acting>): Promise<unknown> => {
      const out = await withCollab((access) => {
        const n = IssuesOps.openIssue(
          access,
          person,
          { create: { title: "Mine" }, mentions: [] },
          T0,
        ).number;
        const after = EventsSql.lastSeq(access.context.sql);
        IssuesOps.commentOn(
          access,
          by,
          {
            number: n,
            body: "Look.",
            mentions: [AGENT, OTHER],
            reach: new Map([[AGENT, "now"]]),
          },
          T0 + 1,
        );
        return recordAll(access, after);
      });
      return Object.fromEntries(
        (out[0]?.puts ?? [])
          .filter((p) => !p.item.delivery.look)
          .map((p) => [p.dest, p.item.delivery.reach]),
      );
    };
    const author = { ["inbox:" + String(PERSON)]: null };
    const other = { ["inbox:" + String(OTHER)]: null };
    expect(await reaches(owner)).toEqual({
      ...author,
      ...other,
      ["inbox:" + String(AGENT)]: "now",
    });
    expect(await reaches(person)).toEqual({
      ...other,
      ["inbox:" + String(AGENT)]: "send",
    });
  });

  it("tells the author of a close as a state change", async () => {
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Mine" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(access.context.sql);
      IssuesOps.editIssue(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      return recordAll(access, after);
    });
    const closed = out.find((e) => e.type === "issues.closed");
    expect(told(closed?.puts ?? [])).toMatchObject({
      ["inbox:" + String(PERSON)]: "state_change",
    });
  });
});

describe("notify at ingest: the rule", () => {
  const base: NotifyRecipients.Input = {
    type: "pulls.review_requested",
    actorId: OWNER,
    authorId: PERSON,
    assignees: [OTHER],
    mentions: [],
    participants: [],
    teamMentions: [],
    told: [],
    named: AGENT,
  };

  it("tells who commented before of a reply and a close, not of an edit, and never the actor", () => {
    const thread = {
      ...base,
      named: null,
      actorId: AGENT,
      participants: [77, OTHER, AGENT],
    };
    expect([
      ...NotifyRecipients.recipients({
        ...thread,
        type: "issues.comment_created",
      }),
    ]).toEqual([
      [PERSON, "comment"],
      [OTHER, "assign"],
      [77, "comment"],
    ]);
    expect(
      NotifyRecipients.recipients({ ...thread, type: "pulls.merged" }).get(77),
    ).toBe("comment");
    expect(
      NotifyRecipients.recipients({ ...thread, type: "issues.edited" }).has(77),
    ).toBe(false);
  });

  it("tells a mentioned team's members only where nothing else tells them, and never the actor", () => {
    expect([
      ...NotifyRecipients.recipients({
        ...base,
        type: "issues.comment_created",
        named: null,
        mentions: [AGENT],
        teamMentions: [OWNER, PERSON, OTHER, AGENT, 77],
      }),
    ]).toEqual([
      [PERSON, "comment"],
      [OTHER, "assign"],
      [AGENT, "mention"],
      [77, "team_mention"],
    ]);
  });

  it("names a requested reviewer last, over any other reason", () => {
    expect([
      ...NotifyRecipients.recipients({ ...base, mentions: [AGENT] }),
    ]).toEqual([
      [PERSON, "author"],
      [OTHER, "assign"],
      [AGENT, "review_requested"],
    ]);
  });

  it("never tells the actor, even when they're the author, an assignee and mentioned", () => {
    const r = NotifyRecipients.recipients({
      ...base,
      type: "issues.comment_created",
      actorId: PERSON,
      assignees: [PERSON],
      mentions: [PERSON],
      named: null,
    });
    expect(r.has(PERSON)).toBe(false);
  });

  it("tells no one of an event type outside the rule", () => {
    expect(NotifyRecipients.notifies("issues.labeled", 0)).toBe(false);
    // Someone turning auto-merge off tells nobody; a stop that does tells the agent.
    expect(NotifyRecipients.notifies("merge.auto_merge_disabled", 0)).toBe(
      false,
    );
    expect(NotifyRecipients.notifies("merge.auto_merge_disabled", 1)).toBe(
      true,
    );
    expect(
      NotifyRecipients.recipients({ ...base, type: "issues.labeled" }).size,
    ).toBe(0);
  });
});

describe("the teams an edit newly mentions", () => {
  it("leaves out one the old text mentioned, and counts one it only had in code as new", () => {
    const added = (before: string) =>
      NotifyTeams.newlyMentioned(["core", "web"], before);
    expect(added("")).toEqual(["core", "web"]);
    expect(added("Ask @Acme/Core.")).toEqual(["web"]);
    expect(added("Run `gh api @acme/core`.")).toEqual(["core", "web"]);
    expect(added("```\n@acme/core\n```\n@acme/web")).toEqual(["core"]);
  });
});
