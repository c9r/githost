// Retention (src/retention.ts, docs/selfhost/retention.md): what githost keeps only for a while goes in
// bounded alarm pages, judged by each row's own time.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import type { Account } from "../src/accounts/account";
import {
  OUTBOX_KEEP_MS,
  PRUNE_PAGE,
  REPO_EVENTS_MAX,
  REPO_EVENTS_MS,
  pruneOutbox,
  prunedThrough,
} from "../src/events/emit";
import { CI_EVENTS_KEEP_MS, pruneCiEvents } from "../src/ci/events";

const DAY = 86_400_000;

type Ev = { seq: number; sent: number; at: number };
const rows = (sql: SqlStorage) =>
  sql.exec<Ev>("SELECT seq, sent, at FROM repo_events ORDER BY seq").toArray();

/** `n` events at `at`, sent or not, written straight into the outbox. */
function put(
  sql: SqlStorage,
  n: number,
  at: number,
  sent: 0 | 1,
  type = "push",
) {
  for (let i = 0; i < n; i++)
    sql.exec(
      "INSERT INTO repo_events (type, actor, at, payload, sent) VALUES (?, '{}', ?, '{}', ?)",
      type,
      at,
      sent,
    );
}

describe("outbox prune", () => {
  it("deletes sent events past 7 days a page at a time, never unsent ones, never the newest", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "ret/outbox")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        const old = now - OUTBOX_KEEP_MS - DAY;
        put(sql, 3, old, 0); // unsent (the queue refused them): they stay however old
        put(sql, PRUNE_PAGE + 500, old, 1);
        put(sql, 2, now - DAY, 1); // inside the window
        put(sql, 1, old, 1); // late but old: it waits behind the younger ones
        put(sql, 1, old, 1); // the newest: kept, it carries the seq
        const top = rows(sql).at(-1)!.seq;

        expect(pruneOutbox(sql, now)).toBe(now); // a full page: come back
        expect(rows(sql).filter((r) => r.sent === 1).length).toBe(500 + 4);
        // The next page stops at the first event still inside the window, and says when it's due.
        expect(pruneOutbox(sql, now)).toBe(now - DAY + OUTBOX_KEEP_MS);
        const left = rows(sql);
        expect(left.filter((r) => r.sent === 0).length).toBe(3);
        expect(left.filter((r) => r.sent === 1).map((r) => r.at)).toEqual([
          now - DAY,
          now - DAY,
          old,
          old,
        ]);
        expect(left.at(-1)!.seq).toBe(top);
        expect(prunedThrough(sql)).toBe(
          left.find((r) => r.sent === 1)!.seq - 1,
        );

        // Eight days on, everything sent goes but the newest; then nothing is due.
        expect(pruneOutbox(sql, now + 8 * DAY)).toBeUndefined();
        expect(
          rows(sql)
            .filter((r) => r.sent === 1)
            .map((r) => r.seq),
        ).toEqual([top]);
        expect(pruneOutbox(sql, now + 9 * DAY)).toBeUndefined();
      },
    );
  });

  it("a repository keeps its newest REPO_EVENTS_MAX sent events past 7 days, up to 90 (GET /repos/:o/:r/events)", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "ret/keep")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        put(sql, 4, now - REPO_EVENTS_MS - DAY, 1); // past 90 days: gone, newest or not
        put(sql, REPO_EVENTS_MAX + 5, now - OUTBOX_KEEP_MS - DAY, 1); // 8 days old: the newest 300 stay
        const top = rows(sql).at(-1)!.seq;
        expect(pruneOutbox(sql, now, REPO_EVENTS_MAX)).toBe(
          now - OUTBOX_KEEP_MS - DAY + REPO_EVENTS_MS,
        );
        const left = rows(sql);
        expect(left.length).toBe(REPO_EVENTS_MAX);
        expect(left.at(-1)!.seq).toBe(top);
        expect(prunedThrough(sql)).toBe(top - REPO_EVENTS_MAX);
      },
    );
  });

  it("the REPO_EVENTS_MAX kept are listed events: check runs and markers among them go after 7 days", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "ret/listed")),
      (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        const old = now - OUTBOX_KEEP_MS - DAY;
        // A busy CI: every push brings check runs, and a marker now and then.
        for (let i = 0; i < REPO_EVENTS_MAX + 5; i++) {
          put(sql, 1, old, 1);
          put(sql, 3, old, 1, "check_run");
          if (i % 50 === 0) put(sql, 1, old, 1, "githost.marker");
        }
        put(sql, 1, old, 1, "check_run"); // the newest: kept, it carries the seq
        const top = rows(sql).at(-1)!.seq;
        while (pruneOutbox(sql, now, REPO_EVENTS_MAX) === now);
        const left = sql
          .exec<{ seq: number; type: string }>(
            "SELECT seq, type FROM repo_events ORDER BY seq",
          )
          .toArray();
        expect(left.filter((r) => r.type === "push").length).toBe(
          REPO_EVENTS_MAX,
        );
        expect(left.filter((r) => r.type !== "push").map((r) => r.seq)).toEqual(
          [top],
        );
      },
    );
  });

  it("GET /repos/:o/:r/events reads the newest REPO_EVENTS_MAX, none past 90 days, newest first", async () => {
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "recent", writers: [] }),
    });
    expect(made.status).toBeLessThan(300);
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/recent")),
      (r: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        put(sql, 3, now - REPO_EVENTS_MS - DAY, 1);
        put(sql, REPO_EVENTS_MAX + 20, now - DAY, 1);
        const p1 = r.recentEvents(0, 100);
        expect(p1.events.length).toBe(100);
        const [newest, next] = p1.events;
        if (newest === undefined || next === undefined)
          throw new Error("fewer than 2 events on the first page");
        expect(newest.seq).toBe(p1.top!.seq);
        expect(newest.seq).toBeGreaterThan(next.seq);
        expect(r.recentEvents(REPO_EVENTS_MAX - 10, 100).events.length).toBe(
          10,
        );
        expect(r.recentEvents(REPO_EVENTS_MAX, 100).events.length).toBe(0);
        // Types the list doesn't show are left out before the limit: the newest rows here are
        // CI statuses, and a page of 2 still has 2 events.
        for (let i = 0; i < 5; i++)
          sql.exec(
            "INSERT INTO repo_events (type, actor, at, payload, sent) VALUES ('status', '{}', ?, '{}', 1)",
            now,
          );
        const shown = r.recentEvents(0, 2, ["status"]);
        expect(shown.events.map((e) => e.type)).toEqual(["push", "push"]);
        const [shownNewest] = shown.events;
        if (shownNewest === undefined) throw new Error("no event shown");
        expect(shown.top!.seq).toBe(shownNewest.seq);
        sql.exec("DELETE FROM repo_events WHERE at >= ?", now - REPO_EVENTS_MS);
        expect(r.recentEvents(0, 100)).toEqual({ top: undefined, events: [] });
      },
    );
  });

  it("runs from the Repo DO's alarm and keeps the alarm set for the next page", async () => {
    const stub = await constructed(repoStub(env, "ret/alarm"));
    const now = Date.now();
    await runInDurableObject(stub, async (_: Repo, state) => {
      const sql = state.storage.sql;
      put(sql, 10, now - REPO_EVENTS_MS - DAY, 1);
      put(sql, 1, now - DAY, 1);
      put(sql, 1, now, 1);
      await state.storage.setAlarm(now);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_: Repo, state) => {
      expect(rows(state.storage.sql).length).toBe(2);
      const due = state.storage.sql
        .exec<{ due: number }>(
          "SELECT due FROM _retention WHERE pass = 'outbox'",
        )
        .one().due;
      expect(due).toBe(now - DAY + REPO_EVENTS_MS);
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeLessThanOrEqual(due);
    });
  });

  it("runs from an organization's Account DO alarm", async () => {
    const stub = await constructed(accountStubByLogin(env, "ret-org"));
    const now = Date.now();
    await runInDurableObject(stub, async (_: Account, state) => {
      put(state.storage.sql, 5, now - OUTBOX_KEEP_MS - DAY, 1);
      put(state.storage.sql, 1, now, 1);
      await state.storage.setAlarm(now);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(
        stub,
        (_: Account, state) => rows(state.storage.sql).length,
      ),
    ).toBe(1);
  });
});

