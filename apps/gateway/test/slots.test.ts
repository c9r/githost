// Settle and supersede (src/events/slots.ts) in the Inbox DO: one pending slot per recipient and
// subject, the net change compared when it settles. Time is a parameter here: each case folds
// deliveries in at the times it names and fires at the time it names, so nothing waits on a clock.

import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { NotifySpec, RepoRef } from "../src/events/emit";
import type { Delivery, Inbox, Thread } from "../src/events/inbox";
import { inboxStub, stateFor } from "../src/events/notify";
import { bodyOf } from "../src/push/copy";
import repoMutesLowercase from "../migrations/push/0004-repo-mutes-lowercase.sql";
import watchesLowercase from "../migrations/inbox/0009-watches-lowercase.sql";
import { retainBy } from "../src/retention";
import { watchFacets } from "../src/watches/store";
import { goalDelivery } from "../src/events/goal";
import { messageDelivery, rootOf, titleOf } from "../src/events/messages";
import {
  deliverSlot,
  dropSlotsOfRepo,
  NO_REPO,
  dueSlots,
  fireSlot,
  lookSlot,
  nextDue,
  SETTLE,
  settleOf,
  IMMEDIATE,
  type Settled,
  type SlotDelivery,
  type SlotState,
  slotKey,
} from "../src/events/slots";

// No tenant and not acceptance's: firing skips the readability check (one case below makes it).
const REPO: RepoRef = { id: 7, full_name: "acme/web", visibility: "private" };
const ISSUE: NotifySpec["subject"] = {
  type: "Issue",
  number: 12,
  title: "Tabs",
  url: "/acme/web/issues/12",
};
const KEY = slotKey(REPO, ISSUE, undefined);
/** An issue file: the record pass's subject (repo/record.ts), its thread keyed by path. */
const CARD: NotifySpec["subject"] = {
  type: "File",
  path: "issues/tabs.md",
  title: "Tabs",
  url: "/acme/web/blob?path=issues%2Ftabs.md",
};
const T = 1_000_000_000_000;

let inboxes = 0;
/** A fresh recipient's Inbox, and `run` to work on its SQL directly. */
function inbox(login = `kit${++inboxes}`) {
  const stub = inboxStub(env, login);
  const run = <R>(f: (sql: SqlStorage, storage: DurableObjectStorage) => R) =>
    runInDurableObject(stub, async (_o: Inbox, state) =>
      f(state.storage.sql, state.storage),
    );
  return { login, stub, run };
}

const by = (login: string) => ({ login, type: "User" });

/** A delivery to `login` of facets now/was at version v, by `actor`. */
function d(
  login: string,
  reason: string,
  v: number,
  now: Record<string, string>,
  was: Record<string, string>,
  actor = "ana",
): SlotDelivery {
  return {
    login,
    repo: REPO,
    subject: ISSUE,
    reason,
    event: `acme:${v}`,
    at: T + v,
    actor: by(actor),
    state: { v, now, was },
  };
}

const threads = (sql: SqlStorage) =>
  sql
    .exec<{ key: string; reason: string; unread: number }>(
      "SELECT key, reason, unread FROM threads ORDER BY id",
    )
    .toArray();

/** Fire everything due by `t`, as the settle duty does (without the readability call). */
function fireDue(sql: SqlStorage, t: number): Settled[] {
  return dueSlots(sql, t, 50)
    .map((s) => fireSlot(sql, s.key, t))
    .filter((s): s is Settled => s !== undefined);
}

