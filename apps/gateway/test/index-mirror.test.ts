// The Index's mirror to DB_INDEX and the feed's long-poll by bounded D1 probes (program reads.md
// decisions 2–3): ingest leaves D1 equal to the DO, D1 rebuilds from the DO, and `wait=` costs at
// most 3 D1 calls however long it waits.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { type Env, indexStub } from "../src/env";
import type { QueueBody } from "../src/events/emit";
import { FEED_LIST, INDEX_MIRROR, slimData } from "../src/events/index-do";
import * as IR from "../src/events/index-reads";

const e = env as unknown as Env;
const ix = () => indexStub(e);

/** Runs the Index's alarm until its mirror outbox is empty. The alarm stays set afterwards
 * (retention's next pass is always due some day), so "until no alarm ran" would never end. */
async function settle() {
  for (let i = 0; i < 100; i++) {
    { const s = await ix().mirrorStatus(); if (s.pending === 0 && !s.pruning) return; }
    await runDurableObjectAlarm(ix() as unknown as DurableObjectStub);
  }
  throw new Error("the Index mirror never drained");
}
const ev = (seq: number, type: string, action: string | null, payload: Record<string, unknown>) =>
  ({ seq, id: `31:${seq}`, repo: { id: 31, full_name: "mx/feed", visibility: "private" }, type, action, actor: { id: 5, login: "mo", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
const orgEv = (seq: number, type: string, action: string, payload: Record<string, unknown>) =>
  ({ seq, id: `org:32:${seq}`, repo: null, organization: { id: 32, login: "mx" }, type, action, actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
const push = (seq: number) => ev(seq, "push", null, { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), default_branch: "main" });

const order = (t: (typeof INDEX_MIRROR)[number]) => t.key.join(", ");
const d1Rows = async (t: (typeof INDEX_MIRROR)[number]) => (await e.DB_INDEX.prepare(`SELECT ${t.cols.join(", ")} FROM ${t.name} ORDER BY ${order(t)}`).all()).results;
const doRows = (t: (typeof INDEX_MIRROR)[number]) =>
  runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => state.storage.sql.exec(`SELECT ${t.cols.join(", ")} FROM ${t.name} ORDER BY ${order(t)}`).toArray());

async function seed() {
  await ix().ingest([
    orgEv(1, "account", "created", { account: { id: 32, login: "mx", type: "Organization" }, site_admin: false }),
    orgEv(2, "organization", "member_added", { membership: { user: { login: "mo" }, role: "admin", state: "active" } }),
    orgEv(3, "team", "created", { team: { id: 4, slug: "core" } }),
    orgEv(4, "membership", "added", { scope: "team", team: { id: 4 }, member: { login: "tia" } }),
    ev(1, "repository", "created", { collaborators: [{ login: "mo", role: "admin", refs: null }] }),
    ev(2, "member", "added", { member: { login: "rob" }, role: "read" }),
    ev(3, "team", "added_to_repository", { team: { id: 4, permission: "push" } }),
    push(4),
    { type: "githost.state", v: 1, repo: { id: 31, full_name: "mx/feed", visibility: "private" }, summary: { head: "main", refs: 1, updatedAt: 1, lastPush: null, openReviews: 1 }, reviews: [{ kind: "pull", id: 1, state: "open", updated_at: 1, data: { title: "t" } }] } as unknown as QueueBody,
  ]);
}

describe("Index → DB_INDEX", () => {
  it("ingest leaves D1 equal to the DO, table by table, and reads see it at once", async () => {
    const r = await ix().ingest([]);
    expect(r.added).toBe(0);
    await seed();
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
    expect((await IR.repoPage(e, { name: "tia", admin: false }, "", 10)).map((x) => [x.name, x.role])).toEqual([["mx/feed", "writer"]]);
    expect((await IR.events(e, { name: "rob", admin: false }, { after: 0, limit: 10 })).events.map((x) => x.type)).toEqual(["team", "ref.updated"]);
  });

  it("remirror rebuilds a wiped DB_INDEX from the DO", async () => {
    await seed();
    for (const t of INDEX_MIRROR) await e.DB_INDEX.prepare(`DELETE FROM ${t.name}`).run();
    expect(await IR.repoPage(e, { name: "mo", admin: false }, "", 10)).toEqual([]);
    expect((await ix().remirror()).queued).toBeGreaterThan(0);
    await settle();
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
  });

  it("remirror({ prune }) deletes from DB_INDEX what the DO doesn't have (after a recovery)", async () => {
    await seed();
    await settle();
    // As after a point-in-time recovery: the DO's newest feed row is gone, with no outbox entry.
    const gone = await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => {
      const seq = state.storage.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM feed").one().seq;
      state.storage.sql.exec("DELETE FROM feed WHERE seq = ?", seq);
      state.storage.sql.exec("DELETE FROM mirror_outbox");
      return seq;
    });
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM feed WHERE seq = ?").bind(gone).first("n")).toBe(1);
    await ix().remirror({ prune: true });
    await settle();
    expect(await ix().mirrorStatus()).toMatchObject({ pending: 0, pruning: false });
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM feed WHERE seq = ?").bind(gone).first("n")).toBe(0);
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
  });
});

describe("/api/events?wait= by bounded probes", () => {
  it("waits with at most 3 D1 calls, and answers as soon as an event lands", async () => {
    await seed();
    const b = new Budget(16, true);
    const be = budgeted(e, b, { DB_INDEX: "d1" });
    const head = (await IR.events(e, { name: "mo", admin: false }, { after: 0, limit: 100 })).cursor;
    const t0 = Date.now();
    const idle = await IR.events(be, { name: "mo", admin: false }, { after: Number(head), limit: 10, wait: 1.5 });
    expect(idle.events).toEqual([]);
    expect(b.used).toBe(3);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    // An event during the wait: the next probe returns it.
    const b2 = new Budget(16, true);
    const waiting = IR.events(budgeted(e, b2, { DB_INDEX: "d1" }), { name: "mo", admin: false }, { after: Number(head), limit: 10, wait: 3 });
    await new Promise((r) => setTimeout(r, 200));
    await ix().ingest([push(5)]);
    const got = await waiting;
    expect(got.events.map((x) => x.type)).toEqual(["ref.updated"]);
    expect(b2.used).toBeLessThanOrEqual(3);
  });

  it("the route costs 1 + at most 3 subrequests, carried in its header", async () => {
    // The feed is the caller's tenant's (src/tenant.ts): start from its head, as a client does.
    const auth = { authorization: "Bearer test-admin" };
    const head = (await (await SELF.fetch("http://h/api/events?limit=1", { headers: auth })).json()) as { cursor: string };
    const res = await SELF.fetch(`http://h/api/events?wait=1&after=${head.cursor}`, { headers: auth });
    expect(res.status).toBe(200);
    await res.text();
    expect(Number(res.headers.get("x-githost-subrequests"))).toBeLessThanOrEqual(4);
  });
});

describe("Index retention (docs/RETENTION.md)", () => {
  const DAY = 86_400_000;
  const old = () => Date.now() - 91 * DAY;
  /** Make every retention pass due, run the alarm, and let the mirror catch up. */
  const prune = async () => {
    await runInDurableObject(ix() as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec("UPDATE _retention SET due = 0");
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(ix() as unknown as DurableObjectStub);
    await settle();
  };

  it("the feed keeps 90 days: older rows leave the DO and DB_INDEX, and a cursor older than the window gets CursorGone", async () => {
    await seed();
    const [first, second] = await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => {
      const seqs = state.storage.sql.exec<{ seq: number }>("SELECT seq FROM feed ORDER BY seq LIMIT 2").toArray().map((r) => r.seq);
      state.storage.sql.exec("UPDATE feed SET at = ? WHERE seq <= ?", old(), seqs[1]);
      return seqs;
    });
    await settle();
    await prune();
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM feed WHERE seq <= ?").bind(second).first("n")).toBe(0);
    expect(await e.DB_INDEX.prepare("SELECT through FROM feed_window WHERE id = 1").first("through")).toBe(second);
    // A reader who saw `first` has missed `second`: told so. One who saw `second` hasn't.
    await expect(IR.events(e, { name: "mo", admin: false }, { after: first, limit: 10 })).rejects.toBeInstanceOf(IR.CursorGone);
    await expect(IR.events(e, { name: "mo", admin: false }, { after: second, limit: 10 })).resolves.toBeTruthy();
    await expect(IR.events(e, { name: "mo", admin: false }, { after: 0, limit: 10 })).resolves.toBeTruthy();
  });

  it("the window reaches DB_INDEX before the deletes it covers (outbox order)", async () => {
    await seed();
    await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => state.storage.sql.exec("UPDATE feed SET at = ?", old()));
    await settle();
    const order = await runInDurableObject(ix() as unknown as DurableObjectStub, async (i, state) => {
      state.storage.sql.exec("UPDATE _retention SET due = 0 WHERE pass = 'feed'");
      // The pass alone, without the drain that follows in the alarm.
      (i as unknown as { pruneFeed(now: number): number | null }).pruneFeed(Date.now());
      return state.storage.sql.exec<{ tbl: string }>("SELECT tbl FROM mirror_outbox ORDER BY n").toArray().map((r) => r.tbl);
    });
    expect(order[0]).toBe("feed_window");
    expect(order.slice(1).every((t) => t === "feed")).toBe(true);
    expect(order.length).toBeGreaterThan(1);
  });

  it("review_index drops pull requests closed or merged more than 90 days ago, never open ones", async () => {
    await seed();
    await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => {
      state.storage.sql.exec("UPDATE review_index SET updated_at = ?", old());
    });
    await settle();
    await prune();
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM review_index WHERE repo = 'mx/feed'").first("n")).toBe(1);
    await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => {
      state.storage.sql.exec("UPDATE review_index SET state = 'closed', updated_at = ?", old());
    });
    await settle();
    await prune();
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM review_index WHERE repo = 'mx/feed'").first("n")).toBe(0);
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
  });

  it("logs once a day when DB_INDEX passes 2 GB", async () => {
    await runInDurableObject(ix() as unknown as DurableObjectStub, (i) => {
      const m = (i as unknown as { mirror: { d1Bytes: number | null; d1SizeCheck(l: string, now?: number): string | null } }).mirror;
      m.d1Bytes = 2 * 1024 ** 3 + 1;
      const now = Date.now();
      expect(m.d1SizeCheck("DB_INDEX", now)).toMatch(/DB_INDEX's D1 copy holds 2147483649 bytes/);
      expect(m.d1SizeCheck("DB_INDEX", now + 1000)).toBeNull();
      expect(m.d1SizeCheck("DB_INDEX", now + DAY + 1)).not.toBeNull();
      m.d1Bytes = 1024;
      expect(m.d1SizeCheck("DB_INDEX", now + 3 * DAY)).toBeNull();
    });
  });
});