describe("CI events window", () => {
  it("keeps 90 days, and a cursor older than that gets 410", async () => {
    const stub = await constructed(repoStub(env, "ret/ci"));
    await runInDurableObject(stub, async (inst: Repo, state) => {
      // CI makes its tables on first use.
      await inst.ci("events", { repo: "ret/ci", after: 0, limit: 100 });
      const sql = state.storage.sql;
      const now = Date.now();
      const add = (at: number) =>
        sql.exec(
          "INSERT INTO ci_events (type, action, actor, at, payload) VALUES ('status', NULL, '{}', ?, '{}')",
          at,
        );
      for (let i = 0; i < 4; i++) add(now - CI_EVENTS_KEEP_MS - DAY);
      add(now - DAY);
      expect(pruneCiEvents(sql, now)).toBe(now - DAY + CI_EVENTS_KEEP_MS);
      const kept = sql
        .exec<{ seq: number }>("SELECT seq FROM ci_events")
        .toArray()
        .map((r) => r.seq);
      expect(kept.length).toBe(1);
      const [keptSeq] = kept;
      if (keptSeq === undefined) throw new Error("no ci_events row kept");
      expect(
        await inst.ci("events", { repo: "ret/ci", after: 1, limit: 100 }),
      ).toMatchObject({ $error: 410 });
      expect(
        await inst.ci("events", {
          repo: "ret/ci",
          after: keptSeq - 1,
          limit: 100,
        }),
      ).toHaveLength(1);
      expect(
        await inst.ci("events", { repo: "ret/ci", after: 0, limit: 100 }),
      ).toHaveLength(1);
    });
  });
});

