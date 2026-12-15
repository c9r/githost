// An event naming more participants than one queue message holds (events/emit.ts notifyParts): the
// event carries the first slice and the actor's look, and each further slice goes as its own
// `githost.notify_part` event that only notify reads. Before, fit() dropped `notify` whole and no
// one was told.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  byteSize,
  emit,
  fit,
  MAX_MESSAGE,
  NOTIFY_PART,
  type NotifySpec,
  type RepoEvent,
  setRepoIdentity,
  storedEvent,
} from "../src/events/emit";
import { NOT_IN_FEED } from "../src/events/feed";
import { notifyConsumer } from "../src/events/notify";
import { ROUTES } from "../src/events/queue";
import { fakeBatch, fakeMessage } from "./batch";
import { envWith, NO_DIRECTORY, sink, tenantAnswering } from "./env-with";

const ACTOR = { id: 1, login: "ana", type: "User", kind: "user" } as const;

describe("an event past one message's participants", () => {
  it("tells every participant once, across the event and its parts, each envelope within a message", async () => {
    // 1,500 mentions of 95-character logins: about 190 KB of participants, past MAX_MESSAGE alone.
    const logins = Array.from(
      { length: 1500 },
      (_, i) => `p${String(i).padStart(4, "0")}${"x".repeat(90)}`,
    );
    const notify: NotifySpec = {
      subject: {
        type: "Issue",
        number: 1,
        title: "Thanks",
        url: "/o/r/issues/1",
      },
      participants: logins.map((login) => ({ login, reason: "mention" })),
      state: { now: { comments: "2" }, was: { comments: "1" } },
      look: { now: { seen: "1" }, was: { seen: "0" } },
    };
    expect(byteSize(notify)).toBeGreaterThan(MAX_MESSAGE);
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/notify-parts")),
      (_r: Repo, state) => {
        const sql = state.storage.sql;
        setRepoIdentity(sql, {
          full_name: "acceptance/notify-parts",
          id: 71,
          visibility: "private",
        });
        const seq = emit(sql, {
          type: "issue_comment",
          action: "created",
          actor: ACTOR,
          payload: { body: "x".repeat(300_000) },
          notify,
        });
        const seqs = sql
          .exec<{ seq: number }>(
            "SELECT seq FROM repo_events WHERE seq >= ? ORDER BY seq",
            seq,
          )
          .toArray()
          .map((r) => r.seq);
        expect(seqs.length).toBeGreaterThan(2);
        const sent = seqs.map((s) => fit(storedEvent(sql, s)!) as RepoEvent);
        for (const e of sent) {
          expect(byteSize(e)).toBeLessThanOrEqual(MAX_MESSAGE);
          expect(e.notify, `notify kept on ${e.type}`).toBeDefined();
          expect(e.notify!.subject).toEqual(notify.subject);
          expect(e.notify!.state).toEqual(notify.state);
        }
        const [main, ...parts] = sent;
        expect(main!.type).toBe("issue_comment");
        expect(main!.notify!.look).toEqual(notify.look);
        expect(main!.notify!.part).toBeUndefined();
        for (const [i, p] of parts.entries()) {
          expect(p.type).toBe(NOTIFY_PART);
          expect(p.action).toBe("issue_comment");
          expect(p.payload).toEqual({
            of: seq,
            part: i + 2,
            parts: sent.length,
          });
          expect(p.notify!.part).toBe(true);
          expect(p.notify!.look).toBeUndefined();
        }
        // Everyone, in order, once.
        expect(
          sent.flatMap((e) => e.notify!.participants.map((p) => p.login)),
        ).toEqual(logins);
        // Parts go to notify only: never the feed, webhooks, CI, collab or search.
        const routed = ROUTES.filter((r) => r.wants(parts[0]!)).map(
          (r) => r.binding,
        );
        expect(routed.sort()).toEqual(["INDEX_QUEUE", "NOTIFY_QUEUE"]);
        expect(NOT_IN_FEED.has(NOTIFY_PART)).toBe(true);
      },
    );
  });

  it("a small event is one envelope, as before", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/notify-small")),
      (_r: Repo, state) => {
        const sql = state.storage.sql;
        const seq = emit(sql, {
          type: "issues",
          action: "opened",
          actor: ACTOR,
          payload: {},
          notify: {
            subject: { type: "Issue", number: 1, title: "t", url: "/x" },
            participants: [{ login: "bo", reason: "assign" }],
          },
        });
        expect(
          sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM repo_events WHERE seq >= ?",
              seq,
            )
            .one().n,
        ).toBe(1);
      },
    );
  });

  it("notify tells a part's participants, and gives the actor no second look", async () => {
    const out: { login: string; reason?: string; look?: boolean }[] = [];
    const e = envWith({
      accounts: NO_DIRECTORY,
      TENANT: tenantAnswering((xs) =>
        Object.fromEntries(xs.map((x) => [x.repo, x.logins])),
      ),
      NotifyDeliverQueue: sink(out),
    });
    const part: RepoEvent = {
      seq: 2,
      id: "parts:2",
      repo: { id: 72, full_name: "acceptance/parts", visibility: "private" },
      type: NOTIFY_PART,
      action: "issue_comment",
      actor: { id: 1, login: "ana", type: "User", kind: "user" },
      at: new Date().toISOString(),
      payload: { of: 1, part: 2, parts: 2 },
      notify: {
        subject: { type: "Issue", number: 1, title: "t", url: "/x" },
        participants: [
          { login: "bo", reason: "mention" },
          { login: "cy", reason: "mention" },
        ],
        part: true,
      },
    };
    await notifyConsumer(
      fakeBatch("githost-notify", [fakeMessage(part, 1)]),
      e,
    );
    expect(out.map((d) => [d.login, d.reason])).toEqual([
      ["bo", "mention"],
      ["cy", "mention"],
    ]);
  });
});