describe("settling", () => {
  it("NOTIFY_SETTLE: 0 fires at once, a factor scales every wait and the ceiling, anything else is production's", () => {
    expect(settleOf("0")).toEqual(IMMEDIATE);
    expect(settleOf("0.1")).toEqual({
      ms: { comment: 500, file: 3_000, board: 6_000, watch: 6_000, goal: 500 },
      ceiling: 30_000,
    });
    for (const v of [undefined, "", "1", "2", "-1", "x"])
      expect(settleOf(v)).toEqual(SETTLE);
  });

  it("a card dragged and dragged back delivers nothing, and appears in no Inbox", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      // "you're next": the card on top of the recipient's column (facet `top`, 0/1). ana drags
      // kit's card to the top, then back.
      const board = (v: number, top: string, was: string, t: number) =>
        deliverSlot(
          sql,
          { ...d(login, "next", v, { top }, { top: was }), subject: CARD },
          t,
          SETTLE,
        );
      expect(board(1, "1", "0", T)).toBe(T + 60_000);
      // Each drag pushes the wait out.
      expect(board(2, "0", "1", T + 20_000)).toBe(T + 80_000);
      expect(fireDue(sql, T + 79_999)).toEqual([]);
      expect(fireDue(sql, T + 80_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);
      expect(nextDue(sql)).toBeUndefined();
    });
  });

  it("assigned and unassigned delivers nothing, through the consumer's state tokens", async () => {
    const { login, run } = inbox();
    // The issue emitter's spec for each (issues/store.ts record: `mine`), as the consumer reads it.
    const spec = (now: string, was: string): NotifySpec => ({
      subject: ISSUE,
      participants: [
        {
          login,
          reason: "assign",
          state: { now: { assigned: now }, was: { assigned: was } },
        },
      ],
      state: { now: {}, was: {} },
    });
    const of = (s: NotifySpec, v: number): SlotDelivery => ({
      ...d(login, "assign", v, {}, {}),
      state: stateFor(s, s.participants[0], `acme:${v}`, v),
    });
    await run((sql) => {
      deliverSlot(sql, of(spec("1", "0"), 1), T, SETTLE);
      deliverSlot(sql, of(spec("0", "1"), 2), T + 5_000, SETTLE);
      expect(fireDue(sql, T + 60_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);
      // Assigned and left so: one notification.
      deliverSlot(sql, of(spec("1", "0"), 3), T + 70_000, SETTLE);
      const [s] = fireDue(sql, T + 100_000);
      expect(s?.reason).toBe("assign");
      expect(s?.change.items).toEqual([{ kind: "assigned", on: true }]);
      expect(s?.change.text).toBe("assigned to you by ana");
    });
  });

  it("three comments in ten seconds are one thread, naming the three and who made them", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const comment = (n: number, t: number, who: string) =>
        deliverSlot(
          sql,
          d(
            login,
            "comment",
            n,
            { comments: String(n) },
            { comments: String(n - 1) },
            who,
          ),
          t,
          SETTLE,
        );
      comment(1, T, "ana");
      comment(2, T + 4_000, "bo");
      expect(comment(3, T + 8_000, "cy")).toBe(T + 13_000);
      expect(fireDue(sql, T + 12_999)).toEqual([]);
      const fired = fireDue(sql, T + 13_000);
      expect(fired.map((s) => [s.reason, s.change.text])).toEqual([
        ["comment", "3 comments by ana, bo, cy"],
      ]);
      expect(threads(sql)).toEqual([
        { key: KEY, reason: "comment", unread: 1 },
      ]);
    });
  });

  it("an unread thread says what its push said; once read it says nothing more", async () => {
    const { login, stub, run } = inbox();
    const pushed = await run((sql) => {
      deliverSlot(
        sql,
        d(login, "assign", 1, { assigned: "1" }, { assigned: "0" }),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        d(login, "comment", 2, { comments: "1" }, { comments: "0" }, "bo"),
        T + 1_000,
        SETTLE,
      );
      const [fired, ...more] = fireDue(sql, T + 31_000);
      expect(more).toEqual([]);
      if (fired === undefined) throw new Error("nothing fired");
      const id = sql.exec<{ id: number }>("SELECT id FROM threads").one().id;
      return { id, body: bodyOf(fired) };
    });
    const t = await stub.get(pushed.id);
    if (t === undefined || t.change === undefined) throw new Error("no change");
    expect(bodyOf({ reason: t.reason, actor: t.actor, change: t.change })).toBe(
      pushed.body,
    );
    expect(pushed.body).toMatch(/^Assigned to you · /);
    expect(await stub.markRead(pushed.id)).toBe(true);
    expect((await stub.get(pushed.id))?.change).toBeUndefined();
  });

  it("the actor's own change is a look: it never notifies, and closes what it answered", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      // Alone: a look with no slot leaves nothing behind.
      expect(
        lookSlot(sql, KEY, { v: 1, now: { comments: "1" }, was: {} }, T),
      ).toBeUndefined();
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]);
      // bo comments; the recipient replies before it settles: nothing to tell.
      deliverSlot(
        sql,
        d(login, "comment", 2, { comments: "2" }, { comments: "1" }, "bo"),
        T,
        SETTLE,
      );
      expect(
        lookSlot(
          sql,
          KEY,
          { v: 3, now: { comments: "3" }, was: {} },
          T + 2_000,
        ),
      ).toBeUndefined();
      expect(fireDue(sql, T + 400_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);
      // bo comments again: counted from the recipient's reply, so one comment.
      deliverSlot(
        sql,
        d(login, "comment", 4, { comments: "4" }, { comments: "3" }, "bo"),
        T + 10_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 15_000).map((s) => s.change.text)).toEqual([
        "1 comment by bo",
      ]);
    });
  });

  it("unassigning yourself is a look: nothing to tell, and being assigned again is news", async () => {
    const { login, run } = inbox();
    // issues/store.ts record: the actor's own facets ride on its look (NotifySpec.look).
    const self: NotifySpec = {
      subject: ISSUE,
      participants: [],
      state: { now: {}, was: {} },
      look: { now: { assigned: "0" }, was: { assigned: "1" } },
    };
    await run((sql) => {
      deliverSlot(
        sql,
        d(login, "assign", 1, { assigned: "1" }, { assigned: "0" }),
        T,
        SETTLE,
      );
      expect(
        lookSlot(
          sql,
          KEY,
          stateFor(self, { state: self.look }, "acme:2", 2),
          T + 1_000,
        ),
      ).toBeUndefined();
      expect(fireDue(sql, T + 60_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);
      deliverSlot(
        sql,
        d(login, "assign", 3, { assigned: "1" }, { assigned: "0" }),
        T + 70_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 100_000).map((s) => s.change.text)).toEqual([
        "assigned to you by ana",
      ]);
    });
  });

  it("a look older than what's pending leaves the newer change pending", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      // bo's comment (v5) arrives before the recipient's own earlier edit (v4): the edit's look
      // can't have seen bo's comment.
      deliverSlot(
        sql,
        d(login, "comment", 5, { comments: "2" }, { comments: "1" }, "bo"),
        T,
        SETTLE,
      );
      expect(
        lookSlot(sql, KEY, { v: 4, now: { title: "x" }, was: {} }, T + 1_000),
      ).toBe(T + 5_000);
      expect(fireDue(sql, T + 5_000).map((s) => s.change.text)).toEqual([
        "1 comment by bo",
      ]);
    });
  });

  it("a subject that never stops moving still notifies at the ceiling", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      let due = 0;
      // A comment every 4 s for six minutes: each pushes the 5 s wait out, never past 5 minutes.
      for (let i = 1; i <= 90; i++) {
        const t = T + (i - 1) * 4_000;
        if (t >= T + SETTLE.ceiling) {
          // The ceiling came while it was still moving.
          expect(fireDue(sql, t).map((s) => s.change.items)).toEqual([
            [{ kind: "comments", count: 75 }],
          ]);
          break;
        }
        due = deliverSlot(
          sql,
          d(
            login,
            "comment",
            i,
            { comments: String(i) },
            { comments: String(i - 1) },
          ),
          t,
          SETTLE,
        )!;
        expect(due).toBeLessThanOrEqual(T + SETTLE.ceiling);
      }
      expect(due).toBe(T + SETTLE.ceiling);
    });
  });

  it("redelivered and out-of-order events change nothing twice", async () => {
    const { login, stub, run } = inbox();
    const delivery = (v: number, assigned: string): Delivery => ({
      login,
      event: `acme:${v}`,
      repo: REPO,
      subject: ISSUE,
      reason: "assign",
      actor: by("ana"),
      state: {
        v,
        now: { assigned },
        was: { assigned: assigned === "1" ? "0" : "1" },
      },
      at: T + v,
    });
    // NOTIFY_SETTLE=0 in tests: the Inbox fires each delivery as it arrives.
    expect(await stub.deliver(delivery(1, "1"))).toBe(true);
    expect(await stub.deliver(delivery(1, "1"))).toBe(false);
    await run((sql) => {
      expect(threads(sql)).toEqual([{ key: KEY, reason: "assign", unread: 1 }]);
      // The same state again under another event id (a resent message) is no newer: nothing pending.
      expect(
        deliverSlot(
          sql,
          {
            ...d(login, "assign", 1, { assigned: "1" }, { assigned: "0" }),
            event: "x",
          },
          T,
          SETTLE,
        ),
      ).toBeUndefined();
    });
    // Out of order: the unassignment (v3) lands, then a stale assignment (v2): unassigned stands.
    const fresh = inbox();
    await fresh.run((sql) => {
      deliverSlot(
        sql,
        d(fresh.login, "assign", 3, { assigned: "0" }, { assigned: "1" }),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        d(fresh.login, "assign", 2, { assigned: "1" }, { assigned: "0" }),
        T + 1,
        SETTLE,
      );
      // Before v2 the recipient wasn't assigned, and after v3 it isn't: net nothing.
      expect(fireDue(sql, T + 60_000)).toEqual([]);
    });
  });

  it("reading closes the slot; a change and its undoing after a fire withdraws the unread thread", async () => {
    const { login, stub, run } = inbox();
    await run((sql) => {
      deliverSlot(
        sql,
        d(login, "assign", 1, { assigned: "1" }, { assigned: "0" }),
        T,
        SETTLE,
      );
      expect(fireDue(sql, T + 30_000)).toHaveLength(1);
      // Unassigned before it was read: the thread no longer says anything true.
      deliverSlot(
        sql,
        d(login, "assign", 2, { assigned: "0" }, { assigned: "1" }),
        T + 40_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 70_000)).toEqual([]);
      expect(threads(sql)).toEqual([{ key: KEY, reason: "assign", unread: 0 }]);
      deliverSlot(
        sql,
        d(login, "assign", 3, { assigned: "1" }, { assigned: "0" }),
        T + 80_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 110_000)).toHaveLength(1);
    });
    const id = await run(
      (sql) => sql.exec<{ id: number }>("SELECT id FROM threads").one().id,
    );
    expect(await stub.markRead(id)).toBe(true);
    await run((sql) => {
      // Read: seen moved to assigned. A comment now is news; the assignment isn't, again.
      deliverSlot(
        sql,
        d(login, "comment", 4, { comments: "1" }, { comments: "0" }, "bo"),
        T + 200_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 205_000).map((s) => s.change.text)).toEqual([
        "1 comment by bo",
      ]);
    });
  });

  it("while unread, more comments fold in silently; a review request rings again", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const comment = (n: number, t: number) =>
        deliverSlot(
          sql,
          d(
            login,
            "comment",
            n,
            { comments: String(n) },
            { comments: String(n - 1) },
            "bo",
          ),
          t,
          SETTLE,
        );
      comment(1, T);
      expect(fireDue(sql, T + 5_000).map((s) => s.change.text)).toEqual([
        "1 comment by bo",
      ]);
      const rang = sql
        .exec<{ updated_at: number }>("SELECT updated_at FROM threads")
        .one();
      // Three more, a minute apart: each settles, and none rings.
      for (const n of [2, 3, 4]) {
        comment(n, T + n * 60_000);
        expect(fireDue(sql, T + n * 60_000 + 5_000)).toEqual([]);
      }
      expect(sql.exec("SELECT updated_at FROM threads").one()).toEqual(rang);
      // The slot still holds the net since the read: 4 comments.
      expect(
        JSON.parse(
          sql.exec<{ change: string }>("SELECT change FROM slots").one().change,
        ),
      ).toMatchObject({ items: [{ kind: "comments", count: 4 }] });
      // A review request is more than a comment: it rings, with the whole net.
      deliverSlot(
        sql,
        d(login, "review_requested", 5, { review: "1" }, { review: "0" }),
        T + 400_000,
        SETTLE,
      );
      expect(
        fireDue(sql, T + 430_000).map((s) => [s.reason, s.change.text]),
      ).toEqual([
        ["review_requested", "4 comments, review requested by bo, ana"],
      ]);
      expect(threads(sql)).toEqual([
        { key: KEY, reason: "review_requested", unread: 1 },
      ]);
    });
  });

  it("an unread comment thread rings again when a decision is delegated to you", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      deliverSlot(
        sql,
        d(login, "comment", 1, { comments: "1" }, { comments: "0" }, "bo"),
        T,
        SETTLE,
      );
      expect(fireDue(sql, T + 5_000).map((s) => s.reason)).toEqual(["comment"]);
      // A delegation carries no state of its own: the event is the news (notify.ts stateFor).
      deliverSlot(
        sql,
        d(login, "delegated", 2, { event: "acme:2" }, {}, "lee"),
        T + 60_000,
        SETTLE,
      );
      expect(
        fireDue(sql, T + 90_000).map((s) => [s.reason, s.change.text]),
      ).toEqual([["delegated", "1 comment, delegated by bo, lee"]]);
      expect(threads(sql)).toEqual([
        { key: KEY, reason: "delegated", unread: 1 },
      ]);
    });
  });

  it("a watch's pushes widen one range, with the paths together", async () => {
    const { login, run } = inbox();
    const w = (v: number, before: string, after: string, paths: string[]) => ({
      ...d(login, "watch", v, { range: after }, { range: before }, "bo"),
      subject: { type: "Commit" as const, title: "t", url: "u" },
      watch: {
        id: "docs",
        ref: "refs/heads/main",
        before,
        after,
        paths,
        total: paths.length,
      },
    });
    await run((sql) => {
      deliverSlot(
        sql,
        w(1, "a".repeat(40), "b".repeat(40), ["docs/a.md"]),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        w(2, "b".repeat(40), "c".repeat(40), ["docs/b.md"]),
        T + 30_000,
        SETTLE,
      );
      const [s] = fireDue(sql, T + 90_000);
      expect(s?.change.text).toBe("2 paths changed aaaaaaa..ccccccc by bo");
      const t = sql
        .exec<{ watch: string; reason: string }>(
          "SELECT watch, reason FROM threads",
        )
        .one();
      expect(t.reason).toBe("watch");
      expect(JSON.parse(t.watch)).toMatchObject({
        before: "a".repeat(40),
        after: "c".repeat(40),
        paths: ["docs/a.md", "docs/b.md"],
      });
    });
  });

  it("a watch put under another casing takes its ring, and goes under a third", async () => {
    const { login, stub, run } = inbox();
    const typed: RepoRef = { ...REPO, full_name: "Acme/WEB" };
    const copy = {
      id: "docs",
      ref: "refs/heads/main",
      paths: ["docs/**"],
      created_at: T,
      updated_at: T,
    };
    expect(await stub.putWatch({ repo: typed, ...copy })).toBeUndefined();
    await run((sql) => {
      deliverSlot(
        sql,
        {
          ...d(login, "watch", 1, { range: "b" }, { range: "a" }, "bo"),
          subject: { type: "Commit", title: "t", url: "u" },
          watch: {
            id: "docs",
            ref: "refs/heads/main",
            before: "a".repeat(40),
            after: "b".repeat(40),
            paths: ["docs/a.md"],
            total: 1,
          },
        },
        T,
        SETTLE,
      );
      expect(fireDue(sql, T + 90_000)).toHaveLength(1);
    });
    // The ring's repository (canonical, REPO) found the copy, and gave it its name.
    expect(await stub.lastRang("aCME/web", "docs")).toBe(T + 1);
    const [w] = await stub.watches(30, 1);
    expect(w?.repo.full_name).toBe(REPO.full_name);
    expect(w?.last_rang_at).toBe(T + 1);
    await stub.removeWatch("ACME/Web", "docs");
    expect(await stub.watches(30, 1)).toEqual([]);
  });

  it("the migration lowercases watches, keeping the latest put of two casings and the latest ring", async () => {
    const { run } = inbox();
    await run((sql) => {
      const put = (name: string, updated: number, rang: number | null) =>
        sql.exec(
          "INSERT INTO watches (repo_name, id, repo, ref, paths, created_at, updated_at, last_rang_at) VALUES (?, 'docs', ?, '', ?, ?, ?, ?)",
          name,
          JSON.stringify({ ...REPO, full_name: name }),
          JSON.stringify([updated]),
          T,
          updated,
          rang,
        );
      put("Acme/Web", T + 2, null);
      put("acme/web", T + 1, T + 5);
      put("Acme/Other", T, null);
      sql.exec(watchesLowercase);
      expect(
        sql
          .exec<{
            repo_name: string;
            paths: string;
            last_rang_at: number | null;
          }>(
            "SELECT repo_name, paths, last_rang_at FROM watches ORDER BY repo_name",
          )
          .toArray(),
      ).toEqual([
        { repo_name: "acme/other", paths: `[${T}]`, last_rang_at: null },
        { repo_name: "acme/web", paths: `[${T + 2}]`, last_rang_at: T + 5 },
      ]);
    });
  });

  it("a file changed and set back within the settle rings nothing; still unread, it names only what still differs", async () => {
    const { login, run } = inbox();
    const X = "1".repeat(40);
    const Y = "2".repeat(40);
    const P = "3".repeat(40);
    const Q = "4".repeat(40);
    const w = (
      v: number,
      before: string,
      after: string,
      blobs: Record<string, [string, string]>,
    ) => {
      const paths = Object.keys(blobs).sort();
      const f = watchFacets(paths, blobs, before, after);
      return {
        ...d(login, "watch", v, f.now, f.was, "bo"),
        subject: { type: "Commit" as const, title: "t", url: "u" },
        watch: {
          id: "docs",
          ref: "refs/heads/main",
          before,
          after,
          paths,
          total: paths.length,
        },
      };
    };
    await run((sql) => {
      // bo sets warm-tiles.md to doing, then back to todo: the same blob as before.
      deliverSlot(
        sql,
        w(1, "a".repeat(40), "b".repeat(40), { "docs/a.md": [X, Y] }),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        w(2, "b".repeat(40), "c".repeat(40), { "docs/a.md": [Y, X] }),
        T + 3_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 90_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);

      // Two files change and ring; then one is set back, and the other changes again.
      deliverSlot(
        sql,
        w(3, "c".repeat(40), "d".repeat(40), {
          "docs/a.md": [X, Y],
          "docs/b.md": [P, Q],
        }),
        T + 100_000,
        SETTLE,
      );
      const [first] = fireDue(sql, T + 200_000);
      expect(first?.change.text).toBe("2 paths changed ccccccc..ddddddd by bo");
      deliverSlot(
        sql,
        w(4, "d".repeat(40), "e".repeat(40), { "docs/a.md": [Y, X] }),
        T + 210_000,
        SETTLE,
      );
      expect(fireDue(sql, T + 300_000)).toEqual([]);
      const t = sql
        .exec<{ watch: string; unread: number }>(
          "SELECT watch, unread FROM threads",
        )
        .one();
      expect(t.unread).toBe(1);
      expect(JSON.parse(t.watch)).toMatchObject({
        paths: ["docs/b.md"],
        total: 1,
      });
    });
  });

  it("a watch's facets: each file by blob, the rest as one digest, and the range where blobs aren't known", () => {
    const blobs: Record<string, [string, string]> = {};
    const paths = ["a", "b", "c", "d", "e", "f", "g"].map(
      (x) => `docs/${x}.md`,
    );
    for (const p of paths) blobs[p] = ["1".repeat(40), "2".repeat(40)];
    const f = watchFacets(paths, blobs, "a".repeat(40), "b".repeat(40));
    expect(Object.keys(f.now)).toEqual([
      "path:docs/a.md",
      "path:docs/b.md",
      "path:docs/c.md",
      "path:docs/d.md",
      "path:docs/e.md",
      "rest",
    ]);
    expect(f.now.rest).not.toBe(f.was.rest);
    // The rest set back is the rest as it was.
    const back: Record<string, [string, string]> = {};
    for (const p of paths) back[p] = ["2".repeat(40), "1".repeat(40)];
    expect(
      watchFacets(paths, back, "b".repeat(40), "c".repeat(40)).now.rest,
    ).toBe(f.was.rest);
    expect(
      watchFacets(paths, undefined, "a".repeat(40), "b".repeat(40)),
    ).toEqual({
      now: { range: "b".repeat(40) },
      was: { range: "a".repeat(40) },
    });
  });
});

