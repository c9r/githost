// The caller's own Inbox at main's /user paths (src/rest/user-inbox-ops.ts): push devices, mutes,
// watches and read markers, each on the caller's seal at their own Inbox, in main's shapes.
import { b64url } from "@githost/lib/bytes";
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const KEY = "BPubLicKeyOfThisInstance";

/** A browser's PushSubscription.toJSON(), at a push service. */
const SUBSCRIPTION = {
  endpoint: "https://push.example.net/send/abc",
  keys: {
    p256dh: b64url(new Uint8Array(65).fill(4)),
    auth: b64url(new Uint8Array(16).fill(7)),
  },
};

/** The Inbox's device, as it keeps one. */
const DEVICE = {
  deviceId: "d1",
  name: "Ada's iPhone",
  channel: "webpush",
  pushService: "push.example.net",
  quiet: { start: 22 * 60, end: 7 * 60, zone: "Europe/Berlin" },
  createdAt: Date.UTC(2026, 11, 1),
  lastUsedAt: null,
};

/** The device as the API answers it. */
const SHAPED = {
  id: "d1",
  name: "Ada's iPhone",
  channel: "webpush",
  push_service: "push.example.net",
  quiet_hours: { start: "22:00", end: "07:00", time_zone: "Europe/Berlin" },
  created_at: "2026-12-01T00:00:00Z",
  last_used_at: null,
};

/** An Inbox that keeps one device and one repository mute, and answers a marker at 5. */
function inbox(s: Sent): Answer | undefined {
  if (s.path === "/devices" && s.method === "GET")
    return { status: 200, body: { devices: [DEVICE] } };
  if (s.path.startsWith("/devices/") && s.path.endsWith("/test"))
    return { status: 200, body: { result: "sent" } };
  if (s.path.startsWith("/devices/") && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path.startsWith("/devices/")) return { status: 200, body: DEVICE };
  if (s.path.startsWith("/mutes?"))
    return {
      status: 200,
      body: {
        mutes: [
          {
            kind: "repo",
            label: "acceptance/pin",
            key: "501",
            target: "501",
            repoId: 501,
            until: null,
            createdAt: Date.UTC(2026, 11, 2),
          },
        ],
        next: null,
      },
    };
  if (s.path.startsWith("/mutes/") && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path.startsWith("/watches"))
    return { status: 200, body: { watches: [], next: null } };
  if (s.path.startsWith("/marks/"))
    return { status: 200, body: { previous: 5 } };
  return undefined;
}

const inboxCalls = (sent: readonly Sent[]) =>
  sent.filter((s) => s.to === "inbox");

describe("GET /api/v3/user/push", () => {
  it("says whether this instance pushes, from api's own key, with no Inbox call", async () => {
    const off = fakeWorld({ inbox });
    const auth = "Bearer " + off.accounts.person.token;
    const r = await call(off, "GET", "/api/v3/user/push", { auth });
    expect([r.status, r.body]).toEqual([
      200,
      { enabled: false, application_server_key: null, max_devices: 10 },
    ]);
    const on = fakeWorld({ inbox, vapidPublicKey: KEY });
    const r2 = await call(on, "GET", "/api/v3/user/push", {
      auth: "Bearer " + on.accounts.person.token,
    });
    expect(r2.body).toEqual({
      enabled: true,
      application_server_key: KEY,
      max_devices: 10,
    });
    expect(inboxCalls(on.sent)).toEqual([]);
    expect((await call(on, "GET", "/api/v3/user/push")).status).toBe(401);
  });
});