describe("webhook deliveries", () => {
  it("cut stored bodies at 64 KB with a marker, and keep 30 days by delivered_at", async () => {
    const {
      MAX_STORED_BODY,
      DELIVERY_KEEP_MS,
      pruneDeliveries,
      getDelivery,
      isCut,
    } = await import("../src/hooks/store");
    const stub = await constructed(repoStub(env, "ret/hooks"));
    const now = Date.now();
    const big = JSON.stringify({ x: "y".repeat(100_000) });
    const base = {
      guid: "g",
      hook_id: 1,
      event: "push",
      action: null,
      event_seq: 999,
      redelivery: false,
      status_code: 200,
      status: "OK",
      duration: 0.1,
      attempt: 1,
    };
    const ids: number[] = [];
    for (const at of [
      now - DELIVERY_KEEP_MS - DAY,
      now - DELIVERY_KEEP_MS - DAY,
      now - DAY,
    ])
      ids.push(
        await stub.recordDelivery({
          ...base,
          delivered_at: at,
          request: { headers: {}, payload: big },
          response: { headers: {}, payload: "ok" },
        }),
      );
    await runInDurableObject(stub, async (inst: Repo, state) => {
      const sql = state.storage.sql;
      const recent = ids[2];
      if (recent === undefined)
        throw new Error("the recent delivery wasn't recorded");
      const d = getDelivery(sql, 1, recent)!;
      expect(d.request.cut).toBe(big.length);
      expect(isCut(d)).toBe(true);
      expect(d.request.payload.startsWith(big.slice(0, MAX_STORED_BODY))).toBe(
        true,
      );
      expect(
        d.request.payload.endsWith(
          `[githost: cut at 65,536 of ${big.length.toLocaleString("en-US")} characters]`,
        ),
      ).toBe(true);
      // Its event (seq 999) isn't in the outbox: a redelivery can't send the original.
      expect(inst.hookDelivery(1, recent)!.redeliverable).toBe(false);
      // recordDelivery set when the oldest is due; the pass deletes the two past 30 days.
      expect(
        sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'hook_deliveries'",
          )
          .one().due,
      ).toBeLessThanOrEqual(now - DAY);
      expect(pruneDeliveries(sql, now)).toBe(now - DAY + DELIVERY_KEEP_MS);
      expect(
        sql
          .exec<{ id: number }>("SELECT id FROM hook_deliveries ORDER BY id")
          .toArray()
          .map((r) => r.id),
      ).toEqual([ids[2]]);
    });
  });
});

