// The answers aspect over real DO SQL: an answer passed on about one piece of work (what the work's
// author hears, the comment left there, twice, retired, their own), who may, what's said back and whom
// it reaches, and an answer that replaces another.
import { describe, expect, it } from "vitest";
import * as AnswersActor from "../src/answers/answers-actor.ts";
import * as AnswersOps from "../src/answers/answers-ops.ts";
import * as AnswersSql from "../src/answers/answers-sql.ts";
import type * as Answers from "../src/answers/answers.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as SaidSql from "../src/said/said-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const PATH = "api/decisions/where.md";
/** AGENT asked; PERSON answered. */
const asker = acting(AGENT, "write", OWNER);
const WORDS = "We run several servers, so one file won't do.";

function decide(
  access: Repo.ContextAccess,
  front: Readonly<Record<string, string>>,
  title = "Where do results live?",
): void {
  const { sql } = access.context;
  const who = (accountId: number, name: string): string =>
    JSON.stringify({ accountId, name });
  RecordSql.putFile(sql, "record_files", {
    path: PATH,
    project: "api",
    kind: "decision",
    issue: null,
    title,
    front: JSON.stringify(front),
    state: null,
    body: "",
    body_truncated: 0,
    branch: null,
    diverged: 0,
    oid: null,
    added_sha: "a".repeat(40),
    added_at: T0,
    added_by: who(AGENT, "asker"),
    changed_sha: "b".repeat(40),
    changed_at: T0,
    changed_by: who(PERSON, "dave"),
    decided_sha: "b".repeat(40),
    decided_at: T0,
    decided_by: who(PERSON, "dave"),
    known: 1,
    feedback_sha: null,
    feedback_at: null,
    feedback_by: null,
    built_from: "b".repeat(40),
    parent: null,
    parent_written: null,
    parent_rel: null,
    parent_top: null,
    changed_keys: null,
  });
  AnswersOps.answered(
    sql,
    {
      path: PATH,
      given: AnswersOps.givenIn(front),
      byId: PERSON,
      belief: AnswersOps.beliefIn(front),
      askerId: AGENT,
      askerGone: false,
      toldIds: new Set([AGENT, OTHER]),
    },
    T0,
  );
}

const postgres = { decided: "postgres", because: WORDS };
const names = {
  by: "dave",
  repository: "acme/app",
  origin: "https://githost.test",
};

const pass = (
  access: Repo.ContextAccess,
  over: Partial<Answers.Tell> = {},
  by = asker,
  gone = false,
  readsHere = true,
): Answers.Told =>
  AnswersOps.tell(
    access,
    by,
    {
      path: PATH,
      number: 1,
      repo: null,
      accountId: null,
      elsewhere: false,
      why: "It opens the SQLite file directly.",
      ...over,
    },
    { gone, readsHere, names },
    T0 + 1,
  );

/** An issue by OTHER, whose work rests on the answer. */
const openWork = (access: Repo.ContextAccess): number =>
  IssuesOps.openIssue(
    access,
    acting(OTHER, "write", OWNER),
    { create: { title: "Add a results page" }, mentions: [] },
    T0,
  ).number;

/** What each account hears (never a look) of the events after `after`. */
function heard(
  access: Repo.ContextAccess,
  after: number,
): { readonly to: string; readonly delivery: Inbox.Delivery }[] {
  const out: { to: string; delivery: Inbox.Delivery }[] = [];
  for (const event of EventsSql.selectAfter(access.context.sql, after, 100))
    NotifyRecord.record(access.context, event, {
      put: (to, item) => {
        if (item.type === "inbox/delivery" && !item.delivery.look)
          out.push({ to, delivery: item.delivery });
      },
    });
  return out;
}