describe("the settle duty in the Inbox's alarm", () => {
  it("fires what's due, checks readability in one Tenant call, and re-arms for the next", async () => {
    const { login, stub, run } = inbox();
    const now = Date.now();
    // An acceptance repository the Tenant doesn't have: no one may read it, so its slot is dropped.
    const gone: RepoRef = {
      id: 8,
      full_name: "acceptance/nowhere",
      visibility: "private",
    };
    // Events of now: the alarm's retention pass would take a thread of 2001 straight away.
    const comment = {
      ...d(login, "comment", 1, { comments: "1" }, { comments: "0" }),
      at: now,
    };
    await run(async (sql, storage) => {
      deliverSlot(sql, comment, now - 10_000, SETTLE);
      deliverSlot(sql, { ...comment, repo: gone }, now - 10_000, SETTLE);
      // And one not yet settled.
      deliverSlot(
        sql,
        {
          ...d(login, "assign", 2, { assigned: "1" }, { assigned: "0" }),
          subject: { ...ISSUE, number: 13 },
          at: now,
        },
        now,
        SETTLE,
      );
      await retainBy(storage, "settle", now - 5_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run(async (sql, storage) => {
      expect(threads(sql)).toEqual([
        { key: KEY, reason: "comment", unread: 1 },
      ]);
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM slots ORDER BY key")
          .toArray()
          .map((r) => r.key),
      ).toEqual([KEY, "acme/web|Issue|13"]);
      const due = sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'settle'",
        )
        .one().due;
      expect(due).toBe(now + 30_000);
      expect(await storage.getAlarm()).toBeLessThanOrEqual(due);
    });
  });

  it("a delivery without a state token (from before slots) is news by itself", async () => {
    const { login, stub, run } = inbox();
    const old: Delivery = {
      login,
      event: "old:1",
      repo: REPO,
      subject: ISSUE,
      reason: "author",
      at: T,
    };
    expect(await stub.deliver(old)).toBe(true);
    await run((sql) => {
      expect(threads(sql)).toEqual([{ key: KEY, reason: "author", unread: 1 }]);
      const st = JSON.parse(
        sql.exec<{ now: string }>("SELECT now FROM slots").one().now,
      ) as Record<string, unknown>;
      expect(Object.keys(st)).toEqual(["event"]);
    });
  });
});

describe("muting a repository", () => {
  it("drops its slots and no other repository's", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const one = d(login, "comment", 1, { comments: "1" }, { comments: "0" });
      deliverSlot(sql, one, T, SETTLE);
      deliverSlot(
        sql,
        { ...one, repo: { ...REPO, full_name: "acme/web2" } },
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        { ...one, repo: { ...REPO, full_name: "acme/we" } },
        T,
        SETTLE,
      );
      dropSlotsOfRepo(sql, "acme/web");
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM slots ORDER BY key")
          .toArray()
          .map((r) => r.key),
        // "2" sorts before "|".
      ).toEqual(["acme/web2|Issue|12", "acme/we|Issue|12"]);
    });
  });
});