describe("notification threads", () => {
  it("go 5 months after their last update, from the Inbox alarm", async () => {
    const { inboxStub } = await import("../src/events/notify");
    const { THREAD_KEEP_MS } = await import("../src/events/inbox");
    const stub = inboxStub(env, "ret-reader");
    const now = Date.now();
    const thread = (n: number, at: number) => ({
      login: "ret-reader",
      event: `e${n}`,
      at,
      reason: "mention" as const,
      repo: { id: 1, full_name: "ret/inbox", visibility: "private" as const },
      subject: { type: "Issue" as const, number: n, title: "t", url: "u" },
    });
    await stub.deliver(thread(1, now - THREAD_KEEP_MS - DAY));
    await stub.deliver(thread(2, now - THREAD_KEEP_MS - DAY));
    await stub.deliver(thread(3, now - DAY));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_o, state) => {
      expect(
        state.storage.sql
          .exec<{ k: string }>("SELECT key AS k FROM threads")
          .toArray()
          .map((r) => r.k),
      ).toEqual(["ret/inbox|Issue|3"]);
      expect(
        state.storage.sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'threads'",
          )
          .one().due,
      ).toBe(now - DAY + THREAD_KEEP_MS);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });
});

describe("personal access tokens", () => {
  it("revoked or expired ones go 90 days after they ended; live ones and sessions stay", async () => {
    const { ENDED_TOKEN_KEEP_MS } = await import("../src/accounts/account");
    const stub = await constructed(accountStubByLogin(env, "ret-tokens"));
    const now = Date.now();
    const gone = now - ENDED_TOKEN_KEEP_MS - DAY;
    await runInDurableObject(stub, async (_: Account, state) => {
      const add = (
        id: string,
        kind: string,
        expires: number | null,
        revoked: number | null,
      ) =>
        state.storage.sql.exec(
          "INSERT INTO tokens (id, kind, hash, full, expires_at, revoked_at, created_at) VALUES (?, ?, ?, 1, ?, ?, 0)",
          id,
          kind,
          id,
          expires,
          revoked,
        );
      add("revoked-old", "p", null, gone);
      add("expired-old", "p", gone, null);
      add("revoked-before-expiry", "p", now + DAY, gone); // ended when revoked
      add("revoked-recent", "p", null, now - DAY);
      add("live", "p", null, null);
      add("live-expiring", "p", now + DAY, null);
      add("session", "s", gone, null); // sessions go as new ones are made, not here
      await state.storage.setAlarm(now);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_: Account, state) => {
      const ids = state.storage.sql
        .exec<{ id: string }>("SELECT id FROM tokens ORDER BY id")
        .toArray()
        .map((r) => r.id);
      expect(ids).toEqual([
        "live",
        "live-expiring",
        "revoked-recent",
        "session",
      ]);
      expect(
        state.storage.sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'tokens'",
          )
          .one().due,
      ).toBe(now - DAY + ENDED_TOKEN_KEEP_MS);
    });
  });
});

