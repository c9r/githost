// The Index's mirror to DB_INDEX and the feed's long-poll by bounded D1 probes (program reads.md
// decisions 2–3): ingest leaves D1 equal to the DO, D1 rebuilds from the DO, and `wait=` costs at
// most 3 D1 calls however long it waits.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { type Env, indexStub } from "../src/env";
import type { QueueBody } from "../src/events/emit";
import { INDEX_MIRROR } from "../src/events/index-do";
import * as IR from "../src/events/index-reads";

const e = env as unknown as Env;
const ix = () => indexStub(e);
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
    while (await runDurableObjectAlarm(ix() as unknown as DurableObjectStub));
    for (const t of INDEX_MIRROR) expect(await d1Rows(t), t.name).toEqual(await doRows(t));
  });

  it("remirror({ prune }) deletes from DB_INDEX what the DO doesn't have (after a recovery)", async () => {
    await seed();
    while (await runDurableObjectAlarm(ix() as unknown as DurableObjectStub));
    // As after a point-in-time recovery: the DO's newest feed row is gone, with no outbox entry.
    const gone = await runInDurableObject(ix() as unknown as DurableObjectStub, (_i, state) => {
      const seq = state.storage.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM feed").one().seq;
      state.storage.sql.exec("DELETE FROM feed WHERE seq = ?", seq);
      state.storage.sql.exec("DELETE FROM mirror_outbox");
      return seq;
    });
    expect(await e.DB_INDEX.prepare("SELECT count(*) AS n FROM feed WHERE seq = ?").bind(gone).first("n")).toBe(1);
    await ix().remirror({ prune: true });
    while (await runDurableObjectAlarm(ix() as unknown as DurableObjectStub));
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
    const res = await SELF.fetch("http://h/api/events?wait=1&after=999999999", { headers: { authorization: "Bearer test-admin" } });
    expect(res.status).toBe(200);
    await res.text();
    expect(Number(res.headers.get("x-githost-subrequests"))).toBeLessThanOrEqual(4);
    expect(res.headers.get("x-githost-bookmark")).toMatch(/index=/);
  });
});