describe("the consumer's state tokens", () => {
  it("say each participant's own facets, a mention's, and fall back to the event", () => {
    const spec: NotifySpec = {
      subject: ISSUE,
      participants: [
        { login: "a", reason: "mention" },
        {
          login: "b",
          reason: "assign",
          state: { now: { assigned: "1" }, was: { assigned: "0" } },
        },
      ],
      state: { now: { comments: "2" }, was: { comments: "1" } },
    };
    const st = (i: number): SlotState =>
      stateFor(spec, spec.participants[i], "e:9", 9);
    expect(st(0)).toEqual({
      v: 9,
      now: { comments: "2", mention: "e:9" },
      was: { comments: "1", mention: "" },
    });
    expect(st(1)).toEqual({
      v: 9,
      now: { comments: "2", assigned: "1" },
      was: { comments: "1", assigned: "0" },
    });
    expect(
      stateFor({ subject: ISSUE, participants: [] }, undefined, "e:1", 1),
    ).toEqual({
      v: 1,
      now: { event: "e:1" },
      was: { event: "" },
    });
  });
});

describe("slots with mutes and the people channels (events/mutes.ts, channels.ts)", () => {
  const comment = (login: string, n: number, number = 12): Delivery => ({
    login,
    event: `mu:${login}:${n}:${number}`,
    repo: REPO,
    subject: { ...ISSUE, number },
    reason: "comment",
    actor: by("bo"),
    state: {
      v: n,
      now: { comments: String(n) },
      was: { comments: String(n - 1) },
    },
    at: Date.now(),
  });

  it("a muted subject or repository gets no slot; muting drops what waits", async () => {
    const { login, stub, run } = inbox();
    await stub.setRepoMute("acme/web", true);
    await stub.deliver(comment(login, 1));
    await run((sql) =>
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]),
    );
    await stub.setRepoMute("acme/web", false);
    // Pending slots (settling for real here), then the repository is muted: they go.
    await run((sql) => {
      deliverSlot(
        sql,
        d(login, "comment", 2, { comments: "2" }, { comments: "1" }),
        Date.now(),
        SETTLE,
      );
      deliverSlot(
        sql,
        {
          ...d(login, "comment", 2, { comments: "2" }, { comments: "1" }),
          subject: { ...ISSUE, number: 13 },
        },
        Date.now(),
        SETTLE,
      );
    });
    await stub.setRepoMute("acme/web", true);
    await run((sql) =>
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]),
    );
  });

  it("a repository mute holds under any casing of its name", async () => {
    const { login, stub, run } = inbox();
    // Pending, then muted as the caller typed the name (the keys carry `acme/web`).
    await run((sql) => {
      deliverSlot(
        sql,
        d(login, "comment", 2, { comments: "2" }, { comments: "1" }),
        Date.now(),
        SETTLE,
      );
    });
    const m = await stub.setRepoMute("ACME/Web", true);
    expect(m !== "full" ? m?.target : m).toBe("acme/web");
    await run((sql) =>
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]),
    );
    await stub.deliver(comment(login, 1));
    await run((sql) =>
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]),
    );
    // Read and unmuted under a third casing.
    expect((await stub.repoMute("Acme/WEB"))?.target).toBe("acme/web");
    expect(await stub.unmute("repo", "acme/WEB")).toBe(true);
    expect(await stub.repoMute("acme/web")).toBeUndefined();
  });

  it("the migration lowercases repository mutes, keeping the first of two casings", async () => {
    const { run } = inbox();
    await run((sql) => {
      sql.exec("DELETE FROM mutes");
      for (const [kind, target, at] of [
        ["repo", "Acme/Web", 2],
        ["repo", "acme/web", 5],
        ["repo", "Acme/Other", 3],
        ["thread", "Acme/Web|Issue|1", 4],
      ] as const)
        sql.exec(
          "INSERT INTO mutes (kind, target, repo_name, label, created_at) VALUES (?, ?, ?, ?, ?)",
          kind,
          target,
          "Acme/Web",
          "x",
          at,
        );
      // As src/migrate.ts applies it: the file's statements in one exec.
      sql.exec(repoMutesLowercase);
      expect(
        sql
          .exec<{ kind: string; target: string; created_at: number }>(
            "SELECT kind, target, created_at FROM mutes ORDER BY kind, target",
          )
          .toArray(),
      ).toEqual([
        { kind: "repo", target: "acme/other", created_at: 3 },
        { kind: "repo", target: "acme/web", created_at: 2 },
        // A thread's key stays as stored: it is the subject's own key.
        { kind: "thread", target: "Acme/Web|Issue|1", created_at: 4 },
      ]);
    });
  });

  it("a slot muted while it waits is dropped when it settles", async () => {
    const { login, stub, run } = inbox();
    await run(async (sql, storage) => {
      deliverSlot(
        sql,
        {
          ...d(login, "comment", 1, { comments: "1" }, { comments: "0" }),
          at: Date.now(),
        },
        Date.now() - 10_000,
        SETTLE,
      );
      // A mute written straight into the table: settle checks, whatever path set it.
      sql.exec(
        "INSERT INTO mutes (kind, target, repo_name, label, created_at) VALUES ('thread', ?, 'acme/web', 't', 0)",
        KEY,
      );
      await retainBy(storage, "settle", Date.now() - 5_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await run((sql) => {
      expect(threads(sql)).toEqual([]);
      expect(sql.exec("SELECT 1 FROM slots").toArray()).toEqual([]);
    });
  });

  it("a fired slot queues one push per device, keyed by its subject", async () => {
    const { login, stub, run } = inbox();
    const dev = await stub.putDevice(
      {
        kind: "webpush",
        subscription: {
          endpoint: "https://push.test/x",
          p256dh: "p",
          auth: "a",
        },
      },
      "phone",
      undefined,
    );
    expect(dev).not.toBe("full");
    await stub.deliver(comment(login, 1));
    await run((sql) =>
      expect(
        sql.exec<{ key: string }>("SELECT key FROM push_queue").toArray(),
      ).toEqual([{ key: KEY }]),
    );
  });
});

describe("the agents' channel: take, lease, ack", () => {
  const comment = (login: string, n: number, who = "bo"): Delivery => ({
    login,
    event: `c:${login}:${n}`,
    repo: REPO,
    subject: ISSUE,
    reason: "comment",
    actor: by(who),
    state: {
      v: n,
      now: { comments: String(n) },
      was: { comments: String(n - 1) },
    },
    at: Date.now(),
  });

  it("offers what settled once, leased, until it's acknowledged; a lapsed lease offers the same id again", async () => {
    const { login, stub, run } = inbox();
    expect(await stub.take(login, 0)).toEqual({ delivery: null });
    // NOTIFY_SETTLE=0: it settles as it arrives.
    await stub.deliver(comment(login, 1));
    const first = (await stub.take(login, 0)).delivery;
    expect(first).toMatchObject({
      lease_s: 120,
      more: 0,
      lines: [
        {
          reason: "comment",
          subject: {
            type: "issue",
            repo: "acme/web",
            number: 12,
            title: "Tabs",
          },
          change: "1 comment by bo",
        },
      ],
    });
    expect(first?.id).toMatch(/^[0-9a-f]{16}$/);
    // Leased: a second taker gets nothing.
    expect(await stub.take(login, 0)).toEqual({ delivery: null });
    // The lease lapses unacknowledged: the same content, the same id.
    await run((sql) => sql.exec("UPDATE slots SET lease_until = 1"));
    expect((await stub.take(login, 0)).delivery?.id).toBe(first?.id);
    expect(await stub.ack(first!.id)).toEqual({ acked: true });
    await run((sql) => sql.exec("UPDATE slots SET lease_until = 1"));
    expect(await stub.take(login, 0)).toEqual({ delivery: null });
    // Acknowledging again, or an id never given, changes nothing.
    expect(await stub.ack(first!.id)).toEqual({ acked: true });
    expect(await stub.ack("0123456789abcdef")).toEqual({ acked: true });
  });

  it("a subject back at a state told before is a new delivery, with a new id", async () => {
    const { login, stub } = inbox();
    const assign = (v: number, on: string): Delivery => ({
      ...comment(login, v),
      reason: "assign",
      state: {
        v,
        now: { assigned: on },
        was: { assigned: on === "1" ? "0" : "1" },
      },
    });
    await stub.deliver(assign(1, "1"));
    const first = (await stub.take(login, 0)).delivery;
    expect(first?.lines[0]?.subject.url).toBe("/acme/web/issues/12");
    await stub.ack(first!.id);
    await stub.markRead(Number(first!.lines[0]!.thread));
    await stub.deliver(assign(2, "0"));
    const second = (await stub.take(login, 0)).delivery;
    await stub.ack(second!.id);
    await stub.markRead(Number(second!.lines[0]!.thread));
    // Assigned again: the same state as the first delivery, a different ring.
    await stub.deliver(assign(3, "1"));
    const third = (await stub.take(login, 0)).delivery;
    expect(third?.lines.map((l) => l.change)).toEqual([
      "assigned to you by bo",
    ]);
    expect(third?.id).not.toBe(first?.id);
  });

  it("a waiting take answers when a slot settles", async () => {
    const { login, stub } = inbox();
    const waiting = stub.take(login, 30);
    await stub.deliver(comment(login, 1));
    const got = await waiting;
    expect(got.delivery?.lines.map((l) => l.change)).toEqual([
      "1 comment by bo",
    ]);
  });

  it("an acknowledged subject comes back when it rings again, not when it only folds in", async () => {
    const { login, stub } = inbox();
    await stub.deliver(comment(login, 1));
    await stub.ack((await stub.take(login, 0)).delivery!.id);
    // A second comment folds into the unread thread: nothing new to offer.
    await stub.deliver(comment(login, 2, "cy"));
    expect(await stub.take(login, 0)).toEqual({ delivery: null });
    // A review request rings: offered again, with the whole net since the read.
    await stub.deliver({
      ...comment(login, 3, "ana"),
      reason: "review_requested",
      state: { v: 3, now: { review: "1" }, was: { review: "0" } },
    });
    const again = (await stub.take(login, 0)).delivery;
    expect(again?.lines.map((l) => [l.reason, l.change])).toEqual([
      ["review_requested", "2 comments, review requested by bo, cy, ana"],
    ]);
  });

  it("opening the subject reads it: nothing to offer, and the next change counts from there", async () => {
    const { login, stub, run } = inbox();
    await stub.deliver(comment(login, 1));
    // The repository as the agent typed it.
    await stub.readSubject("ACME/web|Issue|12");
    expect(await stub.take(login, 0)).toEqual({ delivery: null });
    await run((sql) =>
      expect(threads(sql)).toEqual([
        { key: KEY, reason: "comment", unread: 0 },
      ]),
    );
    await stub.deliver(comment(login, 2, "cy"));
    expect(
      (await stub.take(login, 0)).delivery?.lines.map((l) => l.change),
    ).toEqual(["1 comment by cy"]);
  });

  it("a narrowed take offers only its repositories; the rest stay pending for a wider one", async () => {
    const { login, stub } = inbox();
    const other: RepoRef = {
      id: 8,
      full_name: "acme/api",
      visibility: "private",
    };
    await stub.deliver(comment(login, 1));
    await stub.deliver({
      ...comment(login, 1),
      event: `c:${login}:api`,
      repo: other,
      subject: { ...ISSUE, url: "/acme/api/issues/12" },
    });
    const narrow = (await stub.take(login, 0, ["acme/web"])).delivery;
    expect(narrow?.lines.map((l) => l.subject.repo)).toEqual(["acme/web"]);
    expect(narrow?.more).toBe(0);
    await stub.ack(narrow!.id, ["acme/web"]);
    // The whole inbox still has acme/api's, unacknowledged.
    expect(
      (await stub.take(login, 0)).delivery?.lines.map((l) => l.subject.repo),
    ).toEqual(["acme/api"]);
    expect(await stub.count(["acme/web"])).toEqual({ unread: 1 });
    expect(await stub.count()).toEqual({ unread: 2 });
  });

  it("at most 20 lines a delivery; `more` counts the rest", async () => {
    const { login, stub } = inbox();
    for (let n = 1; n <= 23; n++)
      await stub.deliver({
        ...comment(login, 1),
        event: `m:${n}`,
        subject: { ...ISSUE, number: n },
      });
    const d = (await stub.take(login, 0)).delivery;
    expect([d?.lines.length, d?.more]).toEqual([20, 3]);
    await stub.ack(d!.id);
    const rest = (await stub.take(login, 0)).delivery;
    expect([rest?.lines.length, rest?.more]).toEqual([3, 0]);
  });
});

describe("the record pass's reasons: issue files, you're next, a goal closed", () => {
  const file = (
    login: string,
    reason: Delivery["reason"],
    v: number,
    now: Record<string, string>,
    was: Record<string, string>,
  ): Delivery => ({
    login,
    event: `r:${login}:${v}`,
    repo: REPO,
    subject: CARD,
    reason,
    actor: by("ana"),
    state: { v, now, was },
    at: Date.now(),
  });

  it("an issue file's slot and thread are keyed by its path", () => {
    expect(slotKey(REPO, CARD, undefined)).toBe("acme/web|File|issues/tabs.md");
  });

  it('your card reaching the top rings once, "you\'re next", and its line names the file', async () => {
    const { login, stub, run } = inbox();
    await stub.deliver(file(login, "next", 1, { top: "1" }, { top: "0" }));
    await run((sql) =>
      expect(threads(sql)).toEqual([
        { key: "acme/web|File|issues/tabs.md", reason: "next", unread: 1 },
      ]),
    );
    expect((await stub.take(login, 0)).delivery?.lines).toMatchObject([
      {
        reason: "next",
        subject: { type: "issue", repo: "acme/web", path: "issues/tabs.md" },
        change: "you're next by ana",
      },
    ]);
  });

  it("a goal closed outranks a comment on the same file, and says it closed", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      deliverSlot(
        sql,
        {
          ...d(login, "comment", 1, { comments: "1" }, { comments: "0" }),
          subject: CARD,
        },
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        {
          ...d(login, "goal_closed", 2, { state: "closed" }, { state: "open" }),
          subject: CARD,
        },
        T + 1,
        SETTLE,
      );
      const [s] = fireDue(sql, T + 30_001);
      expect([s?.reason, s?.change.text]).toEqual([
        "goal_closed",
        "1 comment, closed by ana",
      ]);
    });
    // Reopened before it settles: nothing to confirm.
    const { login: lee, run: runLee } = inbox();
    await runLee((sql) => {
      deliverSlot(
        sql,
        {
          ...d(lee, "goal_closed", 1, { state: "closed" }, { state: "open" }),
          subject: CARD,
        },
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        {
          ...d(lee, "goal_closed", 2, { state: "open" }, { state: "closed" }),
          subject: CARD,
        },
        T + 1,
        SETTLE,
      );
      expect(fireDue(sql, T + 30_001)).toEqual([]);
      expect(threads(sql)).toEqual([]);
    });
  });
});