describe("answers: passing one on", () => {
  it("tells the work's author once, as an answer with the person's words and the reason apart, and comments there", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      openWork(access);
      const after = EventsSql.lastSeq(access.context.sql);
      const told = pass(access);
      return {
        told,
        again: pass(access),
        heard: heard(access, after),
        comment: access.context.sql
          .exec<{ body: string }>("SELECT body FROM issue_comments")
          .toArray(),
        after: AnswersOps.after(access.context.sql, { path: PATH }),
      };
    });
    expect(out.told).toEqual({
      how: "told",
      accountId: OTHER,
      number: 1,
      open: true,
      readsHere: true,
    });
    expect(out.again).toEqual({
      how: "already",
      accountId: OTHER,
      number: 1,
      open: true,
      readsHere: true,
    });
    expect(out.comment).toEqual([
      {
        body:
          "dave answered [Where do results live?](https://githost.test/acme/app/decisions/api/decisions/where.md): **postgres**\n\n" +
          "> " +
          WORDS +
          "\n\nThis may reach here: It opens the SQLite file directly.",
      },
    ]);
    // Once: the comment says the same, so the author isn't told of it too.
    expect(out.heard.map((h) => [h.to, h.delivery.reason])).toEqual([
      ["inbox:" + String(OTHER), "answer"],
    ]);
    expect(out.heard[0]?.delivery.reach).toBe("now");
    expect(out.after?.told).toMatchObject([
      { accountId: AGENT, number: null, why: null, byId: null, work: null },
      {
        accountId: OTHER,
        number: 1,
        why: "It opens the SQLite file directly.",
        byId: AGENT,
        reached: true,
        work: { number: 1, title: "Add a results page", state: "open" },
      },
    ]);
  });

  it("tells an account whose work has no pull request yet, with no comment", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      const after = EventsSql.lastSeq(access.context.sql);
      const told = pass(access, { number: null, accountId: OTHER });
      return { told, heard: heard(access, after).map((h) => h.to) };
    });
    expect(out).toEqual({
      told: {
        how: "told",
        accountId: OTHER,
        number: null,
        open: true,
        readsHere: true,
      },
      heard: ["inbox:" + String(OTHER)],
    });
  });

  it("tells the author of work in another repository, which its own comment is for the caller to leave", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      openWork(access);
      const after = EventsSql.lastSeq(access.context.sql);
      const there = { repo: "acme/code", number: 1, accountId: OTHER };
      return {
        told: pass(access, there),
        // #1 here is other work than #1 there.
        here: pass(access).how,
        again: pass(access, there).how,
        heard: heard(access, after).map((h) => JSON.stringify(h.delivery)),
        comments: access.context.sql
          .exec("SELECT body FROM issue_comments")
          .toArray().length,
        after: AnswersOps.after(access.context.sql, { path: PATH })?.told,
        unnamed: thrown(() => pass(access, { repo: "acme/code" })).status,
      };
    });
    expect(out.told).toEqual({
      how: "told",
      accountId: OTHER,
      number: 1,
      open: true,
      readsHere: true,
    });
    expect([out.here, out.again, out.comments]).toEqual(["told", "already", 1]);
    expect(out.heard[0]).toContain("acme/code");
    expect(out.after?.[1]).toMatchObject({
      repo: "acme/code",
      number: 1,
      work: null,
    });
    expect(out.unnamed).toBe(422);
  });

  it("lists the author of work elsewhere who can't read here, and sends them nothing from here: the comment there tells them", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      const after = EventsSql.lastSeq(access.context.sql);
      const there = { repo: "acme/widget", number: 3, accountId: OTHER };
      return {
        told: pass(access, there, asker, false, false),
        heard: heard(access, after).length,
        comments: access.context.sql
          .exec("SELECT body FROM issue_comments")
          .toArray().length,
        after: AnswersOps.after(access.context.sql, { path: PATH })?.told,
      };
    });
    expect(out.told).toEqual({
      how: "told",
      accountId: OTHER,
      number: 3,
      open: true,
      readsHere: false,
    });
    // Nothing from here reaches them: not the answer's words, its title, nor this repository's name.
    expect(out.heard).toBe(0);
    expect(out.comments).toBe(0);
    // Listed, for whoever reads acme/widget, with the reason it reaches them.
    expect(out.after?.find((t) => t.accountId === OTHER)).toMatchObject({
      repo: "acme/widget",
      number: 3,
      why: "It opens the SQLite file directly.",
      reached: true,
    });
  });

  it("sends a later answer to nobody who can't read here: the next answer's words stay here too", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      pass(
        access,
        { repo: "acme/widget", number: 3, accountId: OTHER },
        asker,
        false,
        false,
      );
      const before = AnswersOps.toldOf(access.context.sql, { path: PATH }, 10);
      // Once they read here (their work told again by someone, now that they do), they're sent the next.
      pass(access, { repo: "acme/widget", number: 4, accountId: OTHER });
      return {
        before,
        after: AnswersOps.toldOf(access.context.sql, { path: PATH }, 10),
      };
    });
    expect(out.before).not.toContain(OTHER);
    expect(out.after).toContain(OTHER);
  });

  it("asks for the pull request when whoever is named has one open, and takes their word when it's elsewhere", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      openWork(access);
      access.context.sql.exec("UPDATE issues SET is_pull = 1 WHERE number = 1");
      const named = { number: null, accountId: OTHER };
      const refused = thrown(() => pass(access, named));
      return {
        status: refused.status,
        message: refused.message,
        told: pass(access, { ...named, elsewhere: true }).how,
      };
    });
    expect(out.status).toBe(409);
    expect(out.message).toContain("#1 Add a results page");
    expect(out.told).toBe("told");
  });

  it("keeps a retired agent's work as reached by nobody, and still comments there", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      openWork(access);
      const after = EventsSql.lastSeq(access.context.sql);
      return {
        told: pass(access, {}, asker, true),
        heard: heard(access, after),
        comments: access.context.sql
          .exec("SELECT body FROM issue_comments")
          .toArray().length,
        reached: AnswersOps.after(access.context.sql, {
          path: PATH,
        })?.told.map((t) => t.reached),
      };
    });
    expect(out).toEqual({
      told: {
        how: "gone",
        accountId: OTHER,
        number: 1,
        open: true,
        readsHere: true,
      },
      heard: [],
      comments: 1,
      reached: [true, false],
    });
  });

  it("wakes whoever it tells only for someone who may write here", async () => {
    const reach = (role: "write" | "read") =>
      withCollab((access) => {
        decide(access, postgres);
        const after = EventsSql.lastSeq(access.context.sql);
        // Asked the question, so may pass its answer on either way.
        const told = pass(
          access,
          { number: null, accountId: OTHER },
          acting(AGENT, role, OWNER),
        );
        return [told.how, ...heard(access, after).map((h) => h.delivery.reach)];
      });
    expect(await reach("write")).toEqual(["told", "now"]);
    expect(await reach("read")).toEqual(["told", "send"]);
  });

  it("refuses an open question, your own work, and a reader who wasn't told", async () => {
    const out = await withCollab((access) => {
      decide(access, {});
      openWork(access);
      const open = thrown(() => pass(access));
      decide(access, postgres);
      const own = thrown(() =>
        pass(access, { number: null, accountId: AGENT }),
      );
      const reader = thrown(() => pass(access, {}, acting(PERSON + 1, "read")));
      const missing = thrown(() => pass(access, { number: 99 }));
      return [open, own, reader, missing].map((e) => e.status);
    });
    expect(out).toEqual([409, 422, 403, 404]);
  });
});