describe("the caller's push devices", () => {
  it("subscribes a browser at the caller's Inbox under its endpoint's digest, and lists, renames, tests and removes it", async () => {
    const w = fakeWorld({ inbox, vapidPublicKey: KEY });
    const auth = "Bearer " + w.accounts.person.token;
    const made = await call(w, "POST", "/api/v3/user/push/devices", {
      auth,
      body: {
        subscription: SUBSCRIPTION,
        name: "Ada's iPhone",
        quiet_hours: {
          start: "22:00",
          end: "07:00",
          time_zone: "Europe/Berlin",
        },
      },
    });
    expect([made.status, made.body]).toEqual([201, SHAPED]);
    const put = inboxCalls(w.sent)[0];
    expect(put?.method).toBe("PUT");
    expect(put?.name).toBe("i102");
    expect(put?.path).toMatch(/^\/devices\/[A-Za-z0-9_-]{22}$/);
    expect(put?.body).toEqual({
      subscription: SUBSCRIPTION,
      name: "Ada's iPhone",
      quiet: { start: 1320, end: 420, zone: "Europe/Berlin" },
      renews: null,
    });

    const list = await call(w, "GET", "/api/v3/user/push/devices", { auth });
    expect([list.status, list.body]).toEqual([200, [SHAPED]]);

    const renamed = await call(w, "PATCH", "/api/v3/user/push/devices/d1", {
      auth,
      body: { name: " Phone ", quiet_hours: null },
    });
    expect(renamed.status).toBe(200);
    expect(inboxCalls(w.sent).at(-1)?.body).toEqual({
      name: "Phone",
      quiet: null,
    });

    const tested = await call(w, "POST", "/api/v3/user/push/devices/d1/test", {
      auth,
    });
    expect([tested.status, tested.body]).toEqual([202, { result: "sent" }]);

    const removed = await call(w, "DELETE", "/api/v3/user/push/devices/d1", {
      auth,
    });
    expect(removed.status).toBe(204);
    expect(
      inboxCalls(w.sent)
        .map((s) => s.method + " " + s.path)
        .slice(1),
    ).toEqual([
      "GET /devices",
      "PATCH /devices/d1",
      "POST /devices/d1/test",
      "DELETE /devices/d1",
    ]);
  });

  it("refuses before any call: push off, a subscription that isn't one, a bad time, a stranger", async () => {
    const off = fakeWorld({ inbox });
    const auth = "Bearer " + off.accounts.person.token;
    const body = { subscription: SUBSCRIPTION, name: "x" };
    const r = await call(off, "POST", "/api/v3/user/push/devices", {
      auth,
      body,
    });
    expect(r.status).toBe(422);
    const on = fakeWorld({ inbox, vapidPublicKey: KEY });
    const onAuth = "Bearer " + on.accounts.person.token;
    for (const bad of [
      { subscription: { endpoint: "https://push.example.net/x" }, name: "x" },
      {
        ...body,
        quiet_hours: { start: "25:00", end: "07:00", time_zone: "UTC" },
      },
      {
        ...body,
        quiet_hours: {
          start: "22:00",
          end: "07:00",
          time_zone: "Mars/Olympus",
        },
      },
      { ...body, name: 7 },
    ])
      expect(
        (
          await call(on, "POST", "/api/v3/user/push/devices", {
            auth: onAuth,
            body: bad,
          })
        ).status,
      ).toBe(422);
    expect((await call(on, "GET", "/api/v3/user/push/devices")).status).toBe(
      401,
    );
    expect(inboxCalls([...off.sent, ...on.sent])).toEqual([]);
  });
});

describe("the caller's mutes and watches", () => {
  it("lists mutes with their repository's name, and unmutes by kind and target", async () => {
    const w = fakeWorld({ inbox });
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", "/api/v3/user/mutes", { auth });
    expect([r.status, r.body]).toEqual([
      200,
      [
        {
          kind: "repo",
          target: "501",
          repository: "acceptance/pin",
          label: "acceptance/pin",
          created_at: "2026-12-02T00:00:00Z",
        },
      ],
    ]);
    const un = await call(
      w,
      "DELETE",
      "/api/v3/user/mutes?kind=repo&target=501",
      { auth },
    );
    expect(un.status).toBe(204);
    expect(inboxCalls(w.sent).at(-1)?.path).toBe("/mutes/repo/501");
    const bad = await call(w, "DELETE", "/api/v3/user/mutes?kind=everything", {
      auth,
    });
    expect(bad.status).toBe(422);
  });

  it("lists watches from the caller's Inbox; a stranger is 401", async () => {
    const w = fakeWorld({ inbox });
    const r = await call(w, "GET", "/api/v3/user/watches", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect([r.status, r.body]).toEqual([200, []]);
    expect((await call(w, "GET", "/api/v3/user/watches")).status).toBe(401);
  });
});

describe("PUT /api/v3/user/marks/*thing", () => {
  it("moves the caller's marker, slashes and all, and answers where it stood", async () => {
    const w = fakeWorld({ inbox });
    const r = await call(w, "PUT", "/api/v3/user/marks/record:501/roadmap", {
      auth: "Bearer " + w.accounts.person.token,
      body: { at: "2026-12-03T00:00:00.000Z" },
    });
    expect([r.status, r.body]).toEqual([
      200,
      {
        thing: "record:501/roadmap",
        at: "2026-12-03T00:00:00Z",
        previous: "1970-01-01T00:00:00Z",
      },
    ]);
    const mark = inboxCalls(w.sent)[0];
    expect(mark?.method + " " + mark?.path).toBe(
      "POST /marks/record%3A501%2Froadmap",
    );
    expect(mark?.body).toEqual({ at: Date.UTC(2026, 11, 3) });
    const bad = await call(w, "PUT", "/api/v3/user/marks/x", {
      auth: "Bearer " + w.accounts.person.token,
      body: { at: "yesterday" },
    });
    expect(bad.status).toBe(422);
  });
});