describe("a session's goal (events/goal.ts)", () => {
  const session = (
    goal: { repo: string; number: number } | null,
    v: number,
  ) => ({
    id: "s1",
    goal,
    goalVersion: v,
  });
  const line = (
    agent: string,
    goal: { repo: string; number: number } | null,
    was: typeof goal,
    v: number,
    by = "maya",
  ) => goalDelivery({ agent, session: session(goal, v), was, by, at: T + v })!;

  it("is one line for the agent, offered even to a token narrowed to other repositories", async () => {
    const { login, stub } = inbox();
    await stub.deliver(line(login, { repo: "acme/web", number: 3 }, null, 1));
    const d = (await stub.take(login, 0, ["acme/api"])).delivery;
    expect(
      d?.lines.map((l) => [
        l.reason,
        l.subject.type,
        l.subject.repo,
        l.subject.title,
        l.change,
      ]),
    ).toEqual([
      ["goal", "session", "", "Goal: acme/web#3", "goal: acme/web#3 by maya"],
    ]);
    await stub.ack(d!.id, ["acme/api"]);
    expect((await stub.take(login, 0)).delivery).toBeNull();
    // Cleared: news too.
    await stub.deliver(line(login, null, { repo: "acme/web", number: 3 }, 2));
    expect(
      (await stub.take(login, 0)).delivery?.lines.map((l) => l.change),
    ).toEqual(["goal cleared by maya"]);
  });

  it("corrected twice in a few seconds is one line; set and set back is none", async () => {
    const { login, run } = inbox();
    const A = { repo: "acme/web", number: 3 };
    const B = { repo: "acme/web", number: 4 };
    await run((sql) => {
      const put = (d: Delivery, t: number) =>
        deliverSlot(sql, { ...d, repo: NO_REPO, reason: "goal" }, t, SETTLE);
      put(line(login, A, null, 1), T);
      put(line(login, B, A, 2), T + 2_000);
      const fired = fireDue(sql, T + 10_000);
      expect(fired.map((f) => f.change.text)).toEqual([
        "goal: acme/web#4 by maya",
      ]);
    });

    // Another agent's goal set and set back within the settle: nothing.
    const other = inbox();
    await other.run((sql) => {
      const put = (d: Delivery, t: number) =>
        deliverSlot(sql, { ...d, repo: NO_REPO, reason: "goal" }, t, SETTLE);
      put(line(other.login, B, A, 3), T + 20_000);
      put(line(other.login, A, B, 4), T + 21_000);
      expect(fireDue(sql, T + 40_000)).toEqual([]);
      expect(threads(sql)).toEqual([]);
    });
  });

  it("the agent setting its own goal is told nothing", () => {
    expect(
      goalDelivery({
        agent: "scribe",
        session: session(null, 1),
        was: null,
        by: "Scribe",
        at: T,
      }),
    ).toBeUndefined();
  });
});

