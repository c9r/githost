// What someone edited away or deleted leaves every copy the repository made of it (events/words.ts):
// its own log, which anyone who reads here reads, the timeline, a decision's note, and what it sends
// the Tenant's feed and people's Inboxes. Each case writes a secret, takes it back, and looks for it
// in every row but the one place meant to keep it: the versions an undo reads, which only those who
// could have made the change see. tenant-domain.test.ts has the Tenant's side, and
// tests/system/erased-words.test.ts the whole system's.
import { describe, expect, it } from "vitest";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DecisionsOps from "../src/decisions/decisions-ops.ts";
import * as DecisionsSql from "../src/decisions/decisions-sql.ts";
import { withoutSentence, withoutWords } from "../src/events/words.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import {
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const SECRET = "hunter2-is-the-password";
const A = "a".repeat(40);
const B = "b".repeat(40);
const owner = acting(OWNER, "admin");

function openIssue(access: Repo.ContextAccess, body = "Badly"): number {
  return IssuesOps.openIssue(
    access,
    owner,
    { create: { title: "It breaks", body }, mentions: [] },
    T0,
  ).number;
}

function openPull(access: Repo.ContextAccess): number {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
  return PullsOps.openPull(
    access,
    owner,
    {
      create: {
        title: "Fix it",
        head: { ref: "fix", oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

/** The tables with the secret in any row, but the versions' and the text itself. */
function tablesWith(sql: SqlStorage, kept: readonly string[]): string[] {
  const tables = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' " +
        "AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray()
    .map((t) => t.name);
  return tables.filter(
    (t) =>
      !t.endsWith("_versions") &&
      !kept.includes(t) &&
      JSON.stringify(
        sql
          .exec(`SELECT * FROM "${t}"`)
          .toArray()
          // A log row's sends are the outbox until the fan-out sends them (EventsSql.sent).
          .map((r) => (t === "repo_events" ? { ...r, sends: null } : r)),
      ).includes(SECRET),
  );
}

/** What the feed shows of each comment or review once the Tenant has applied all it was sent. */
function shown(context: Repo.Context): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of ReplicationOps.pending(context).filter((r) =>
    r.dest.startsWith("tenant:"),
  )) {
    const e = parseEvent(JSON.parse(row.event));
    if (e === null) throw new Error("the Tenant refuses " + row.event);
    if (e.type === "feed/reworded")
      out[e.subject.kind + "/" + e.subject.id] = e.excerpt.text;
    if (e.type === "feed/event") {
      const excerpt: unknown = e.payload.excerpt;
      if (typeof excerpt === "object" && excerpt !== null)
        out[String(e.subject?.kind) + "/" + String(e.subject?.id)] = String(
          Reflect.get(excerpt, "text"),
        );
      // Nothing else a feed row keeps is anyone's text.
      const { excerpt: _, ...rest } = e.payload;
      expect(JSON.stringify(rest)).not.toContain(SECRET);
    }
  }
  return out;
}

/**
 * The outbox holds what was said until it's sent: in order, so the last word wins (`shown`). It's
 * each log row's sends until the fan-out goes through it, then stream_held for a destination behind.
 */
const SENT = "stream_held";

describe("words taken back leave every copy", () => {
  it("a comment: edited, deleted, and restored", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openIssue(access);
      const post = () =>
        IssuesOps.commentOn(
          access,
          owner,
          { number, body: SECRET, mentions: [] },
          T0 + 1,
        ).commentId;
      const edited = post();
      IssuesOps.editComment(
        access,
        owner,
        { commentId: edited, body: "never mind", mentions: [] },
        T0 + 2,
      );
      const afterEdit = tablesWith(sql, [SENT]);
      const deleted = post();
      IssuesOps.deleteComment(access, owner, deleted, T0 + 3);
      const said = shown(access.context);
      // The tombstone's own row keeps the text for its window, and no read gives it.
      const afterDelete = tablesWith(sql, [SENT, "issue_comments"]);
      IssuesOps.restoreVersion(
        access,
        owner,
        { thingId: "comment/" + String(deleted), version: 1 },
        T0 + 4,
      );
      return {
        edited,
        deleted,
        afterEdit,
        afterDelete,
        said,
        restored: shown(access.context)["issue-comment/" + String(deleted)],
      };
    });
    expect(out.afterEdit).toEqual([]);
    expect(out.afterDelete).toEqual([]);
    expect(out.said).toEqual({
      ["issue-comment/" + String(out.edited)]: "never mind",
      ["issue-comment/" + String(out.deleted)]: "",
    });
    expect(out.restored).toBe(SECRET);
  });

  it("an issue's and a pull request's body", async () => {
    const left = await withCollab((access) => {
      const { sql } = access.context;
      for (const number of [openIssue(access, SECRET), openPull(access)]) {
        for (const body of [SECRET + "!", "never mind"])
          IssuesOps.editIssue(
            access,
            owner,
            { number, patch: { body }, mentions: [] },
            T0 + 1,
          );
      }
      shown(access.context);
      return {
        tables: tablesWith(sql, [SENT]),
        // Told nobody's Inbox the text, edited or not.
        inboxes: ReplicationOps.pending(access.context).filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes(SECRET),
        ).length,
      };
    });
    expect(left).toEqual({ tables: [], inboxes: 0 });
  });

  it("what asked someone: their Inbox's copy follows, whoever changes it, and nobody else is sent it", async () => {
    const out = await withCollab((access) => {
      const number = openIssue(access);
      // The last words each Inbox is sent of the comment that mentions PERSON.
      const last = (id: number): Record<string, string> => {
        const sent: Record<string, string> = {};
        for (const r of ReplicationOps.pending(access.context)) {
          if (!r.dest.startsWith("inbox:")) continue;
          const delivery: unknown = Reflect.get(
            Object(JSON.parse(r.event)),
            "delivery",
          );
          const asked: unknown = Reflect.get(Object(delivery), "asked");
          if (Reflect.get(Object(asked), "from") === "comment:" + String(id))
            sent[r.dest] = String(Reflect.get(Object(asked), "words"));
        }
        return sent;
      };
      const ask = () =>
        IssuesOps.commentOn(
          access,
          owner,
          { number, body: SECRET, mentions: [PERSON] },
          T0 + 1,
        ).commentId;
      const admin = acting(PERSON, "admin");
      const edited = ask();
      const asked = last(edited);
      IssuesOps.editComment(
        access,
        owner,
        { commentId: edited, body: "never mind", mentions: [] },
        T0 + 2,
      );
      const byWriter = ask();
      IssuesOps.deleteComment(access, owner, byWriter, T0 + 3);
      // The one asked takes it back themselves: their own copy goes too.
      const byAsked = ask();
      IssuesOps.deleteComment(access, admin, byAsked, T0 + 4);
      const team = IssuesOps.commentOn(
        access,
        owner,
        {
          number,
          body: SECRET,
          mentions: [],
          teamMentions: { members: [OTHER], rest: null },
        },
        T0 + 5,
      ).commentId;
      return {
        asked,
        team: {
          ofIt: last(team),
          told: ReplicationOps.pending(access.context).some(
            (r) =>
              r.dest === "inbox:" + String(OTHER) &&
              /team_mention/.test(r.event),
          ),
        },
        edited: last(edited),
        byWriter: last(byWriter),
        byAsked: last(byAsked),
      };
    });
    const person = "inbox:" + String(PERSON);
    expect(out).toEqual({
      asked: { [person]: SECRET },
      // Through a team: told, with no copy of the words, since no edit would reach it.
      team: { ofIt: {}, told: true },
      edited: { [person]: "never mind" },
      byWriter: { [person]: "" },
      byAsked: { [person]: "" },
    });
  });

  it("asking someone else asks nothing of whoever asks; taking it on yourself does", async () => {
    const out = await withCollab((access) => {
      const number = openIssue(access);
      const assign = (assignees: readonly number[], at: number): void => {
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { assignees }, mentions: [] },
          at,
        );
      };
      const askedOf = (id: number): unknown =>
        ReplicationOps.pending(access.context)
          .filter((r) => r.dest === "inbox:" + String(id))
          .map((r) => {
            const d: unknown = Reflect.get(
              Object(JSON.parse(r.event)),
              "delivery",
            );
            const state: unknown = Reflect.get(Object(d), "state");
            return Reflect.get(
              Object(Reflect.get(Object(state), "now")),
              "assigned",
            ) as unknown;
          })
          .findLast((v) => v !== undefined);
      assign([PERSON], T0 + 1);
      const other = [askedOf(PERSON), askedOf(OWNER)];
      assign([PERSON, OWNER], T0 + 2);
      return { other, self: [askedOf(PERSON), askedOf(OWNER)] };
    });
    expect(out).toEqual({ other: ["1", undefined], self: ["1", "1"] });
  });

  it("a line comment and a review", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openPull(access);
      const line = {
        path: "a.ts",
        body: SECRET,
        line: 1,
        side: "RIGHT" as const,
      };
      const [edited, deleted] = [1, 2].map(
        (n) =>
          PullsOps.commentOnLine(access, owner, number, line, T0 + n).commentId,
      );
      if (edited === undefined || deleted === undefined)
        throw new Error("two comments");
      const review = PullsOps.submitReview(
        access,
        acting(PERSON, "write"),
        number,
        { event: "COMMENT", body: SECRET },
        T0 + 3,
      ).reviewId;
      PullsOps.editLineComment(access, owner, edited, "never mind", T0 + 4);
      PullsOps.deleteLineComment(access, owner, deleted, T0 + 5);
      PullsOps.editReview(
        access,
        acting(PERSON, "write"),
        number,
        review,
        "",
        T0 + 6,
      );
      return {
        ids: [edited, deleted, review],
        said: shown(access.context),
        left: tablesWith(sql, [SENT, "review_comments"]),
      };
    });
    const [edited, deleted, review] = out.ids;
    expect(out.said).toEqual({
      ["review-comment/" + String(edited)]: "never mind",
      ["review-comment/" + String(deleted)]: "",
      ["review/" + String(review)]: "",
    });
    expect(out.left).toEqual([]);
  });

  it("a decision's note: in no event, and gone with the review it became", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openPull(access);
      const person = acting(PERSON, "write");
      DecisionsOps.askReview(access, owner, number, PERSON, T0);
      const asked = DecisionsSql.selectOpen(sql, number)[0];
      if (asked === undefined) throw new Error("not asked");
      DecisionsOps.act(
        access,
        person,
        asked.id,
        { action: "feedback", note: SECRET },
        T0 + 1,
      );
      const decided = DecisionsSql.select(sql, asked.id)?.note;
      const kept = tablesWith(sql, [SENT, "decisions", "reviews"]);
      const review = sql
        .exec<{ id: number }>("SELECT review_id AS id FROM reviews")
        .one().id;
      PullsOps.editReview(access, person, number, review, "Say more", T0 + 2);
      shown(access.context);
      return {
        decided,
        kept,
        note: DecisionsSql.select(sql, asked.id)?.note,
        left: tablesWith(sql, [SENT]),
      };
    });
    expect(out).toEqual({
      decided: SECRET,
      kept: [],
      note: "Say more",
      left: [],
    });
  });

  it("a mention's sentence goes from an old export, and from a feed event an older Repo sent", () => {
    const mention = { sourceRepoId: 1, sourceNumber: 2, from: "here" };
    expect([
      withoutWords({ ...mention, sentence: SECRET }),
      withoutWords({ ...mention, sourceSentence: SECRET }),
      withoutSentence({ ...mention, sentence: SECRET }),
    ]).toEqual([mention, mention, mention]);
    // The feed's own excerpt stays: it follows its comment.
    expect(withoutSentence({ excerpt: { text: "Hi" } })).toEqual({
      excerpt: { text: "Hi" },
    });
  });

  it("an archive made before this is restored without them", () => {
    const excerpt = { text: SECRET, truncated: false };
    expect([
      withoutWords({ issue: 1, isPull: false, excerpt }),
      withoutWords({ issue: 1, changes: { body: { from: SECRET } } }),
      withoutWords({
        changes: { title: { from: "It breaks" }, body: { version: 2 } },
        named: [],
      }),
      withoutWords({
        decision: 4,
        note: SECRET,
        chain: [{ from: 1, to: 2, note: SECRET }],
      }),
      withoutWords(null),
    ]).toEqual([
      { issue: 1, isPull: false },
      { issue: 1, changes: { body: {} } },
      {
        changes: { title: { from: "It breaks" }, body: { version: 2 } },
        named: [],
      },
      { decision: 4, chain: [{ from: 1, to: 2 }] },
      null,
    ]);
  });
});
