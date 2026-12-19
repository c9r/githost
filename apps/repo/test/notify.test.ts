// The notify recorder (event-path D) over real DO SQL: an issue's events, appended by the issues
// aspect's own ops, recorded against a fake outbox (piece A's writer stands in), and the rule's
// edges in the pure recipients function.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesXref from "../src/issues/issues-xref.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyActor from "../src/notify/notify-actor.ts";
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
  queued,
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
        // Deliveries only: what reaches the Inbox as a notification.
        if (item.type === "inbox/delivery") puts.push({ dest, item });
      },
    });
    return { type: event.type, puts };
  });
}

/** The one reference facet a delivery carries, whichever text it's held under. */
const refFacet = (d: Inbox.Delivery): string | undefined =>
  Object.entries(d.state?.now ?? {}).find(([k]) =>
    k.startsWith("referenced:"),
  )?.[1];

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

  it("gives whom a retired agent's work is handed to no look: it would read what they're being told", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        acting(PERSON, "write"),
        { create: { title: "Handed on", assignees: [AGENT] }, mentions: [] },
        T0,
      ).number;
      const row = IssuesSql.selectRow(sql, n);
      if (row === undefined) throw new Error("no issue");
      const after = EventsSql.lastSeq(sql);
      IssuesOps.setAssignees(access, owner, row, [OWNER], T0 + 1, {
        accountId: AGENT,
        ownerId: OWNER,
      });
      return recordAll(access, after);
    });
    // The agent's own line may have been passed to its heir already, and waits there unsettled: a
    // look from the removal would read it, and the assignment after it would then change nothing.
    expect(out.map((e) => [e.type, told(e.puts)])).toEqual([
      ["issues.unassigned", { ["inbox:" + String(AGENT)]: "assign" }],
      [
        "issues.assigned",
        {
          ["inbox:" + String(PERSON)]: "author",
          ["inbox:" + String(OWNER)]: "assign",
        },
      ],
    ]);
  });

  it("sends an edited or deleted comment's words to whoever may hold the old ones, unsubscribed or closed, as nobody's news", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Mine" }, mentions: [] },
        T0,
      ).number;
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "@other the old secret", mentions: [OTHER] },
        T0 + 1,
      );
      IssuesSql.watchIssue(sql, n, OTHER, false, T0 + 2);
      IssuesSql.update(sql, { number: n, state: "closed", updatedAt: T0 + 2 });
      const after = EventsSql.lastSeq(sql);
      IssuesOps.editComment(
        access,
        owner,
        { commentId, body: "Never mind.", mentions: [] },
        T0 + 3,
      );
      IssuesOps.deleteComment(access, owner, commentId, T0 + 4);
      // Read as they're recorded: the edit's words stand until the delete, so each from its own event.
      return { events: recordAll(access, after), commentId };
    });
    const words = (type: string): Record<string, unknown> =>
      Object.fromEntries(
        (out.events.find((e) => e.type === type)?.puts ?? [])
          .filter((p) => p.item.delivery.rewrite === true)
          .map((p) => [
            p.dest,
            [p.item.delivery.reason, p.item.delivery.state?.now],
          ]),
      );
    const held = {
      ["wrote:comment:" + String(out.commentId)]: "",
    };
    for (const type of ["issues.comment_edited", "issues.comment_deleted"])
      expect(words(type)).toEqual({
        ["inbox:" + String(PERSON)]: [null, held],
        ["inbox:" + String(OTHER)]: [null, held],
        ["inbox:" + String(OWNER)]: [null, held],
      });
    // An edit tells nobody else anything.
    expect(
      out.events
        .find((e) => e.type === "issues.comment_edited")
        ?.puts.every((p) => p.item.delivery.rewrite === true),
    ).toBe(true);
  });

  it("finds who a team's mention told, and takes the words back once the text names the team no more", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Mine" }, mentions: [] },
        T0,
      ).number;
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "@acme/core the old secret", mentions: [] },
        T0 + 1,
      );
      const page = (body: string): unknown[] => {
        const after = EventsSql.lastSeq(sql);
        IssuesOps.editComment(
          access,
          owner,
          { commentId, body, mentions: [] },
          T0 + 2,
        );
        const [event] = EventsSql.selectAfter(sql, after, 1);
        if (event === undefined) throw new Error("no event");
        const puts: Put[] = [];
        // The queue's page of the team's members (notify-actor.ts): one is the author, subscribed.
        NotifyRecord.rewriteTeamPage(
          access.context,
          event,
          {
            put: (dest, item) => {
              if (item.type === "inbox/delivery") puts.push({ dest, item });
            },
          },
          [OWNER, OTHER],
          ["core"],
        );
        return puts.map((p) => [
          p.dest,
          p.item.delivery.rewrite,
          Object.values(p.item.delivery.state?.now ?? {}).map((v) =>
            v === "" ? "" : "words",
          ),
        ]);
      };
      return {
        still: page("@acme/core never mind"),
        gone: page("Never mind"),
        asked: queued(access).filter((q) => q.type === "notify/team-page")
          .length,
      };
    });
    const other = "inbox:" + String(OTHER);
    expect(out.still).toEqual([[other, true, ["words"]]]);
    expect(out.gone).toEqual([[other, true, [""]]]);
    // Each edit asks for the team the text named before it.
    expect(out.asked).toBe(2);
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

  it("tells every earlier commenter of a long thread, a page of 25 with the event and the rest queued", async () => {
    const commenters = Array.from({ length: 30 }, (_, i) => 1001 + i);
    const out = await withCollab((access) => {
      const n = IssuesOps.openIssue(
        access,
        agent,
        { create: { title: "Long" }, mentions: [] },
        T0,
      ).number;
      for (const id of commenters)
        IssuesOps.commentOn(
          access,
          acting(id, "read"),
          { number: n, body: "Me too.", mentions: [] },
          T0 + 1,
        );
      const after = EventsSql.lastSeq(access.context.sql);
      const pageCount = (): number =>
        queued(access).filter((q) => q.type === "notify/participant-page")
          .length;
      const before = pageCount();
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Answered.", mentions: [] },
        T0 + 2,
      );
      // Its ingest records it once (collab's Record.event): one page queued for the rest.
      const pages = pageCount() - before;
      const first = recordAll(access, after);
      // The next page, as notify-actor runs it: after the last of the first.
      const [event] = EventsSql.selectAfter(access.context.sql, after, 1);
      const later: Put[] = [];
      if (event !== undefined)
        NotifyRecord.recordParticipantPage(
          access.context,
          event,
          {
            put: (dest, item) => {
              if (item.type === "inbox/delivery") later.push({ dest, item });
            },
          },
          1023,
          false,
        );
      return { first, pages, later };
    });
    const c = out.first.find((e) => e.type === "issues.comment_created");
    const firstTold = told(c?.puts ?? []);
    expect(firstTold["inbox:" + String(AGENT)]).toBe("comment");
    // The first page is 25 subscribers by account: the owner, by their own new comment (11, the actor,
    // never told), and the author (44) are two of them, so it ends at 1023.
    expect(firstTold["inbox:1001"]).toBe("comment");
    expect(firstTold["inbox:1023"]).toBe("comment");
    expect(firstTold["inbox:1024"]).toBeUndefined();
    expect(firstTold["inbox:" + String(OWNER)]).toBe("look");
    expect(out.pages).toBe(1);
    // The second page: the seven left, and nobody told already (the author, the actor).
    expect(told(out.later)).toEqual(
      Object.fromEntries(
        commenters.slice(23).map((id) => ["inbox:" + String(id), "comment"]),
      ),
    );
  });

  it("asks each account a comment mentions to look now, a writer's and a reader's alike", async () => {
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
    expect(await reaches(owner)).toEqual({
      ["inbox:" + String(PERSON)]: null,
      ["inbox:" + String(OTHER)]: "now",
      ["inbox:" + String(AGENT)]: "now",
    });
    expect(await reaches(person)).toEqual({
      ["inbox:" + String(OTHER)]: "now",
      ["inbox:" + String(AGENT)]: "now",
    });
  });

  it("tells an issue's subscribers, a status's agent too, of a reference from another, with its sentence, until it closes", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const b = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "One server runs it" }, mentions: [] },
        T0,
      ).number;
      // The agent named B in a status (said-ops.ts keep), and the owner unsubscribed from it.
      IssuesSql.subscribe(sql, b, [AGENT], "status", T0);
      IssuesSql.watchIssue(sql, b, OTHER, true, T0);
      IssuesSql.watchIssue(sql, b, OTHER, false, T0);
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Billing" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(sql);
      IssuesOps.commentOn(
        access,
        owner,
        {
          number: a,
          body:
            "Checked the cron.\nIt runs on two servers, so #" +
            String(b) +
            " is wrong. More later.",
          mentions: [],
        },
        T0 + 1,
      );
      const referenced = recordAll(access, after);
      // A private repository's reference: who reads B may not read it, so no words.
      const before = EventsSql.lastSeq(sql);
      IssuesXref.received(
        access.context,
        b,
        { repoId: 77, number: 5, isPull: false, said: undefined },
        T0 + 1,
      );
      const hidden = recordAll(access, before);
      // Closed, its subscribers hear the close and nothing after.
      IssuesOps.editIssue(
        access,
        person,
        { number: b, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      const closedAt = EventsSql.lastSeq(sql);
      IssuesOps.commentOn(
        access,
        owner,
        { number: b, body: "Late word.", mentions: [] },
        T0 + 3,
      );
      return { referenced, hidden, late: recordAll(access, closedAt) };
    });
    const x = out.referenced.find((e) => e.type === "issues.cross_referenced");
    // B's author and the agent subscribed by its status; not the owner, who wrote it and unsubscribed.
    expect(told(x?.puts ?? [])).toEqual({
      ["inbox:" + String(PERSON)]: "subscribed",
      ["inbox:" + String(AGENT)]: "subscribed",
      ["inbox:" + String(OWNER)]: "look",
    });
    const toAgent = x?.puts.find((p) => p.dest === "inbox:" + String(AGENT));
    const facet =
      toAgent?.item.type === "inbox/delivery"
        ? refFacet(toAgent.item.delivery)
        : undefined;
    expect(JSON.parse(facet ?? "{}")).toEqual({
      from: "here",
      number: 2,
      title: "Billing",
      words:
        "Checked the cron. It runs on two servers, so #1 is wrong. More later.",
    });
    const quiet = out.hidden
      .find((e) => e.type === "issues.cross_referenced")
      ?.puts.find((p) => p.dest === "inbox:" + String(AGENT));
    expect(
      quiet?.item.type === "inbox/delivery"
        ? quiet.item.delivery.state?.now["referenced:77.5.body"]
        : undefined,
    ).toBe(JSON.stringify({ from: "private" }));
    const late = out.late.find((e) => e.type === "issues.comment_created");
    expect(told(late?.puts ?? [])["inbox:" + String(AGENT)]).toBeUndefined();
  });

  it("quotes a comment by its author, and the passage that mentions someone, from the row", async () => {
    const out = await withCollab((access) => {
      const sql = access.context.sql;
      const n = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Parser" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(sql);
      IssuesOps.commentOn(
        access,
        owner,
        {
          number: n,
          body: "Looked at it.\n\n@person can you take the parser?",
          mentions: [PERSON],
        },
        T0 + 1,
      );
      return recordAll(access, after);
    });
    const posted = out.find((e) => e.type === "issues.comment_created");
    const put = posted?.puts.find((p) => p.dest === "inbox:" + String(PERSON));
    const now =
      put?.item.type === "inbox/delivery"
        ? put.item.delivery.state?.now
        : undefined;
    const key = Object.keys(now ?? {}).find((k) =>
      k.startsWith("wrote:comment:"),
    );
    expect(key).toBeDefined();
    expect(JSON.parse(now?.[key ?? ""] ?? "{}")).toEqual({
      by: OWNER,
      at: T0 + 1,
      words: "Looked at it.\n\n@person can you take the parser?",
      more: false,
      passages: ["@person can you take the parser?"],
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
    unsubscribed: new Set(),
    teamMentions: [],
    told: [],
    named: AGENT,
  };

  it("tells a subscriber by a status or a watch as subscribed, and one who unsubscribed only what names them", () => {
    const thread = {
      ...base,
      type: "issues.comment_created" as const,
      named: null,
      actorId: 99,
      participants: [
        { accountId: AGENT, reason: "status" as const },
        { accountId: 78, reason: "manual" as const },
      ],
    };
    expect(Object.fromEntries(NotifyRecipients.recipients(thread))).toEqual({
      [PERSON]: "comment",
      [OTHER]: "assign",
      [AGENT]: "subscribed",
      78: "subscribed",
    });
    // The author unsubscribed: not told of a comment, but a mention still reaches them.
    const quiet = { ...thread, unsubscribed: new Set([PERSON]) };
    expect(NotifyRecipients.recipients(quiet).has(PERSON)).toBe(false);
    expect(
      NotifyRecipients.recipients({ ...quiet, mentions: [PERSON] }).get(PERSON),
    ).toBe("mention");
  });

  it("tells who commented before of a reply and a close, not of an edit, and never the actor", () => {
    const thread = {
      ...base,
      named: null,
      actorId: AGENT,
      participants: [77, OTHER, AGENT].map((accountId) => ({
        accountId,
        reason: "comment" as const,
      })),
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

  it("tells whom a retired agent's work was handed to, though the hand-back acted as them", () => {
    const handed = {
      ...base,
      type: "issues.assigned" as const,
      actorId: OTHER,
      named: OTHER,
    };
    expect(NotifyRecipients.recipients(handed).has(OTHER)).toBe(false);
    expect(
      NotifyRecipients.recipients({ ...handed, handedBack: true }).get(OTHER),
    ).toBe("assign");
    // Only the one it names: an actor it doesn't name still isn't told of its own act.
    expect(
      NotifyRecipients.recipients({
        ...handed,
        handedBack: true,
        named: AGENT,
      }).has(OTHER),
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

  it("tells a mentioned team's member who's only in the thread as a team mention, so an agent wakes", () => {
    const told = NotifyRecipients.recipients({
      ...base,
      type: "issues.comment_created",
      named: null,
      actorId: 99,
      participants: [
        { accountId: AGENT, reason: "comment" as const },
        { accountId: 77, reason: "manual" as const },
        { accountId: 78, reason: "comment" as const },
      ],
      teamMentions: [PERSON, OTHER, AGENT, 77],
    });
    expect(Object.fromEntries(told)).toEqual({
      [PERSON]: "comment", // the author keeps theirs
      [OTHER]: "assign",
      [AGENT]: "team_mention",
      77: "team_mention",
      78: "comment",
    });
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

describe("a reference's line follows the text that made it", () => {
  /** Run the queued notify/named-page turns, each into a fake outbox; what each put. */
  function namedPages(access: Repo.ContextAccess): Put[] {
    const puts: Put[] = [];
    const { sql } = access.context;
    for (;;) {
      const [row] = sql
        .exec<{ id: number; payload: string }>(
          "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'notify/named-page' ORDER BY messageId LIMIT 1",
        )
        .toArray();
      if (row === undefined) return puts;
      sql.exec("DELETE FROM actor_queue WHERE messageId = ?", row.id);
      const message: NotifyRecord.NamedPageMessage = {
        type: "notify/named-page",
        ...(JSON.parse(row.payload) as Omit<
          NotifyRecord.NamedPageMessage,
          "type"
        >),
      };
      NotifyRecord.recordNamedPage(
        access.context,
        message,
        {
          put: (dest, item) => {
            if (item.type === "inbox/delivery") puts.push({ dest, item });
          },
        },
        T0,
      );
    }
  }

  it("tells the named issue's subscribers the sentence as edited, then nothing once it's edited away or deleted", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const b = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Cron" }, mentions: [] },
        T0,
      ).number;
      IssuesSql.subscribe(sql, b, [AGENT], "status", T0);
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Billing" }, mentions: [] },
        T0,
      ).number;
      const said = (body: string) =>
        IssuesOps.commentOn(
          access,
          owner,
          { number: a, body, mentions: [] },
          T0 + 1,
        ).commentId;
      const first = said("The old secret is in #" + String(b) + ".");
      // A second text naming it too: the line was told from the first, so the second's edits say nothing.
      const second = said("And #" + String(b) + " again.");
      recordAll(access);
      const edit = (commentId: number, body: string, at: number) => {
        IssuesOps.editComment(
          access,
          owner,
          { commentId, body, mentions: [] },
          at,
        );
        return namedPages(access);
      };
      return {
        repoId: access.context.entity.repoId,
        a,
        first,
        reworded: edit(first, "Fixed: #" + String(b) + " is fine.", T0 + 2),
        other: edit(second, "And #" + String(b) + " once more.", T0 + 3),
        away: edit(first, "Fixed, nothing to see.", T0 + 4),
        back: edit(first, "Back to #" + String(b) + ".", T0 + 5),
        deleted: (() => {
          IssuesOps.deleteComment(access, owner, first, T0 + 6);
          return namedPages(access);
        })(),
      };
    });
    const key = (puts: readonly Put[]) =>
      puts.map((p) => [
        p.dest,
        p.item.delivery.rewrite,
        p.item.delivery.reason,
        Object.keys(p.item.delivery.state?.now ?? {}),
      ]);
    const facet =
      "referenced:" +
      String(out.repoId) +
      "." +
      String(out.a) +
      "." +
      String(out.first);
    // Its subscribers: B's author and the agent subscribed by its status.
    expect(key(out.reworded)).toEqual([
      ["inbox:" + String(PERSON), true, null, [facet]],
      ["inbox:" + String(AGENT), true, null, [facet]],
    ]);
    const words = (puts: readonly Put[]) =>
      puts.map((p) => p.item.delivery.state?.now[facet]);
    expect(JSON.parse(words(out.reworded)[0] ?? "")).toEqual({
      from: "here",
      number: out.a,
      title: "Billing",
      words: "Fixed: #1 is fine.",
    });
    expect(out.other).toEqual([]);
    expect(words(out.away)).toEqual(["", ""]);
    // Named again: nothing holds the line now, and naming it anew is recorded once already.
    expect(out.back).toEqual([]);
    expect(words(out.deleted)).toEqual(["", ""]);
  });

  it("costs a page's turn at most its declared rows, past a page of subscribers", async () => {
    const rows = await withCollab(async (access) => {
      const { sql } = access.context;
      const b = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Cron" }, mentions: [] },
        T0,
      ).number;
      IssuesSql.subscribe(
        sql,
        b,
        Array.from({ length: 40 }, (_, i) => 300_000 + i),
        "manual",
        T0,
      );
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Billing" }, mentions: [] },
        T0,
      ).number;
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: a, body: "See #" + String(b) + ".", mentions: [] },
        T0 + 1,
      );
      recordAll(access);
      IssuesOps.editComment(
        access,
        owner,
        { commentId, body: "Never mind.", mentions: [] },
        T0 + 2,
      );
      const [row] = sql
        .exec<{ payload: string }>(
          "DELETE FROM actor_queue WHERE type = 'notify/named-page' RETURNING payload",
        )
        .toArray();
      if (row === undefined) throw new Error("no page queued");
      const cursors: {
        readonly rowsRead: number;
        readonly rowsWritten: number;
      }[] = [];
      const exec = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const c = exec(query, ...bindings);
        cursors.push(c);
        return c;
      }) as typeof sql.exec;
      try {
        await NotifyActor.receive(
          access,
          JSON.parse(row.payload) as NotifyActor.Message,
        );
      } finally {
        sql.exec = exec;
      }
      return {
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
      };
    });
    console.log(
      `notify/named-page, a full page: ${String(rows.read)} R / ${String(rows.written)} W`,
    );
    const declared = NotifyActor.policies["notify/named-page"].rows;
    expect(rows.read).toBeLessThanOrEqual(declared?.read ?? 0);
    expect(rows.written).toBeLessThanOrEqual(declared?.written ?? 0);
  });

  it("keys the first naming by the comment that made it", async () => {
    const out = await withCollab((access) => {
      const b = IssuesOps.openIssue(
        access,
        person,
        { create: { title: "Cron" }, mentions: [] },
        T0,
      ).number;
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Billing" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(access.context.sql);
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: a, body: "See #" + String(b) + ".", mentions: [] },
        T0 + 1,
      );
      const x = recordAll(access, after).find(
        (e) => e.type === "issues.cross_referenced",
      );
      return {
        repoId: access.context.entity.repoId,
        a,
        commentId,
        keys: Object.keys(x?.puts[0]?.item.delivery.state?.now ?? {}),
      };
    });
    expect(out.keys).toEqual([
      "referenced:" +
        String(out.repoId) +
        "." +
        String(out.a) +
        "." +
        String(out.commentId),
    ]);
  });
});