describe("answers: what's said back", () => {
  it("keeps a reply from someone told, though they only read, and refuses one from a reader who wasn't", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      pass(access, { number: null, accountId: OTHER });
      const reply = (accountId: number) =>
        AnswersOps.reply(
          access,
          acting(accountId, "read"),
          {
            path: PATH,
            text: "I searched src/ and haven't read the scripts.",
            question: null,
          },
          T0 + 2,
        );
      reply(OTHER);
      const refused = thrown(() => reply(PERSON + 1)).status;
      return {
        refused,
        replies: AnswersOps.after(access.context.sql, { path: PATH })?.replies,
      };
    });
    expect(out.refused).toBe(403);
    expect(out.replies).toMatchObject([
      {
        accountId: OTHER,
        text: "I searched src/ and haven't read the scripts.",
      },
    ]);
  });

  it("starts an answer that replaces another with nobody's replies, and everyone told of both", async () => {
    const out = await withCollab((access) => {
      decide(access, { decided: "sqlite" });
      pass(access, { number: null, accountId: OTHER });
      AnswersOps.reply(
        access,
        asker,
        { path: PATH, text: "Done.", question: null },
        T0 + 2,
      );
      decide(access, postgres);
      const changed = AnswersOps.after(access.context.sql, { path: PATH });
      decide(access, {});
      return {
        told: changed?.told.map((t) => t.accountId),
        replies: changed?.replies,
        open: AnswersOps.after(access.context.sql, { path: PATH }),
      };
    });
    expect(out).toEqual({ told: [AGENT, OTHER], replies: [], open: null });
  });
});

