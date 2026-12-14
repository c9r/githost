// Web Push end to end (src/push/, src/events/channels.ts): settled slots queued in a person's
// Inbox, sent by the Inbox alarm to a local push service (tests/push/service.ts, reached as
// https://push.test), which checks VAPID, TTL and Topic and decrypts each push as a browser would.
// The settle duty is notify-core's: here a harness hands queuePushes what it would.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Inbox } from "../src/events/inbox";
import {
  drainPushes,
  PER_DEVICE,
  PUSH_PER_TURN,
  queuePushes,
  type Settled,
} from "../src/events/channels";
import { CHANNELS, type WirePush } from "../src/push/channel";
import { VIEWING_MS } from "../src/push/presence";
import { topicOf } from "../src/push/webpush";
import { retainBy } from "../src/retention";

const PUSH = "https://push.test";
const APP_KEY = (JSON.parse(env.VAPID_KEYS ?? "{}") as { publicKey: string })
  .publicKey;

type Sub = { endpoint: string; keys: { p256dh: string; auth: string } };
type Msg = { topic: string | undefined; ttl: number; payload: WirePush };

async function subscribe(): Promise<Sub> {
  const r = await fetch(`${PUSH}/subscribe`, {
    method: "POST",
    body: JSON.stringify({ applicationServerKey: APP_KEY }),
  });
  return r.json<Sub>();
}
const idOf = (s: Sub) => s.endpoint.split("/").pop() ?? "";
const messages = async (s: Sub): Promise<Msg[]> =>
  (await fetch(`${PUSH}/messages/${idOf(s)}`)).json<Msg[]>();
/** Pushes the service took for these subscriptions: other test files push to it at the same time. */
const received = async (subs: Sub[]): Promise<number> =>
  (
    await (
      await fetch(`${PUSH}/stats?ids=${subs.map(idOf).join(",")}`)
    ).json<{ received: number }>()
  ).received;

const inbox = (login: string) => env.INBOX.get(env.INBOX.idFromName(login));

async function device(
  login: string,
  name: string,
  quiet?: { start: number; end: number; zone: string },
): Promise<{ sub: Sub; id: string }> {
  const sub = await subscribe();
  const d = await inbox(login).putDevice(
    {
      kind: "webpush",
      subscription: { endpoint: sub.endpoint, ...sub.keys },
    },
    name,
    quiet,
  );
  if (d === "full") throw new Error("full");
  return { sub, id: d.id };
}

/** A thread in the Inbox, as a fired slot leaves it (unread); its id. */
async function thread(
  login: string,
  n: number,
  title: string,
): Promise<number> {
  return runInDurableObject(
    inbox(login),
    (_: Inbox, state) =>
      state.storage.sql
        .exec<{ id: number }>(
          `INSERT INTO threads (key, repo_name, repo, subject, reason, unread, done, updated_at)
         VALUES (?, 'acme/atlas', ?, ?, 'mention', 1, 0, ?) RETURNING id`,
          `acme/atlas|Issue|${n}`,
          JSON.stringify({
            id: 1,
            full_name: "acme/atlas",
            visibility: "private",
          }),
          JSON.stringify({
            type: "Issue",
            number: n,
            title,
            url: `/acme/atlas/issues/${n}`,
          }),
          Date.now(),
        )
        .one().id,
  );
}

function settled(t: number, n: number, title: string, count = 3): Settled {
  return {
    thread: t,
    key: `acme/atlas|Issue|${n}`,
    repo: { id: 1, full_name: "acme/atlas", visibility: "private" },
    subject: {
      type: "Issue",
      number: n,
      title,
      url: `/acme/atlas/issues/${n}`,
    },
    reason: "mention",
    change: {
      by: ["ana", "bo"],
      items: [{ kind: "comments", count }],
      text: `${count} comments by ana, bo`,
    },
    actor: { login: "ana", type: "User" },
    at: Date.now(),
  };
}

/**
 * What the settle duty does: queue inside the DO, and say the push pass is due now. `schedule:
 * false` queues only, with no alarm set, for a test that drives the turns itself.
 */
async function settle(
  login: string,
  s: Settled[],
  schedule = true,
): Promise<void> {
  await runInDurableObject(inbox(login), async (_: Inbox, state) => {
    queuePushes(state.storage.sql, s, Date.now());
    if (schedule) await retainBy(state.storage, "push", Date.now());
    else await state.storage.deleteAlarm();
  });
}