describe("what an edit costs, by how many hold the old words", () => {
  /**
   * The request's own turn: the edit and its ingest's first page (PAGE of 25 recipients). The rest
   * waits on the queue a page a turn, so a larger audience means more queued turns, never a costlier
   * request. Rows are SQLite's own count, every statement the turn ran.
   */
  async function editOn(subscribers: number): Promise<{
    read: number;
    written: number;
    pages: number;
  }> {
    return withCollab((access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        agent,
        { create: { title: "Busy" }, mentions: [] },
        T0,
      ).number;
      const ids = Array.from({ length: subscribers }, (_, i) => 200_000 + i);
      for (let i = 0; i < ids.length; i += 500)
        IssuesSql.subscribe(sql, n, ids.slice(i, i + 500), "manual", T0);
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "The old words.", mentions: [] },
        T0 + 1,
      );
      // The comment reaches everyone first, so the edit has words to take back.
      recordAll(access);
      const after = EventsSql.lastSeq(sql);
      const pagesBefore = queued(access).filter(
        (q) => q.type === "notify/participant-page",
      ).length;
      const cursors: {
        readonly rowsRead: number;
        readonly rowsWritten: number;
      }[] = [];
      const exec = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const c = exec(query, ...bindings);
        cursors.push(c);
        return c;
      }) as typeof sql.exec;
      try {
        IssuesOps.editComment(
          access,
          owner,
          { commentId, body: "The new words.", mentions: [] },
          T0 + 2,
        );
        recordAll(access, after);
      } finally {
        sql.exec = exec;
      }
      return {
        read: cursors.reduce((s, c) => s + c.rowsRead, 0),
        written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
        pages:
          queued(access).filter((q) => q.type === "notify/participant-page")
            .length - pagesBefore,
      };
    });
  }

  it("costs the request the same turn for 1,000 and 10,000, only more queued pages", async () => {
    const ten = await editOn(10);
    const thousand = await editOn(1_000);
    const tenThousand = await editOn(10_000);
    console.log(
      `edit, request turn: 10 → ${String(ten.read)} R / ${String(ten.written)} W, ${String(ten.pages)} pages queued; ` +
        `1,000 → ${String(thousand.read)} R / ${String(thousand.written)} W, ${String(thousand.pages)} queued; ` +
        `10,000 → ${String(tenThousand.read)} R / ${String(tenThousand.written)} W, ${String(tenThousand.pages)} queued`,
    );
    // A page is queued, not run: one queued message, whatever the audience.
    expect(tenThousand.pages).toBe(thousand.pages);
    // The same rows within a few, whatever the audience past a page.
    expect(Math.abs(tenThousand.read - thousand.read)).toBeLessThanOrEqual(10);
    expect(
      Math.abs(tenThousand.written - thousand.written),
    ).toBeLessThanOrEqual(10);
  });
});