describe("CI logs, annotations, artifacts and caches", () => {
  /** A completed check run straight into ci_checks, with a whole log and `ann` annotations. */
  function check(
    sql: SqlStorage,
    completed: number,
    o: { ann?: number; logJob?: number | null } = {},
  ) {
    const id = sql
      .exec<{ id: number }>(
        "INSERT INTO ci_checks (kind, suite_id, head_sha, name, status, conclusion, completed_at, created_at, updated_at, creator, log_job, log_stored, ann_stored) VALUES ('job', 1, ?, 'build', 'completed', 'success', ?, ?, ?, 'github-actions', ?, 1, ?) RETURNING id",
        "a".repeat(40),
        completed,
        completed,
        completed,
        o.logJob ?? null,
        o.ann ?? 0,
      )
      .one().id;
    for (let i = 0; i < (o.ann ?? 0); i++)
      sql.exec(
        "INSERT INTO ci_annotations (check_id, path, start_line, end_line, level, message) VALUES (?, 'a.ts', 1, 1, 'warning', 'm')",
        id,
      );
    return id;
  }

  it("delete a log and its annotations 90 days after completed_at, keep the run record, and say so", async () => {
    const { expireCiLogs } = await import("../src/ci/retention");
    const { logKey } = await import("../src/ci/names");
    const stub = await constructed(repoStub(env, "ret/cilogs"));
    const now = Date.now();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      await inst.ci("events", { repo: "ret/cilogs", after: 0, limit: 1 });
      const sql = state.storage.sql;
      const old = check(sql, now - 91 * DAY, { ann: 3 });
      const carried = check(sql, now - 91 * DAY, { logJob: old }); // a re-run's copy: it doesn't own the key
      const kept = check(sql, now - DAY, { ann: 1 });
      for (const id of [old, kept])
        await env.packs.put(logKey("rtest", id), "log");
      expect(await expireCiLogs(state.storage, env.packs, "rtest", now)).toBe(
        now - DAY + 90 * DAY,
      );
      expect(await env.packs.get(logKey("rtest", old))).toBeNull();
      expect(await env.packs.get(logKey("rtest", kept))).not.toBeNull();
      expect(
        sql
          .exec<{ id: number }>("SELECT check_id AS id FROM ci_annotations")
          .toArray()
          .map((r) => r.id),
      ).toEqual([kept]);
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM ci_checks WHERE expired_at IS NOT NULL",
          )
          .one().n,
      ).toBe(2);
      // What the API answers: the log has expired, and so have the 3 annotations, still counted.
      expect(
        await inst.ci("logInfo", { repo: "ret/cilogs", id: carried }),
      ).toMatchObject({ expired: true, days: 90 });
      expect(
        await inst.ci("listAnnotations", {
          repo: "ret/cilogs",
          id: old,
          limit: 10,
          offset: 0,
        }),
      ).toMatchObject({ $error: 410 });
      const run = (await inst.ci("getCheck", {
        repo: "ret/cilogs",
        id: old,
      })) as {
        conclusion: string;
        output: {
          annotations_count: number;
          annotations_expired_at: string | null;
        };
      };
      expect(run.conclusion).toBe("success");
      expect(run.output.annotations_count).toBe(3);
      expect(run.output.annotations_expired_at).not.toBeNull();
      const job = (await inst.ci("getJob", {
        repo: "ret/cilogs",
        id: old,
      })) as { log: { expired_at: string | null } };
      expect(job.log.expired_at).not.toBeNull();
    });
  });

  it("a shorter repository setting expires logs sooner, and caps new artifacts' retention", async () => {
    const { expireCiLogs } = await import("../src/ci/retention");
    const stub = await constructed(repoStub(env, "ret/cishort"));
    const now = Date.now();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      await inst.ci("events", { repo: "ret/cishort", after: 0, limit: 1 });
      const sql = state.storage.sql;
      const id = check(sql, now - 8 * DAY);
      expect(
        await inst.ci("setLogRetention", { repo: "ret/cishort", days: 91 }),
      ).toMatchObject({ $error: 422 });
      expect(
        await inst.ci("setLogRetention", { repo: "ret/cishort", days: 7 }),
      ).toEqual({ days: 7, maximum_allowed_days: 90 });
      expect(await inst.ci("logRetention", { repo: "ret/cishort" })).toEqual({
        days: 7,
        maximum_allowed_days: 90,
      });
      // Setting it makes the pass due at once.
      expect(
        sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'ci_logs'",
          )
          .one().due,
      ).toBeLessThanOrEqual(Date.now());
      await expireCiLogs(state.storage, env.packs, "rtest", now);
      expect(
        sql
          .exec<{ e: number | null }>(
            "SELECT expired_at AS e FROM ci_checks WHERE id = ?",
            id,
          )
          .one().e,
      ).toBe(now);
    });
  });

  it("delete expired and deleted artifact rows, and evicted cache rows, 90 days after they ended", async () => {
    const { pruneArtifactRows, pruneCacheRows, GONE_KEEP_MS } =
      await import("../src/ci/retention");
    const stub = await constructed(repoStub(env, "ret/ciarts"));
    const now = Date.now();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      await inst.ci("events", { repo: "ret/ciarts", after: 0, limit: 1 });
      const sql = state.storage.sql;
      const gone = now - GONE_KEEP_MS - DAY;
      const art = (
        name: string,
        status: string,
        expires: number,
        updated: number,
      ) =>
        sql.exec(
          "INSERT INTO ci_artifacts (run_id, attempt, job_id, name, size, status, created_at, updated_at, expires_at) VALUES (1, 1, 1, ?, 1, ?, 0, ?, ?)",
          name,
          status,
          updated,
          expires,
        );
      art("expired-old", "expired", gone, gone);
      art("deleted-old", "deleted", now + DAY, gone); // deleted before it would have expired: counts from the delete
      art("expired-recent", "expired", now - DAY, now - DAY);
      art("ready", "ready", gone, gone); // the watchdog expires it first; this pass leaves it
      expect(pruneArtifactRows(sql, now)).toBe(now - DAY + GONE_KEEP_MS);
      expect(
        sql
          .exec<{ name: string }>("SELECT name FROM ci_artifacts ORDER BY name")
          .toArray()
          .map((r) => r.name),
      ).toEqual(["expired-recent", "ready"]);
      const cache = (key: string, status: string, deleted: number | null) =>
        sql.exec(
          "INSERT INTO ci_caches (scope, key, version, size, status, created_at, accessed_at, deleted_at) VALUES ('refs/heads/main', ?, 'v', 1, ?, 0, 0, ?)",
          key,
          status,
          deleted,
        );
      cache("evicted-old", "deleted", gone);
      cache("evicted-recent", "deleted", now - DAY);
      cache("live", "ready", null);
      const upload = (key: string, at: number) =>
        sql.exec(
          "INSERT INTO ci_caches (scope, key, version, size, status, created_at, accessed_at) VALUES ('refs/heads/main', ?, 'v', 1, 'uploading', ?, ?)",
          key,
          at,
          at,
        );
      upload("upload-stale", now - 2 * DAY);
      upload("upload-running", now - 3600_000);
      expect(pruneCacheRows(sql, now)).toBe(now - 3600_000 + DAY);
      expect(
        sql
          .exec<{ key: string }>("SELECT key FROM ci_caches ORDER BY key")
          .toArray()
          .map((r) => r.key),
      ).toEqual(["evicted-recent", "live", "upload-running"]);
    });
  });
});