const waiting = (login: string) =>
  runInDurableObject(inbox(login), (_: Inbox, state) =>
    state.storage.sql
      .exec<{ device: string; due: number }>(
        "SELECT device, due FROM push_queue",
      )
      .toArray(),
  );

describe("Web Push from the Inbox alarm", () => {
  it("a settled subject reaches every device: encrypted, VAPID-signed, one push with its Topic", async () => {
    const who = "push-every";
    const phone = await device(who, "Phone");
    const laptop = await device(who, "Laptop");
    const t = await thread(who, 12, "Cache lookups for an hour");
    await settle(who, [settled(t, 12, "Cache lookups for an hour")]);
    await runDurableObjectAlarm(inbox(who));
    const topic = await topicOf("acme/atlas|Issue|12");
    for (const d of [phone, laptop]) {
      const m = await messages(d.sub);
      expect(m).toHaveLength(1);
      expect(m[0]?.topic).toBe(topic);
      expect(m[0]?.ttl).toBe(86_400);
      expect(m[0]?.payload).toEqual({
        v: 1,
        title: "atlas #12 Cache lookups for an hour",
        body: "You were mentioned · 3 new comments from ana, bo",
        url: "/acme/atlas/issues/12",
        tag: topic,
        thread: t,
      });
    }
    const ds = await inbox(who).devices();
    expect(ds.every((d) => d.last_used_at !== undefined)).toBe(true);
    expect(await waiting(who)).toEqual([]);
  });

  it("a newer settle of the subject replaces the one waiting: one push, the net state", async () => {
    const who = "push-collapse";
    const phone = await device(who, "Phone");
    const t = await thread(who, 7, "Flaky deploy");
    await settle(who, [settled(t, 7, "Flaky deploy", 1)]);
    await settle(who, [settled(t, 7, "Flaky deploy", 4)]);
    await runDurableObjectAlarm(inbox(who));
    const m = await messages(phone.sub);
    expect(m).toHaveLength(1);
    expect(m[0]?.payload.body).toBe(
      "You were mentioned · 4 new comments from ana, bo",
    );
  });

  it("nothing during a device's quiet hours; it goes when they end", async () => {
    const who = "push-quiet";
    const now = new Date();
    const m = now.getUTCHours() * 60 + now.getUTCMinutes();
    const quiet = {
      start: (m + 1380) % 1440,
      end: (m + 60) % 1440,
      zone: "UTC",
    };
    const night = await device(who, "Bedside", quiet);
    const day = await device(who, "Desk");
    const t = await thread(who, 3, "Release notes");
    await settle(who, [settled(t, 3, "Release notes")]);
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(night.sub)).toHaveLength(0);
    expect(await messages(day.sub)).toHaveLength(1);
    const held = await waiting(who);
    expect(held).toHaveLength(1);
    expect(held[0]?.device).toBe(night.id);
    // Held until the end of quiet hours, to the minute.
    expect(held[0]?.due).toBeGreaterThan(Date.now() + 58 * 60_000);
    expect(held[0]?.due).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
    // Quiet hours cleared: it goes at the next turn.
    await inbox(who).updateDevice(night.id, { quiet: null });
    await runInDurableObject(inbox(who), (_: Inbox, state) =>
      retainBy(state.storage, "push", Date.now()),
    );
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(night.sub)).toHaveLength(1);
  });

  it("a subscription the push service calls gone (410) is removed, with what waited for it", async () => {
    const who = "push-gone";
    const old = await device(who, "Old phone");
    const kept = await device(who, "New phone");
    await fetch(`${PUSH}/gone/${idOf(old.sub)}`, { method: "POST" });
    const t = await thread(who, 9, "Gone");
    await settle(who, [settled(t, 9, "Gone")]);
    await runDurableObjectAlarm(inbox(who));
    expect((await inbox(who).devices()).map((d) => d.id)).toEqual([kept.id]);
    expect(await messages(kept.sub)).toHaveLength(1);
    expect(await waiting(who)).toEqual([]);
  });

  it("read before it went: not pushed", async () => {
    const who = "push-read";
    const phone = await device(who, "Phone");
    const t = await thread(who, 5, "Read already");
    await settle(who, [settled(t, 5, "Read already")], false);
    await inbox(who).markRead(t);
    await runInDurableObject(inbox(who), (_: Inbox, state) =>
      retainBy(state.storage, "push", Date.now()),
    );
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(phone.sub)).toHaveLength(0);
    expect(await waiting(who)).toEqual([]);
  });

  it("looking at the subject: its thread is read, its pushes aren't sent; after a while they are again", async () => {
    const who = "push-viewing";
    const phone = await device(who, "Phone");
    const t = await thread(who, 21, "On screen");
    const unreadAgain = () =>
      runInDurableObject(inbox(who), (_: Inbox, state) => {
        state.storage.sql.exec("UPDATE threads SET unread = 1 WHERE id = ?", t);
      });
    // The page names the repository as typed: presence matches without regard to case.
    await inbox(who).viewing("ACME/Atlas|Issue|21");
    expect((await inbox(who).get(t))?.unread).toBe(false);
    // Something new while it's on screen: the thread updates, the push doesn't go.
    await unreadAgain();
    await settle(who, [settled(t, 21, "On screen")]);
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(phone.sub)).toHaveLength(0);
    expect(await waiting(who)).toEqual([]);
    expect((await inbox(who).get(t))?.unread).toBe(true);
    // Another subject isn't held by it.
    const other = await thread(who, 22, "Elsewhere");
    await settle(who, [settled(other, 22, "Elsewhere")]);
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(phone.sub)).toHaveLength(1);
    // The window passed: pushes for it go again.
    await runInDurableObject(inbox(who), (_: Inbox, state) => {
      state.storage.sql.exec(
        "UPDATE viewing SET until = ?",
        Date.now() - VIEWING_MS,
      );
    });
    await settle(who, [settled(t, 21, "On screen")]);
    await runDurableObjectAlarm(inbox(who));
    expect(await messages(phone.sub)).toHaveLength(2);
  });

  it(`an alarm turn makes at most ${PUSH_PER_TURN} pushes; past ${PER_DEVICE} subjects a device gets one summary`, async () => {
    const who = "push-cap";
    const subs: Sub[] = [];
    for (let i = 0; i < 10; i++)
      subs.push((await device(who, `Device ${i}`)).sub);
    const s: Settled[] = [];
    for (let n = 1; n <= 20; n++)
      s.push(settled(await thread(who, n, `Subject ${n}`), n, `Subject ${n}`));
    await settle(who, s, false);
    // 10 devices × 20 subjects: each device is past its cap, so one summary each, 10 pushes,
    // and no turn makes more than PUSH_PER_TURN of them. The turns are driven here, the real
    // channel counted, so the runtime's own alarm can't run one alongside.
    const before = await received(subs);
    const turns: number[] = [];
    for (let turn = 0; turn < 5; turn++) {
      const out = await runInDurableObject(
        inbox(who),
        async (_: Inbox, state) => {
          let sends = 0;
          const next = await drainPushes(
            state.storage.sql,
            env,
            Date.now(),
            (e, d, p, now) => {
              sends++;
              return CHANNELS[d.address.kind].send(e, d.address, p, now);
            },
          );
          return { sends, next };
        },
      );
      turns.push(out.sends);
      if (out.next === undefined) break;
    }
    expect(turns).toEqual([PUSH_PER_TURN, 10 - PUSH_PER_TURN]);
    // Each send was one request to the push service, and nothing else reached these devices.
    expect((await received(subs)) - before).toBe(10);
    expect(await waiting(who)).toEqual([]);
    for (const sub of subs) {
      const m = await messages(sub);
      expect(m).toHaveLength(1);
      expect(m[0]?.payload.title).toBe("20 updates");
      expect(m[0]?.payload.body).toBe(
        "atlas #20 Subject 20 · atlas #19 Subject 19",
      );
      expect(m[0]?.payload.url).toBe("/notifications");
    }
  });

  it(`up to ${PER_DEVICE} subjects for a device go one push each`, async () => {
    const who = "push-few";
    const phone = await device(who, "Phone");
    const s: Settled[] = [];
    for (let n = 1; n <= PER_DEVICE; n++)
      s.push(settled(await thread(who, n, `Few ${n}`), n, `Few ${n}`));
    await settle(who, s);
    await runDurableObjectAlarm(inbox(who));
    const m = await messages(phone.sub);
    expect(m.map((x) => x.payload.title).sort()).toEqual([
      "atlas #1 Few 1",
      "atlas #2 Few 2",
      "atlas #3 Few 3",
    ]);
    expect(new Set(m.map((x) => x.topic)).size).toBe(PER_DEVICE);
  });

  it("send a test: one push, now", async () => {
    const who = "push-test";
    const phone = await device(who, "Ana's phone");
    expect(await inbox(who).testDevice(phone.id)).toEqual({ kind: "sent" });
    const m = await messages(phone.sub);
    expect(m[0]?.payload.title).toBe("Test notification");
  });
});