describe("messages (events/messages.ts)", () => {
  const msg = (
    to: string,
    id: string,
    text: string,
    from: { login: string; type: "User" | "Bot"; owner: string | null } = {
      login: "notify-lead",
      type: "Bot",
      owner: "maya",
    },
    at = T,
  ) => messageDelivery({ id, to, from, text, at });

  it("each is its own line, never superseded, with its sender and whole text, even to a narrowed token", async () => {
    const { login, stub } = inbox();
    const long = `First line\n\n${"x".repeat(9_000)}`;
    await stub.deliver(msg(login, "a1", "Rebase onto main, please."));
    await stub.deliver(msg(login, "a2", long));
    await stub.deliver(
      msg(login, "a3", "  \nAnd from me.", {
        login: "maya",
        type: "User",
        owner: null,
      }),
    );
    const d = (await stub.take(login, 0, ["acme/api"])).delivery;
    expect(
      d?.lines.map((l) => [
        l.reason,
        l.subject.type,
        l.subject.repo,
        l.subject.title,
        l.change,
        l.from,
      ]),
    ).toEqual([
      [
        "message",
        "message",
        "",
        "Rebase onto main, please.",
        "message by notify-lead",
        { login: "notify-lead", kind: "agent", owner: "maya" },
      ],
      [
        "message",
        "message",
        "",
        "First line",
        "message by notify-lead",
        { login: "notify-lead", kind: "agent", owner: "maya" },
      ],
      [
        "message",
        "message",
        "",
        "And from me.",
        "message by maya",
        { login: "maya", kind: "user" },
      ],
    ]);
    expect(d?.lines.map((l) => l.text)).toEqual([
      "Rebase onto main, please.",
      long,
      "  \nAnd from me.",
    ]);
    expect(d?.lines[0]?.subject.url).toBe("/agents/notify-lead");
    expect(d?.lines[2]?.subject.url).toBe("/maya");
    // Acknowledged is read: none comes back, and no thread is left unread.
    await stub.ack(d!.id, ["acme/api"]);
    expect((await stub.take(login, 0)).delivery).toBeNull();
    expect((await stub.count()).unread).toBe(0);
    // The same message again (an at-least-once retry) is nothing new.
    await stub.deliver(msg(login, "a1", "Rebase onto main, please."));
    expect((await stub.take(login, 0)).delivery).toBeNull();
  });

  it("its thread carries the whole text in the Inbox, unread and after it's read", async () => {
    const { login, stub } = inbox();
    const text = "Ready for you\n\nThe TTL is an hour now.\nPurge on delete?";
    await stub.deliver(msg(login, "b1", text));
    // A person reads the Inbox, not the channel: the settle duty fires it into a thread.
    await stub.take(login, 0);
    const notices = async () =>
      (
        (await stub.listPage({
          all: true,
          participating: false,
          since: undefined,
          before: undefined,
          repo: undefined,
          perPage: 10,
          page: 1,
          notices: true,
        })) as { threads: Thread[] }
      ).threads;
    const [t] = await notices();
    expect([t?.subject.type, t?.subject.title, t?.text, t?.unread]).toEqual([
      "Message",
      "Ready for you",
      text,
      true,
    ]);
    if (t === undefined) throw new Error("no thread");
    expect(await stub.markRead(t.id)).toBe(true);
    // Read, the slot's change is gone; the text, in its state, stays.
    const read = await stub.get(t.id);
    expect([read?.unread, read?.change, read?.text]).toEqual([
      false,
      undefined,
      text,
    ]);
  });

  it("settles like a comment: a burst is one delivery, 5 s after the first", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const put = (x: Delivery, t: number) =>
        deliverSlot(sql, { ...x, repo: NO_REPO, reason: "message" }, t, SETTLE);
      expect(put(msg(login, "b1", "one"), T)).toBe(T + 5_000);
      expect(put(msg(login, "b2", "two"), T + 1_000)).toBe(T + 6_000);
      expect(fireDue(sql, T + 4_999)).toEqual([]);
      expect(
        fireDue(sql, T + 6_000).map((f) => [f.reason, f.change.items]),
      ).toEqual([
        ["message", [{ kind: "message", text: "one" }]],
        ["message", [{ kind: "message", text: "two" }]],
      ]);
    });
  });

  it("titles by the first line with words, cut; roots by the chain's top", () => {
    expect(titleOf("\n  hello  \nworld")).toBe("hello");
    expect(titleOf("y".repeat(100))).toBe(`${"y".repeat(71)}…`);
    const link = (login: string, type: "User" | "Bot") => ({
      id: 1,
      login,
      type,
    });
    expect(
      rootOf({
        login: "b",
        type: "Bot",
        owner: "maya",
        chain: [link("a", "Bot"), link("Maya", "User")],
      }),
    ).toBe("maya");
    expect(
      rootOf({ login: "old", type: "Bot", owner: "Maya", chain: [] }),
    ).toBe("maya");
    expect(
      rootOf({ login: "Maya", type: "User", owner: null, chain: [] }),
    ).toBe("maya");
  });
});