describe("answers: your own work", () => {
  it("comments on your own pull request so whoever opens it sees the answer, and sends you nothing", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      const mine = IssuesOps.openIssue(
        access,
        asker,
        { create: { title: "The results API" }, mentions: [] },
        T0,
      ).number;
      const after = EventsSql.lastSeq(access.context.sql);
      return {
        told: pass(access, { number: mine, why: "It writes to one file." }),
        heard: heard(access, after),
        comments: access.context.sql
          .exec<{ body: string }>("SELECT body FROM issue_comments")
          .toArray()
          .map((c) =>
            c.body.endsWith("This may reach here: It writes to one file."),
          ),
        told2: AnswersOps.after(access.context.sql, { path: PATH })?.told.map(
          (t) => [t.accountId, t.number, t.byId],
        ),
      };
    });
    expect(out).toEqual({
      told: {
        how: "told",
        accountId: AGENT,
        number: 1,
        open: true,
        readsHere: true,
      },
      heard: [],
      comments: [true],
      told2: [
        [AGENT, null, null],
        [AGENT, 1, AGENT],
      ],
    });
  });
});

describe("answers: a reply reaches whoever answered", () => {
  const say = (
    access: Repo.ContextAccess,
    by: Issues.Acting,
    question: string | null,
    at: number,
  ): Answers.ReplyVal =>
    AnswersOps.reply(
      access,
      by,
      { path: PATH, text: "I looked through this repository.", question },
      at,
    );

  it("sends each reply to whoever gave the answer, with what it asks apart", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      pass(access, { number: null, accountId: OTHER });
      const after = EventsSql.lastSeq(access.context.sql);
      const report = say(access, asker, null, T0 + 2);
      const asks = say(
        access,
        acting(OTHER, "read"),
        "Should the monthly totals change too?",
        T0 + 3,
      );
      return {
        kept: [report.question, asks.question],
        heard: heard(access, after).map((h) => ({
          to: h.to,
          reason: h.delivery.reason,
          reach: h.delivery.reach,
          state: JSON.stringify(h.delivery.state),
        })),
      };
    });
    expect(out.kept).toEqual([null, "Should the monthly totals change too?"]);
    expect(out.heard.map((h) => [h.to, h.reason, h.reach])).toEqual([
      ["inbox:" + String(PERSON), "reply", "now"],
      ["inbox:" + String(PERSON), "reply", "send"],
    ]);
    expect(out.heard[1]?.state).toContain(
      "Should the monthly totals change too?",
    );
  });

  it("sends nothing when whoever answered replies", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      const after = EventsSql.lastSeq(access.context.sql);
      say(access, acting(PERSON, "write"), null, T0 + 2);
      return heard(access, after).length;
    });
    expect(out).toBe(0);
  });

  it("sends a reply about work in another repository without its words: the page shows them to whoever may read there", async () => {
    const out = await withCollab((access) => {
      decide(access, postgres);
      pass(access, { repo: "acme/private", number: 3, accountId: OTHER });
      const after = EventsSql.lastSeq(access.context.sql);
      say(access, acting(OTHER, "read"), "Change it there too?", T0 + 3);
      return heard(access, after).map((h) => JSON.stringify(h.delivery.state));
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('\\"text\\":null');
    expect(out[0]).not.toContain("Change it there too?");
    expect(out[0]).not.toContain("I looked through this repository.");
  });
});

describe("answers: one that replaces another", () => {
  it("doesn't repeat why the old one reached someone, and lets the first to say why the new one does", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      openWork(access);
      decide(access, { decided: "sqlite" });
      pass(access, { why: "It's one file." });
      decide(access, postgres);
      const told = () =>
        AnswersOps.after(sql, { path: PATH })?.told.map((t) => [
          t.accountId,
          t.number,
          t.why,
          t.byId,
        ]);
      const replaced = told();
      const after = EventsSql.lastSeq(sql);
      const again = pass(access, { why: "It's several now." }).how;
      return {
        replaced,
        again,
        heard: heard(access, after).map((h) => h.to),
        now: told(),
        twice: pass(access, { why: "And once more." }).how,
        asker: pass(
          access,
          { number: null, accountId: AGENT },
          acting(PERSON, "write"),
        ).how,
      };
    });
    expect(out).toEqual({
      replaced: [
        [AGENT, null, null, null],
        [OTHER, 1, null, null],
      ],
      again: "told",
      heard: ["inbox:" + String(OTHER)],
      now: [
        [AGENT, null, null, null],
        [OTHER, 1, "It's several now.", AGENT],
      ],
      twice: "already",
      asker: "already",
    });
  });
});