describe("slimData: a feed row says who did what, where", () => {
  it("keeps identity fields in their own order, one level of objects down, the ends of lists, and notify's subject", () => {
    const hop = (n: number) => ({ from: { login: `a${n}`, id: n, bio: "x" }, to: { login: `b${n}` }, note: "long note", at: 1000 + n });
    const slim = slimData({
      action: "decided",
      body: "z".repeat(1000),
      on_behalf_of: { login: "ana", id: 7 },
      chain: Array.from({ length: 8 }, (_, i) => hop(i)),
      sessions: ["s1", "s2", "s3", "s4", "s5", "s6", "s7"],
      pull_request: { number: 3, title: "t", body: "b", user: { login: "u", id: 1, type: "User", avatar_url: "…" }, head: { ref: "f", sha: "a".repeat(40), repo: { full_name: "o/r" } } },
      workflow_run: { id: 9, head_branch: "main", head_sha: "c".repeat(40), status: "completed", conclusion: "success", jobs_url: "x" },
      notify: { participants: Array.from({ length: 30 }, (_, i) => ({ login: `p${i}`, reason: "mention", extra: 1 })), subject: { type: "PullRequest", number: 3, title: "t", url: "u" } },
    });
    expect(JSON.stringify(slim.on_behalf_of)).toBe(JSON.stringify({ login: "ana", id: 7 }));
    expect((slim.body as string).length).toBe(280);
    expect(slim.chain).toHaveLength(FEED_LIST);
    expect((slim.chain as unknown[])[0]).toEqual({ from: { login: "a0", id: 0 }, to: { login: "b0" }, at: 1000 });
    expect((slim.chain as { at: number }[]).at(-1)!.at).toBe(1007);
    expect(slim.sessions).toEqual(["s1", "s2", "s3", "s4", "s7"]);
    // A commit and a branch are named by `sha` and `ref`; what's deeper (head.repo) is the repository's.
    expect(slim.pull_request).toEqual({ number: 3, title: "t", user: { login: "u", id: 1, type: "User" }, head: { ref: "f", sha: "a".repeat(40) } });
    expect(slim.workflow_run).toEqual({ id: 9, head_branch: "main", head_sha: "c".repeat(40), status: "completed", conclusion: "success" });
    const n = slim.notify as { participants: unknown[]; subject: unknown };
    expect(n.participants).toHaveLength(20);
    expect(n.participants[0]).toEqual({ login: "p0", reason: "mention" });
    expect(n.subject).toEqual({ type: "PullRequest", number: 3, title: "t", url: "u" });
  });
});
