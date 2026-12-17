// Push devices and read marks over the viewer's Inbox (src/lib/inbox/push.ts), through repo's real
// InboxClient against a fake Inbox namespace: what each sends, and the shapes the settings and
// home pages read back.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type * as Inbox from "@githost/repo/inbox";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../src/lib/api-error.ts";
import { answered } from "./fake-domain.ts";
import { deviceIdOf, pushReads } from "../src/lib/inbox/push.ts";

interface Sent {
  name: string;
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

/** An Inbox namespace answering each call with `answer`, recording it. */
function inbox(answer: (s: Sent) => { status: number; body?: unknown }) {
  const sent: Sent[] = [];
  const ns: Inbox.DomainAccess["InboxDomain"] = {
    getByName: (name) => ({
      fetch: (input, init) => {
        const u = new URL(input);
        const s: Sent = {
          name,
          method: init?.method ?? "GET",
          path: u.pathname,
          auth: init?.headers?.Authorization ?? null,
          body:
            init?.body !== undefined
              ? (JSON.parse(init.body) as unknown)
              : null,
        };
        sent.push(s);
        const a = answer(s);
        return Promise.resolve(
          answered(
            new Response(a.body === undefined ? null : JSON.stringify(a.body), {
              status: a.status,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        );
      },
    }),
  };
  return { ns, sent };
}

const KEY = "BPublicKey";
const reads = (
  answer: (s: Sent) => { status: number; body?: unknown },
  vapid: string | undefined = KEY,
) => {
  const i = inbox(answer);
  return {
    sent: i.sent,
    push: pushReads({
      access: { InboxDomain: i.ns, token: "seal" },
      ref: { accountId: 7 },
      vapidPublicKey: vapid,
    }),
  };
};

const device: Inbox.Device = {
  deviceId: "d1",
  name: "Phone",
  channel: "webpush",
  pushService: "fcm.googleapis.com",
  quiet: { start: 22 * 60, end: 7 * 60 + 5, zone: "Europe/Berlin" },
  createdAt: Date.UTC(2026, 0, 2),
  lastUsedAt: null,
};

// A browser's PushSubscription.toJSON(): p256dh is 65 bytes, auth 16.
const SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  keys: {
    p256dh: Buffer.alloc(65, 4).toString("base64url"),
    auth: Buffer.alloc(16, 1).toString("base64url"),
  },
};

void describe("push info", () => {
  void test("on when this instance has a VAPID key, with the Inbox's cap; no call", async () => {
    const r = reads(() => ({ status: 500 }));
    assert.deepEqual(await r.push.pushInfo(), {
      enabled: true,
      application_server_key: KEY,
      max_devices: 10,
    });
    assert.equal(r.sent.length, 0);
    assert.deepEqual(await reads(() => ({ status: 500 }), "").push.pushInfo(), {
      enabled: false,
      application_server_key: null,
      max_devices: 10,
    });
  });
});

void describe("devices", () => {
  void test("listed as the settings page reads them: HH:MM in the device's zone, ISO times", async () => {
    const r = reads(() => ({
      status: 200,
      body: { devices: [device] } satisfies Inbox.DevicesAnswer,
    }));
    assert.deepEqual(await r.push.pushDevices(), [
      {
        id: "d1",
        name: "Phone",
        channel: "webpush",
        push_service: "fcm.googleapis.com",
        quiet_hours: {
          start: "22:00",
          end: "07:05",
          time_zone: "Europe/Berlin",
        },
        created_at: "2026-01-02T00:00:00Z",
        last_used_at: null,
      },
    ]);
    assert.deepEqual(r.sent[0], {
      name: "i7",
      method: "GET",
      path: "/devices",
      auth: "Bearer seal",
      body: null,
    });
  });

  void test("subscribing puts the device at its endpoint's id, so the same endpoint is the same device", async () => {
    const r = reads(() => ({ status: 200, body: device }));
    await r.push.addPushDevice({
      subscription: SUB,
      name: " Phone ",
      quiet_hours: { start: "22:00", end: "07:00", time_zone: "UTC" },
    });
    const id = await deviceIdOf(SUB.endpoint);
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(
      r.sent.map((x) => [x.method, x.path, x.body]),
      [
        [
          "PUT",
          `/devices/${id}`,
          {
            subscription: SUB,
            name: "Phone",
            quiet: { start: 1320, end: 420, zone: "UTC" },
            renews: null,
          },
        ],
      ],
    );
  });

  void test("a renewed subscription names the old device by its id and keeps its name", async () => {
    const r = reads(() => ({ status: 200, body: device }));
    await r.push.addPushDevice({
      subscription: SUB,
      renews: "https://fcm.googleapis.com/fcm/send/old",
    });
    assert.deepEqual(r.sent[0]?.body, {
      subscription: SUB,
      name: null,
      quiet: null,
      renews: await deviceIdOf("https://fcm.googleapis.com/fcm/send/old"),
    });
  });

  void test("what web refuses before any call, with the gateway's sentences", async () => {
    const r = reads(() => ({ status: 200, body: device }));
    await assert.rejects(
      r.push.addPushDevice({ subscription: { endpoint: "x" }, name: "a" }),
      (e) =>
        e instanceof ApiError &&
        e.status === 422 &&
        /PushSubscription/.test(e.message),
    );
    await assert.rejects(
      r.push.addPushDevice({ subscription: SUB, name: "  " }),
      (e) =>
        e instanceof ApiError &&
        e.message === "name must be a non-empty string",
    );
    await assert.rejects(
      r.push.addPushDevice({
        subscription: SUB,
        name: "a",
        quiet_hours: { start: "25:00", end: "07:00", time_zone: "UTC" },
      }),
      (e) =>
        e instanceof ApiError &&
        e.message === "quiet_hours.start must be a time, HH:MM",
    );
    await assert.rejects(
      r.push.updatePushDevice("d1", {
        quiet_hours: {
          start: "22:00",
          end: "07:00",
          time_zone: "Mars/Olympus",
        },
      }),
      (e) =>
        e instanceof ApiError &&
        e.message === "quiet_hours.time_zone must be an IANA time zone",
    );
    assert.equal(r.sent.length, 0);
    await assert.rejects(
      reads(() => ({ status: 200 }), "").push.addPushDevice({
        subscription: SUB,
        name: "a",
      }),
      (e) =>
        e instanceof ApiError &&
        e.message === "push notifications aren't set up on this instance",
    );
  });

  void test("the Inbox's refusals reach the page as they are: a full list, a push service not allowed", async () => {
    const r = reads(() => ({
      status: 422,
      body: {
        type: "full",
        message:
          "at most 10 devices: remove one in Settings › Notifications first",
      },
    }));
    await assert.rejects(
      r.push.addPushDevice({ subscription: SUB, name: "a" }),
      (e) =>
        e instanceof ApiError &&
        e.status === 422 &&
        e.message.startsWith("at most 10 devices"),
    );
  });

  void test("a grant refusal stays repo's own, for withGrant to retry", async () => {
    for (const [status, type] of [
      [401, "grant-stale"],
      [503, "grant-pending"],
    ] as const) {
      const r = reads(() => ({ status, body: { type, message: type } }));
      await assert.rejects(r.push.pushDevices(), (e) => {
        assert.ok(e instanceof HttpError && !(e instanceof ApiError));
        assert.deepEqual([e.status, e.type], [status, type]);
        return true;
      });
    }
  });

  void test("rename and quiet hours patch only what was given; clearing quiet hours sends null", async () => {
    const r = reads(() => ({ status: 200, body: device }));
    await r.push.updatePushDevice("d1", { name: "Laptop" });
    await r.push.updatePushDevice("d1", { quiet_hours: null });
    assert.deepEqual(
      r.sent.map((s) => [s.method, s.path, s.body]),
      [
        ["PATCH", "/devices/d1", { name: "Laptop" }],
        ["PATCH", "/devices/d1", { quiet: null }],
      ],
    );
  });

  void test("remove and test", async () => {
    const r = reads((s) =>
      s.method === "DELETE"
        ? { status: 204 }
        : {
            status: 200,
            body: { result: "gone" } satisfies Inbox.DeviceTestAnswer,
          },
    );
    await r.push.removePushDevice("d1");
    assert.deepEqual(await r.push.testPushDevice("d1"), { result: "gone" });
    assert.deepEqual(
      r.sent.map((s) => [s.method, s.path]),
      [
        ["DELETE", "/devices/d1"],
        ["POST", "/devices/d1/test"],
      ],
    );
  });
});

void describe("marks", () => {
  void test("a mark answers where it stood, as the ISO time the pages parse, or null", async () => {
    const r = reads(() => ({
      status: 200,
      body: { previous: Date.UTC(2026, 5, 1) } satisfies Inbox.MarkAnswer,
    }));
    assert.equal(await r.push.mark("feed", 0), "2026-06-01T00:00:00.000Z");
    assert.deepEqual(r.sent[0], {
      name: "i7",
      method: "POST",
      path: "/marks/feed",
      auth: "Bearer seal",
      body: { at: 0 },
    });
    assert.equal(
      await reads(() => ({
        status: 200,
        body: { previous: null } satisfies Inbox.MarkAnswer,
      })).push.mark("feed", 5),
      null,
    );
  });
});