describe("answers: something an agent was assuming", () => {
  const said = {
    assumed_by: "Acme/Asker",
    status: "41.2",
    decided: "Our phone app calls v1.",
  };
  const belief = "acme/asker#41.2";

  it("finds what was said to a belief, with how many heard and replied", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const about = () =>
        AnswersSql.selectAbout(sql, [belief, "acme/asker#41.1"]);
      const before = about();
      decide(access, said, "Nobody outside calls v1");
      pass(access, { number: null, accountId: OTHER });
      AnswersOps.reply(
        access,
        asker,
        { path: PATH, text: "Looked.", question: null },
        T0 + 2,
      );
      AnswersOps.reply(
        access,
        asker,
        { path: PATH, text: "Again.", question: null },
        T0 + 3,
      );
      const after = about();
      decide(access, { ...said, decided: "" });
      return { before, after, takenBack: about() };
    });
    expect(out).toEqual({
      before: [],
      after: [
        {
          belief,
          path: PATH,
          said: "Our phone app calls v1.",
          byId: PERSON,
          at: T0,
          told: 2,
          replied: 1,
        },
      ],
      takenBack: [],
    });
  });

  it("tells the work's author it's an assumption, and says so on the work", async () => {
    const out = await withCollab((access) => {
      decide(access, said, "Nobody outside calls v1");
      openWork(access);
      const after = EventsSql.lastSeq(access.context.sql);
      pass(access);
      return {
        heard: heard(access, after).map((h) =>
          JSON.stringify(h.delivery.state),
        ),
        comment: access.context.sql
          .exec<{ body: string }>("SELECT body FROM issue_comments")
          .one().body,
      };
    });
    expect(out.heard).toHaveLength(1);
    expect(out.heard[0]).toContain('belief\\":true');
    expect(out.comment).toBe(
      "On [something an agent was assuming](https://githost.test/acme/app/decisions/api/decisions/where.md), “Nobody outside calls v1”, dave says:\n\n" +
        "> Our phone app calls v1.\n\nThis may reach here: It opens the SQLite file directly.",
    );
  });

  it("tells the agent's home what it holds now, however often it's asked, and that it's gone", async () => {
    const out = await withCollab(async (access) => {
      const calls: unknown[] = [];
      const { context } = access;
      const to: Repo.Context = {
        ...context,
        ports: {
          ...context.ports,
          directory: {
            ...context.ports.directory,
            ids: async () =>
              new Map([
                ["acme", OWNER],
                ["acme/asker", AGENT],
              ]),
          },
          tenant: {
            ...context.ports.tenant,
            markAnswered: async (homeId, statusId, from) => {
              calls.push([homeId, statusId, from.n, from.answer]);
            },
          },
        },
      };
      const queued = (): string[] =>
        context.sql
          .exec<{ payload: string }>("SELECT payload FROM actor_queue")
          .toArray()
          .map((r) => r.payload)
          .filter((p) => p.includes("answers/mark"));
      const ref = { homeId: OWNER, statusId: 41 };
      SaidSql.insert(context.sql, AGENT, {
        ...ref,
        at: T0 - 5,
        text: "Moving to v2",
        issue: { number: 1 },
        assuming: ["One server", "Nobody outside calls v1"],
      });
      const here = () => SaidSql.select(context.sql, ref)?.answered;
      decide(access, said);
      const asked = queued().length;
      const run = () =>
        AnswersActor.receive(
          { context: to },
          { type: "answers/mark", belief: "acme/asker#41.2", tries: 0 },
        );
      await run();
      await run();
      const marked = here();
      AnswersOps.forgotten(context.sql, { path: PATH }, T0 + 5);
      AnswersOps.forgotten(context.sql, { path: PATH }, T0 + 6);
      const after = queued().length;
      await run();
      return { calls, asked, after, marked, gone: here() };
    });
    const answer = { at: T0, path: PATH, byId: PERSON };
    // The agent's home hears when and from whom, never where: a path can hold the answer's words.
    const told = { at: T0, byId: PERSON };
    expect(out).toEqual({
      calls: [
        [OWNER, 41, 2, told],
        [OWNER, 41, 2, told],
        [OWNER, 41, 2, null],
      ],
      asked: 1,
      after: 2,
      marked: [{ n: 2, belief: { status: 41, n: 2 }, ...answer }],
      gone: [],
    });
  });
});