describe("decision files (repo/record-notify.ts)", () => {
  it("asked, then reworded within the settle, is one line; feedback and a decision reach the asker", async () => {
    const { login, run } = inbox();
    await run((sql) => {
      const file = (
        v: number,
        reason: string,
        now: Record<string, string>,
        was: Record<string, string>,
      ): SlotDelivery => ({
        ...d(login, reason, v, now, was, "ana"),
        subject: {
          type: "File",
          path: "decisions/cache.md",
          title: "Cache the tiles?",
          url: "/acme/web/blob?path=decisions%2Fcache.md",
        },
      });
      deliverSlot(
        sql,
        file(
          1,
          "decision",
          { asked: "1", body: "a" },
          { asked: "0", body: "a" },
        ),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        file(2, "decision", { body: "b" }, { body: "a" }),
        T + 10_000,
        SETTLE,
      );
      const fired = fireDue(sql, T + 120_000);
      expect(fired.map((f) => [f.reason, f.change.text])).toEqual([
        ["decision", "decision asked of you, body edited by ana"],
      ]);
    });
    const asker = inbox();
    await asker.run((sql) => {
      const file = (
        v: number,
        reason: string,
        now: Record<string, string>,
        was: Record<string, string>,
      ): SlotDelivery => ({
        ...d(asker.login, reason, v, now, was, "bo"),
        subject: {
          type: "File",
          path: "decisions/cache.md",
          title: "Cache the tiles?",
          url: "u",
        },
      });
      deliverSlot(
        sql,
        file(1, "comment", { feedback: "c3" }, { feedback: "" }),
        T,
        SETTLE,
      );
      deliverSlot(
        sql,
        file(2, "state_change", { state: "decided" }, { state: "open" }),
        T + 5_000,
        SETTLE,
      );
      expect(
        fireDue(sql, T + 120_000).map((f) => [f.reason, f.change.text]),
      ).toEqual([
        // The thread keeps the stronger reason; the line says both.
        ["comment", "feedback, decided by bo"],
      ]);
    });
  });
});
