// Push devices and mutes through the API (api/v3-push.ts, api/v3-mutes.ts), as a person.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Inbox } from "../src/events/inbox";
import { queuePushes, drainPushes, type Settled } from "../src/events/channels";
import { isMuted, MAX_MUTES } from "../src/events/mutes";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const APP_KEY = (JSON.parse(env.VAPID_KEYS ?? "{}") as { publicKey: string })
  .publicKey;

async function person(name: string): Promise<Record<string, string>> {
  const r = await SELF.fetch("http://h/api/principals", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ name, kind: "user" }),
  });
  expect(r.status).toBe(201);
  const { token } = await r.json<{ token: string }>();
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

const call = (
  as: Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
) =>
  SELF.fetch(`http://h/api/v3${path}`, {
    method,
    headers: as,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

async function subscription() {
  const r = await fetch("https://push.test/subscribe", {
    method: "POST",
    body: JSON.stringify({ applicationServerKey: APP_KEY }),
  });
  return r.json<{ endpoint: string; keys: { p256dh: string; auth: string } }>();
}

const inbox = (login: string) => env.INBOX.get(env.INBOX.idFromName(login));

describe("push devices API", () => {
  it("subscribe, list (no endpoint or keys), rename and quiet hours, test, remove", async () => {
    const as = await person("pa-ana");
    const info = await (
      await call(as, "GET", "/user/push")
    ).json<{ enabled: boolean; application_server_key: string }>();
    expect(info).toMatchObject({
      enabled: true,
      application_server_key: APP_KEY,
    });
    const sub = await subscription();
    const made = await call(as, "POST", "/user/push/devices", {
      subscription: sub,
      name: "Ana's iPhone",
    });
    expect(made.status).toBe(201);
    const d = await made.json<{
      id: string;
      push_service: string;
      quiet_hours: unknown;
    }>();
    expect(d).toMatchObject({ push_service: "push.test", quiet_hours: null });
    const listed = await (await call(as, "GET", "/user/push/devices")).text();
    expect(listed).not.toContain(sub.keys.auth);
    expect(listed).not.toContain(sub.endpoint);
    // The same browser again is the same device.
    await call(as, "POST", "/user/push/devices", {
      subscription: sub,
      name: "Ana's iPhone",
    });
    expect(
      await (await call(as, "GET", "/user/push/devices")).json<unknown[]>(),
    ).toHaveLength(1);
    const q = await call(as, "PATCH", `/user/push/devices/${d.id}`, {
      name: "Phone",
      quiet_hours: { start: "22:00", end: "07:00", time_zone: "Europe/Berlin" },
    });
    expect(await q.json()).toMatchObject({
      name: "Phone",
      quiet_hours: { start: "22:00", end: "07:00", time_zone: "Europe/Berlin" },
    });
    expect(
      (
        await call(as, "PATCH", `/user/push/devices/${d.id}`, {
          quiet_hours: { start: "25:00", end: "07:00", time_zone: "UTC" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(as, "PATCH", `/user/push/devices/${d.id}`, {
          quiet_hours: {
            start: "22:00",
            end: "07:00",
            time_zone: "Mars/Olympus",
          },
        })
      ).status,
    ).toBe(422);
    const t = await call(as, "POST", `/user/push/devices/${d.id}/test`);
    expect(t.status).toBe(202);
    expect(
      (await call(as, "DELETE", `/user/push/devices/${d.id}`)).status,
    ).toBe(204);
    expect(
      (await call(as, "DELETE", `/user/push/devices/${d.id}`)).status,
    ).toBe(404);
  });

  it("refuses a subscription at a host that isn't a push service", async () => {
    const as = await person("pa-bo");
    const sub = await subscription();
    for (const endpoint of [
      "https://evil.example/push",
      "http://push.test/x",
      "https://user:pw@fcm.googleapis.com/x",
    ]) {
      const r = await call(as, "POST", "/user/push/devices", {
        subscription: { ...sub, endpoint },
        name: "x",
      });
      expect(r.status, endpoint).toBe(422);
    }
  });

  it("a renewed subscription keeps its device's name and quiet hours", async () => {
    const as = await person("pa-cy");
    const old = await subscription();
    await call(as, "POST", "/user/push/devices", {
      subscription: old,
      name: "Cy's Pixel",
      quiet_hours: { start: "23:00", end: "06:00", time_zone: "UTC" },
    });
    const fresh = await subscription();
    const r = await call(as, "POST", "/user/push/devices", {
      subscription: fresh,
      renews: old.endpoint,
    });
    expect(await r.json()).toMatchObject({
      name: "Cy's Pixel",
      quiet_hours: { start: "23:00" },
    });
    expect(
      await (await call(as, "GET", "/user/push/devices")).json<unknown[]>(),
    ).toHaveLength(1);
  });
});

describe("mutes", () => {
  function settled(thread: number, key: string): Settled {
    return {
      thread,
      key,
      repo: { id: 9, full_name: "acme/hush", visibility: "private" },
      subject: {
        type: "Issue",
        number: 1,
        title: "t",
        url: "/acme/hush/issues/1",
      },
      reason: "comment",
      change: {
        by: ["bo"],
        items: [{ kind: "comments", count: 1 }],
        text: "1 comment by bo",
      },
      actor: undefined,
      at: Date.now(),
    };
  }

  it("muting a subject or a repository drops what's queued and stops what comes after; unmuting lists and lifts", async () => {
    const as = await person("pa-dee");
    await call(as, "POST", "/user/push/devices", {
      subscription: await subscription(),
      name: "Phone",
    });
    const [t1, t2] = await runInDurableObject(
      inbox("pa-dee"),
      (_: Inbox, state) => {
        const mk = (n: number) =>
          state.storage.sql
            .exec<{ id: number }>(
              `INSERT INTO threads (key, repo_name, repo, subject, reason, unread, done, updated_at)
             VALUES (?, 'acme/hush', '{}', ?, 'comment', 1, 0, ?) RETURNING id`,
              `acme/hush|Issue|${n}`,
              JSON.stringify({
                type: "Issue",
                number: n,
                title: `Hush ${n}`,
                url: `/acme/hush/issues/${n}`,
              }),
              Date.now(),
            )
            .one().id;
        const ids = [mk(1), mk(2)];
        queuePushes(
          state.storage.sql,
          ids.map((id, i) => settled(id, `acme/hush|Issue|${i + 1}`)),
          Date.now(),
        );
        return ids;
      },
    );
    const queued = () =>
      runInDurableObject(inbox("pa-dee"), (_: Inbox, state) =>
        state.storage.sql
          .exec<{ key: string }>("SELECT key FROM push_queue ORDER BY key")
          .toArray()
          .map((r) => r.key),
      );
    expect(await queued()).toEqual(["acme/hush|Issue|1", "acme/hush|Issue|2"]);

    // A subject.
    const m = await call(
      as,
      "PUT",
      `/notifications/threads/${t1}/subscription`,
      { ignored: true },
    );
    expect(await m.json()).toMatchObject({ subscribed: false, ignored: true });
    expect(await queued()).toEqual(["acme/hush|Issue|2"]);
    expect(
      await (
        await call(as, "GET", `/notifications/threads/${t1}/subscription`)
      ).json(),
    ).toMatchObject({ ignored: true });
    expect(
      await (
        await call(as, "GET", `/notifications/threads/${t2}/subscription`)
      ).json(),
    ).toMatchObject({ ignored: false });
    expect(
      (await call(as, "GET", "/notifications/threads/999999/subscription"))
        .status,
    ).toBe(404);

    // The whole repository: its queued push goes, and nothing of it is sent after.
    await runInDurableObject(inbox("pa-dee"), (_: Inbox, state) => {
      state.storage.sql.exec(
        "INSERT INTO mutes (kind, target, repo_name, label, created_at) VALUES ('repo', 'acme/hush', 'acme/hush', 'acme/hush', ?)",
        Date.now(),
      );
      expect(isMuted(state.storage.sql, "acme/hush|Issue|7", "acme/hush")).toBe(
        true,
      );
      expect(
        isMuted(state.storage.sql, "acme/other|Issue|7", "acme/other"),
      ).toBe(false);
      // Queued after the mute by a path that didn't check it: the drain drops it unsent.
      queuePushes(
        state.storage.sql,
        [settled(t2 ?? 0, "acme/hush|Issue|2")],
        Date.now(),
      );
    });
    const sent = await runInDurableObject(
      inbox("pa-dee"),
      async (_: Inbox, state) => {
        let n = 0;
        await drainPushes(state.storage.sql, env, Date.now(), async () => {
          n++;
          return { kind: "sent" };
        });
        return n;
      },
    );
    expect(sent).toBe(0);
    expect(await queued()).toEqual([]);

    const listed = await (
      await call(as, "GET", "/user/mutes")
    ).json<{ kind: string; target: string; label: string }[]>();
    expect(
      listed
        .map((x) => `${x.kind} ${x.target} ${x.label}`)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["repo acme/hush acme/hush", "thread acme/hush|Issue|1 Hush 1"]);
    expect(
      (
        await call(
          as,
          "DELETE",
          `/user/mutes?${new URLSearchParams({ kind: "thread", target: "acme/hush|Issue|1" }).toString()}`,
        )
      ).status,
    ).toBe(204);
    expect(
      (await call(as, "DELETE", `/notifications/threads/${t1}/subscription`))
        .status,
    ).toBe(204);
    expect(
      await (await call(as, "GET", "/user/mutes")).json<unknown[]>(),
    ).toHaveLength(1);
  });

  it("at most MAX_MUTES at write; GET /user/mutes pages them with their total", async () => {
    const as = await person("pa-max");
    for (const name of ["pa-max-a", "pa-max-b"]) {
      const made = await SELF.fetch("http://h/acceptance/repos", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ name, writers: [], readers: ["pa-max"] }),
      });
      expect(made.status).toBe(201);
    }
    // One short of the cap, written straight to the Inbox DO.
    await runInDurableObject(inbox("pa-max"), (_: Inbox, state) => {
      for (let i = 0; i < MAX_MUTES - 1; i++)
        state.storage.sql.exec(
          "INSERT INTO mutes (kind, target, repo_name, label, created_at) VALUES ('thread', ?, 'acme/many', ?, ?)",
          `acme/many|Issue|${i}`,
          `Many ${i}`,
          i + 1,
        );
    });
    const put = (repo: string) =>
      call(as, "PUT", `/repos/acceptance/${repo}/subscription`, {
        ignored: true,
      });
    // The last one fits; a new one past it is refused, saying why; muting again is still fine.
    expect((await put("pa-max-a")).status).toBe(200);
    const refused = await put("pa-max-b");
    expect(refused.status).toBe(422);
    expect((await refused.json<{ message: string }>()).message).toContain(
      `at most ${MAX_MUTES} mutes`,
    );
    expect((await put("pa-max-a")).status).toBe(200);

    // Pages of 100, newest first, with the true total and GitHub's Link.
    const first = await call(as, "GET", "/user/mutes?per_page=100");
    const items = await first.json<{ target: string }[]>();
    expect(items).toHaveLength(100);
    expect(items[0]?.target).toBe("acceptance/pa-max-a");
    expect(first.headers.get("x-total-count")).toBe(String(MAX_MUTES));
    expect(first.headers.get("link")).toContain('rel="last"');
    const last = await call(as, "GET", "/user/mutes?per_page=100&page=10");
    expect(await last.json<unknown[]>()).toHaveLength(100);
    expect(last.headers.get("link")).not.toContain('rel="next"');
    const past = await call(as, "GET", "/user/mutes?per_page=100&page=11");
    expect(await past.json<unknown[]>()).toHaveLength(0);
    // Unmuting one makes room for the refused one.
    expect(
      (
        await call(
          as,
          "DELETE",
          `/user/mutes?${new URLSearchParams({ kind: "thread", target: "acme/many|Issue|0" }).toString()}`,
        )
      ).status,
    ).toBe(204);
    expect((await put("pa-max-b")).status).toBe(200);
  });

  it("a repository's subscription, in GitHub's shape", async () => {
    const as = await person("pa-eve");
    const made = await SELF.fetch("http://h/acceptance/repos", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({
        name: "pa-hush",
        writers: [],
        readers: ["pa-eve"],
      }),
    });
    expect(made.status).toBe(201);
    const path = "/repos/acceptance/pa-hush/subscription";
    expect((await call(as, "GET", path)).status).toBe(404);
    expect(
      await (await call(as, "PUT", path, { ignored: true })).json(),
    ).toMatchObject({ subscribed: false, ignored: true });
    expect(await (await call(as, "GET", path)).json()).toMatchObject({
      ignored: true,
    });
    expect((await call(as, "DELETE", path)).status).toBe(204);
    expect((await call(as, "GET", path)).status).toBe(404);
  });
});

describe("presence", () => {
  it("reading an issue's page tells the reader's Inbox, once, that it's on screen", async () => {
    const as = await person("pa-iris");
    const made = await call(as, "POST", "/user/repos", { name: "seen" });
    expect(made.status, await made.clone().text()).toBe(201);
    expect(
      (
        await call(as, "POST", "/repos/pa-iris/seen/issues", {
          title: "Look here",
        })
      ).status,
    ).toBe(201);
    const r = await call(as, "GET", "/repos/pa-iris/seen/issues/1/page");
    expect(r.status).toBe(200);
    const rows = await runInDurableObject(inbox("pa-iris"), (_: Inbox, state) =>
      state.storage.sql
        .exec<{ key: string; until: number }>(
          "SELECT key, until FROM viewing ORDER BY key",
        )
        .toArray(),
    );
    expect(rows.map((x) => x.key)).toEqual(["pa-iris/seen|issue|1"]);
    expect(rows.every((x) => x.until > Date.now())).toBe(true);
  });
});

describe("notification stats", () => {
  it("pushes sent are counted by the hour; a site admin reads them, nobody else", async () => {
    const as = await person("pa-noor");
    const sub = await subscription();
    expect(
      (
        await call(as, "POST", "/user/push/devices", {
          subscription: sub,
          name: "Phone",
        })
      ).status,
    ).toBe(201);
    const sent: string[] = [];
    await runInDurableObject(inbox("pa-noor"), async (_: Inbox, state) => {
      const now = Date.now();
      const s = (n: number): Settled => ({
        thread: 0,
        key: `acme/atlas|Issue|${String(n)}`,
        repo: { id: 1, full_name: "acme/atlas", visibility: "private" },
        subject: {
          type: "Issue",
          number: n,
          title: `Subject ${String(n)}`,
          url: `/acme/atlas/issues/${String(n)}`,
        },
        reason: "mention",
        change: {
          by: ["ana"],
          items: [{ kind: "comments", count: 1 }],
          text: "1 comment by ana",
        },
        actor: { login: "ana", type: "User" },
        at: now,
      });
      // One subject: one push of one line. Then five at once: one summary of five lines.
      queuePushes(state.storage.sql, [s(1)], now);
      await drainPushes(state.storage.sql, env, now, (_e, _d, p) => {
        sent.push(p.title);
        return Promise.resolve({ kind: "sent" });
      });
      queuePushes(state.storage.sql, [2, 3, 4, 5, 6].map(s), now);
      await drainPushes(state.storage.sql, env, now, (_e, _d, p) => {
        sent.push(p.title);
        return Promise.resolve({ kind: "sent" });
      });
    });
    expect(sent).toHaveLength(2);
    const path = "/admin/users/pa-noor/notification-stats?hours=2";
    expect((await call(as, "GET", path)).status).toBe(403);
    const r = await call(ADMIN, "GET", path);
    expect(r.status).toBe(200);
    const body = await r.json<{
      login: string;
      hours: {
        hour: string;
        deliveries: Record<string, number>;
        lines: Record<string, number>;
        nil: number;
        fold: number;
      }[];
    }>();
    expect(body.login).toBe("pa-noor");
    expect(body.hours).toHaveLength(1);
    expect(body.hours[0]).toMatchObject({
      deliveries: { push: 2 },
      lines: { push: 6 },
      nil: 0,
      fold: 0,
    });
    expect(
      (
        await call(
          ADMIN,
          "GET",
          "/admin/users/pa-noor/notification-stats?hours=0",
        )
      ).status,
    ).toBe(422);
  });
});