describe("check runs past 90 days", () => {
  it("move output.text and steps to R2, keep title, summary, conclusion and times, and serve them back in one GET", async () => {
    const { archiveChecks, ARCHIVE_AFTER_MS } =
      await import("../src/ci/retention");
    const { checkArchiveKey } = await import("../src/ci/names");
    const stub = await constructed(repoStub(env, "ret/ciarchive"));
    const now = Date.now();
    await runInDurableObject(stub, async (inst: Repo, state) => {
      await inst.ci("events", { repo: "ret/ciarchive", after: 0, limit: 1 });
      const sql = state.storage.sql;
      // An uninitialized test repository's CI storage key is r0 (ci/store.ts storageKeyOf).
      const k = "r0";
      const steps = JSON.stringify([
        {
          name: "build",
          status: "completed",
          conclusion: "success",
          number: 1,
        },
      ]);
      const output = JSON.stringify({
        title: "Build",
        summary: "ok",
        text: "long details",
      });
      const big = JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({
          name: `step ${i} ${"x".repeat(60)}`,
          status: "completed",
          conclusion: "success",
          number: i + 1,
        })),
      );
      const add = (
        completed: number,
        logJob: number | null = null,
        s = steps,
      ) =>
        sql
          .exec<{ id: number }>(
            "INSERT INTO ci_checks (kind, suite_id, head_sha, name, status, conclusion, steps, output, completed_at, created_at, updated_at, creator, log_job) VALUES ('job', 1, ?, 'build', 'completed', 'success', ?, ?, ?, ?, ?, 'github-actions', ?) RETURNING id",
            "b".repeat(40),
            s,
            output,
            completed,
            completed,
            completed,
            logJob,
          )
          .one().id;
      const old = add(now - ARCHIVE_AFTER_MS - DAY);
      const carried = add(now - ARCHIVE_AFTER_MS - DAY, old);
      const huge = add(now - ARCHIVE_AFTER_MS - DAY, null, big);
      const young = add(now - DAY);
      expect(await archiveChecks(state.storage, env.packs, k, now)).toBe(
        now - DAY + ARCHIVE_AFTER_MS,
      );
      // Ordinary steps stay in the row (lists read them); only output.text moves. Steps over 8 KB move too.
      expect(
        await (await env.packs.get(checkArchiveKey(k, old)))!.json(),
      ).toEqual({ text: "long details", steps: null });
      expect(
        await (await env.packs.get(checkArchiveKey(k, huge)))!.json(),
      ).toEqual({ text: "long details", steps: JSON.parse(big) as unknown });
      expect(
        sql
          .exec<{ s: string | null }>(
            "SELECT steps AS s FROM ci_checks WHERE id = ?",
            huge,
          )
          .one().s,
      ).toBeNull();
      expect(await env.packs.get(checkArchiveKey(k, carried))).toBeNull(); // reads the job it copies
      const row = sql
        .exec<{
          steps: string | null;
          output: string;
          archived_at: number | null;
        }>("SELECT steps, output, archived_at FROM ci_checks WHERE id = ?", old)
        .one();
      expect(row).toEqual({
        steps,
        output: JSON.stringify({ title: "Build", summary: "ok" }),
        archived_at: now,
      });
      expect(
        sql
          .exec<{ a: number | null }>(
            "SELECT archived_at AS a FROM ci_checks WHERE id = ?",
            young,
          )
          .one().a,
      ).toBeNull();
      for (const id of [old, carried]) {
        const job = (await inst.ci("getJob", {
          repo: "ret/ciarchive",
          id,
        })) as { steps: { name: string }[]; archived_at: string | null };
        expect(job.steps.map((s) => s.name)).toEqual(["build"]);
        expect(job.archived_at).not.toBeNull();
      }
      expect(
        (
          (await inst.ci("getJob", { repo: "ret/ciarchive", id: huge })) as {
            steps: unknown[];
          }
        ).steps,
      ).toHaveLength(100);
      const run = (await inst.ci("getCheck", {
        repo: "ret/ciarchive",
        id: old,
      })) as {
        conclusion: string;
        output: { title: string; summary: string; text: string };
      };
      expect(run).toMatchObject({
        conclusion: "success",
        output: { title: "Build", summary: "ok", text: "long details" },
      });
    });
  });
});

describe("storage size warning", () => {
  it("past the threshold warns at most once a day, naming the largest tables by rows", async () => {
    const { warnIfLarge, SIZE_WARN_BYTES } =
      await import("../src/storagewatch");
    expect(SIZE_WARN_BYTES).toBe(2 * 1024 ** 3);
    await runInDurableObject(
      await constructed(repoStub(env, "ret/size")),
      async (_: Repo, state) => {
        const sql = state.storage.sql;
        // More events than the DO has migration rows (_migrations grows a row per migration).
        put(sql, 500, Date.now(), 1);
        const now = Date.now();
        // A small repository is under 2 GB: nothing.
        expect(
          await warnIfLarge(state.storage, "Repo DO ret/size", now),
        ).toBeNull();
        // With the threshold at 1 byte: one warning, naming repo_events first.
        const msg = await warnIfLarge(
          state.storage,
          "Repo DO ret/size",
          now,
          1,
        );
        expect(msg).toMatch(
          /^storage: Repo DO ret\/size holds \d+\.\d\d GB of SQLite \(warning at 2 GB; the cap is 10 GB; see docs\/selfhost\/retention.md\)\. Largest tables by row count: repo_events ≈500/,
        );
        expect(
          await warnIfLarge(
            state.storage,
            "Repo DO ret/size",
            now + DAY - 1,
            1,
          ),
        ).toBeNull();
        expect(
          await warnIfLarge(state.storage, "Repo DO ret/size", now + DAY, 1),
        ).not.toBeNull();
      },
    );
  });
});
