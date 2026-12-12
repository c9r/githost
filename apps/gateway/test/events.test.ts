// Events, queues, webhooks and notifications (MODEL.md §5) in the Workers runtime.
import { SELF, createExecutionContext, createMessageBatch, env, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { indexStub, repoStub } from "../src/env";
import * as IR from "../src/events/index-reads";
import type { Env } from "../src/env";
import type { QueueBody, RepoEvent } from "../src/events/emit";
import { fitting, ROUTES, router } from "../src/events/queue";
import { notifyConsumer } from "../src/events/notify";
import { MAX_TEAM_MENTIONS, mentions, teamMentions } from "../src/issues/store";
import { backoff, DEFAULT_BACKOFF, deliveryConsumer, sign } from "../src/hooks/deliver";
import { hookTargetRefusal } from "../src/hooks/target";
import type { DeliveryMessage } from "../src/hooks/store";

const ADMIN = { authorization: "Bearer test-admin" };
const A = "a".repeat(40);
const B = "b".repeat(40);

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = ADMIN) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

/**
 * Poll until `ok`, up to UNTIL_MS: queue hops (router → index or notify → inbox) run on the
 * runtime's own schedule, slower under a loaded shared gate. A test that polls sets its own
 * timeout above UNTIL_MS times its polls, so a slow hop waits instead of failing at vitest's 5 s.
 */
const UNTIL_MS = 20_000;
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, what = "condition"): Promise<T> {
  const end = Date.now() + UNTIL_MS;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`${what}: not reached after ${UNTIL_MS} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function principal(name: string) {
  const r = await call("POST", "/api/principals", { name, kind: "agent" });
  expect(r.status).toBe(201);
  return { name, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** A fake queue message that records what the consumer did with it. */
function fakeMessage<T>(body: T, attempts = 1) {
  const m = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts,
    acked: false,
    retried: null as null | { delaySeconds?: number },
    ack() {
      m.acked = true;
    },
    retry(o?: { delaySeconds?: number }) {
      m.retried = o ?? {};
    },
  };
  return m;
}

/** A directory that knows no one (D1's withSession → batch). */
const NO_DIRECTORY = { withSession: () => ({ prepare: () => ({ bind: () => ({}) }), batch: async () => [{ results: [] }, { results: [] }] }) };

const fakeBatch = <T>(queue: string, messages: ReturnType<typeof fakeMessage<T>>[]) =>
  ({ queue, messages, ackAll() {}, retryAll() {} }) as unknown as MessageBatch<T> & { messages: typeof messages };

describe("webhook signatures", () => {
  it("matches GitHub's documented X-Hub-Signature-256 example", async () => {
    // docs.github.com, "Validating webhook deliveries": test values.
    expect(await sign("It's a Secret to Everybody", "Hello, World!")).toBe(
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
  });
  it("backs off 1 m, 5 m, 30 m, 2 h, 6 h unless HOOK_BACKOFF says otherwise", () => {
    expect(backoff({} as Env)).toEqual(DEFAULT_BACKOFF);
    expect(DEFAULT_BACKOFF).toEqual([60, 300, 1800, 7200, 21600]);
    expect(backoff({ HOOK_BACKOFF: "1, 2,x" } as Env)).toEqual([1, 2]);
  });
});

describe("mentions", () => {
  it("@org/team is a team mention, not a mention of the org; code spans and emails aren't mentions", () => {
    const t = "cc @Acme/Docs-Team. and @ann, not `@acme/x` nor a@acme/y";
    expect(teamMentions(t)).toEqual(["acme/docs-team"]);
    expect(mentions(t)).toContain("ann");
    const many = Array.from({ length: 15 }, (_, i) => `@o/t${i}`).join(" ");
    expect(teamMentions(many).length).toBe(MAX_TEAM_MENTIONS);
  });
});

describe("queues", () => {
  it("notify skips the actor unless a participant is marked self (ci_activity)", async () => {
    const out: { login: string; reason: string }[] = [];
    const e = {
      DB_ACCOUNTS: NO_DIRECTORY,
      TENANT: { idFromName: () => "i", get: () => ({ readersOf: async (xs: { repo: string; logins: string[] }[]) => Object.fromEntries(xs.map((x) => [x.repo, x.logins])) }) },
      NOTIFY_DELIVER: { sendBatch: async (xs: { body: { login: string; reason: string } }[]) => void out.push(...xs.map((x) => x.body)) },
    } as unknown as Env;
    const ev = (self: boolean) =>
      ({
        seq: 1, id: `n:${self}`, repo: { id: 1, full_name: "acceptance/n", visibility: "private" }, type: "workflow_run", action: "completed",
        actor: { id: 0, login: "trig", type: "Bot" }, at: new Date().toISOString(), payload: {},
        notify: { subject: { type: "CheckSuite", title: "ci #1 failed on main", url: "/x" }, participants: [{ login: "trig", reason: "ci_activity", self }, { login: "other", reason: "author" }] },
      }) as unknown as QueueBody;
    await notifyConsumer(fakeBatch("githost-notify", [fakeMessage(ev(false), 1)]) as unknown as MessageBatch<QueueBody>, e);
    expect(out.map((d) => d.login)).toEqual(["other"]);
    out.length = 0;
    await notifyConsumer(fakeBatch("githost-notify", [fakeMessage(ev(true), 1)]) as unknown as MessageBatch<QueueBody>, e);
    expect(out.map((d) => [d.login, d.reason])).toEqual([["trig", "ci_activity"], ["other", "author"]]);
  });

  it("notify expands @org/team participants (team_mention) through the same tenant call; direct reasons win", async () => {
    const out: { login: string; reason: string }[] = [];
    const calls: unknown[] = [];
    const e = {
      DB_ACCOUNTS: NO_DIRECTORY,
      TENANT: { idFromName: () => "i", get: () => ({ readersOf: async (xs: { repo: string; logins: string[]; teams?: string[]; actor?: string }[]) => {
        calls.push(xs);
        return { ...Object.fromEntries(xs.map((x) => [x.repo, x.logins])), teams: { t: { "acme/docs": ["ann", "bob", "me"] } } };
      } }) },
      NOTIFY_DELIVER: { sendBatch: async (xs: { body: { login: string; reason: string } }[]) => void out.push(...xs.map((x) => x.body)) },
    } as unknown as Env;
    const ev = {
      seq: 1, id: "t:1", repo: { id: 1, full_name: "acceptance/t", visibility: "private" }, type: "issue_comment", action: "created",
      actor: { id: 0, login: "me", type: "User" }, at: new Date().toISOString(), payload: {},
      notify: { subject: { type: "Issue", number: 1, title: "t", url: "/x" }, participants: [{ login: "ann", reason: "author" }, { login: "acme/docs", reason: "team_mention" }] },
    } as unknown as QueueBody;
    await notifyConsumer(fakeBatch("githost-notify", [fakeMessage(ev, 1)]) as unknown as MessageBatch<QueueBody>, e);
    expect(calls).toEqual([[{ repo: "t", seq: 1, logins: ["ann"], teams: ["acme/docs"], actor: "me" }]]);
    // ann keeps "author"; bob hears as a team member; the actor never hears their own mention.
    expect(out.map((d) => [d.login, d.reason])).toEqual([["ann", "author"], ["bob", "team_mention"]]);
  });

  it("notify waits (retries) while the tenant hasn't applied a repository's earlier events, then delivers", async () => {
    const out: string[] = [];
    let applied = 0;
    const e = {
      DB_ACCOUNTS: NO_DIRECTORY,
      TENANT: { idFromName: () => "i", get: () => ({ readersOf: async (xs: { repo: string; logins: string[]; seq?: number }[]) => {
        const r: Record<string, unknown> = {};
        for (const x of xs) if (x.seq !== undefined && applied < x.seq - 1) ((r.behind ??= []) as string[]).push(x.repo); else r[x.repo] = applied ? x.logins : [];
        return r;
      } }) },
      NOTIFY_DELIVER: { sendBatch: async (xs: { body: { login: string } }[]) => void out.push(...xs.map((x) => x.body.login)) },
    } as unknown as Env;
    const ev = {
      seq: 3, id: "w:3", repo: { id: 1, full_name: "acceptance/w", visibility: "private" }, type: "issue_comment", action: "created",
      actor: { id: 0, login: "a", type: "User" }, at: new Date().toISOString(), payload: {},
      notify: { subject: { type: "Issue", number: 1, title: "t", url: "/x" }, participants: [{ login: "author", reason: "author" }] },
    } as unknown as QueueBody;
    const m = fakeMessage(ev, 1);
    await notifyConsumer(fakeBatch("githost-notify", [m]) as unknown as MessageBatch<QueueBody>, e);
    expect([m.retried, out]).toEqual([{ delaySeconds: 1 }, []]);
    applied = 2;
    const again = fakeMessage(ev, 2);
    await notifyConsumer(fakeBatch("githost-notify", [again]) as unknown as MessageBatch<QueueBody>, e);
    expect([again.retried, out]).toEqual([null, ["author"]]);
  });

  it("org events (repo null) go to the index only", async () => {
    const sent: Record<string, unknown[]> = {};
    const q = (name: string) => ({ sendBatch: async (xs: { body: unknown }[]) => void (sent[name] = [...(sent[name] ?? []), ...xs.map((x) => x.body)]) });
    const e = { INDEX_QUEUE: q("index"), CI_QUEUE: q("ci"), COLLAB_QUEUE: q("collab"), NOTIFY_QUEUE: q("notify"), HOOKS_QUEUE: q("hooks"), SEARCH_INDEX: q("search") } as unknown as Env;
    const org = {
      seq: 1, id: "org:7:1", repo: null, organization: { id: 7, login: "acme" }, type: "membership", action: "added",
      actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload: { scope: "team", member: { login: "m" }, team: { slug: "t" } },
    } as unknown as QueueBody;
    const push = {
      seq: 1, id: "1:1", repo: { id: 1, full_name: "acme/r", visibility: "private" }, type: "push", action: null,
      actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload: { ref: "refs/heads/main", default_branch: "main", deleted: false },
    } as unknown as QueueBody;
    await router(fakeBatch("githost-events", [fakeMessage(org, 1), fakeMessage(push, 1)]) as unknown as MessageBatch<QueueBody>, e);
    expect(sent.index).toEqual([org, push]);
    expect(sent.hooks).toEqual([push]);
    expect(sent.ci).toEqual([push]);
    expect(sent.search).toEqual([push]);
  });

  it("ci gets pushes, pull requests and merge groups (the merge queue's required checks)", () => {
    const wants = ROUTES.find((r) => r.binding === "CI_QUEUE")!.wants;
    const ev = (type: string) => ({ type, payload: {} }) as unknown as QueueBody;
    expect(["push", "pull_request", "merge_group", "issues", "check_run"].map((t) => wants(ev(t)))).toEqual([true, true, true, false, false]);
  });

  it("collab gets only pushes that name outgoing fork pull requests", () => {
    const wants = ROUTES.find((r) => r.binding === "COLLAB_QUEUE")!.wants;
    const push = (payload: Record<string, unknown>) => ({ type: "push", payload }) as unknown as QueueBody;
    expect(wants(push({ ref: "refs/heads/f", outgoing_pulls: [{ base: "acceptance/up", number: 3 }] }))).toBe(true);
    expect(wants(push({ ref: "refs/heads/f", outgoing_pulls: [] }))).toBe(false);
    expect(wants(push({ ref: "refs/heads/f" }))).toBe(false);
    expect(wants({ type: "pull_request", payload: { outgoing_pulls: [{ base: "x", number: 1 }] } } as unknown as QueueBody)).toBe(false);
  });

  it("collab gets pushes that move the default branch, and public repositories' outgoing references", () => {
    const wants = ROUTES.find((r) => r.binding === "COLLAB_QUEUE")!.wants;
    const push = (payload: Record<string, unknown>) => ({ type: "push", payload }) as unknown as QueueBody;
    const main = { ref: "refs/heads/main", default_branch: "main", created: false, deleted: false };
    expect(wants(push({ ...main, outgoing_pulls: [] }))).toBe(true);
    expect(wants(push({ ...main, ref: "refs/heads/topic" }))).toBe(false);
    expect(wants(push({ ...main, created: true }))).toBe(false);
    expect(wants(push({ ...main, deleted: true }))).toBe(false);
    expect(wants(push({ ...main, ref: "refs/tags/main" }))).toBe(false);
    const xref = (visibility: string) => ({ type: "collab.cross_reference_out", repo: { visibility }, payload: { refs: [{ repo: "o/r", number: 1 }] } }) as unknown as QueueBody;
    expect(wants(xref("public"))).toBe(true);
    expect(wants(xref("private"))).toBe(false);
    const del = (payload: Record<string, unknown>) => ({ type: "repository", action: "deleted", repo: { visibility: "private" }, payload }) as unknown as QueueBody;
    expect(wants(del({ fork_links: { outgoing_pulls: [{ base: "o/r", base_key: "r1", number: 1 }], incoming_forks: [], truncated: false } }))).toBe(true);
    expect(wants(del({ fork_links: { outgoing_pulls: [], incoming_forks: [{ repo: "o/f", key: "r2" }], truncated: true } }))).toBe(true);
    expect(wants(del({}))).toBe(false);
  });

  it("router takes the prefix that fits one sendBatch and retries the rest", () => {
    const big = (n: number) => fakeMessage({ type: "push", pad: "x".repeat(n) });
    const ms = [big(100_000), big(100_000), big(100_000)];
    const out = fitting(ms as unknown as Message<unknown>[]);
    expect(out.length).toBe(2);
    expect(ms[2].retried).toEqual({ delaySeconds: 1 });
  });

  it("every queue handler stays within the subrequest budget: 50 events through the router", async () => {
    const ev = (seq: number): RepoEvent => ({
      seq,
      id: `bud:${seq}`,
      repo: { id: 0, full_name: "bud", visibility: "private" },
      type: "push",
      action: null,
      actor: { id: 0, login: "x", type: "Bot", kind: "agent" },
      at: new Date().toISOString(),
      payload: { ref: "refs/heads/main", before: A, after: B },
    });
    const batch = createMessageBatch<QueueBody>(
      "githost-events",
      Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body: ev(i + 1) })),
    );
    const ctx = createExecutionContext();
    await worker.queue!(batch as MessageBatch<QueueBody>, env as unknown as Env, ctx);
    const r = await getQueueResult(batch, ctx);
    expect(r.outcome).toBe("ok");
    expect(r.retryMessages).toEqual([]);
  });

  it("the index fetches truncated payloads back, at most REFETCH per batch", async () => {
    await call("POST", "/api/repos", { name: "trunc", writers: [] });
    const big = "y".repeat(130_000);
    const stub = repoStub(env, "acceptance/trunc");
    const { review } = await stub.propose({ repo: "trunc", name: "admin", kind: "admin" }, { target: "refs/heads/main", topic: "", head: A, title: "t", description: null, reason: "api" });
    await stub.comment({ repo: "trunc", name: "admin", kind: "admin" }, review.id, { body: big, path: null, line: null, revision: null });
    const f = await until(
      () => call("GET", "/api/events?repo=trunc&types=review.commented"),
      (r) => r.json.events.length === 1,
      "the index has the event",
    );
    // Fetched back whole, then slimmed for the feed (FEED_TEXT): the whole body is the
    // repository's own events' (GET /repos/:o/:r/events, from the Repo DO).
    expect(f.json.events[0].body).toBe(`${big.slice(0, 279)}…`);
    const v3 = await call("GET", "/api/v3/repos/acceptance/trunc/events?per_page=100");
    expect(v3.status).toBe(200);
    // The review.* alias is left out (CHANGELOG 0.1.0); its issue_comment twin carries the body.
    const list = v3.json as { type: string; payload: { body?: string; comment?: { body?: string } } }[];
    expect(list.filter((x) => x.type.startsWith("Review")).map((x) => x.type)).toEqual([]);
    const whole = list.find((x) => (x.payload.comment?.body ?? x.payload.body)?.startsWith("yyy"));
    expect((whole?.payload.comment?.body ?? whole?.payload.body)?.length).toBe(130_000);
    // Twelve truncated events in one batch: REFETCH (4) fetched back, the rest retried later.
    const ms = Array.from({ length: 12 }, (_, i) =>
      fakeMessage<QueueBody>({ ...(f.json.events[0] as object), seq: 1000 + i, id: `x:${i}`, type: "review.commented", action: null, repo: { id: 0, full_name: "trunc", visibility: "private" }, actor: { id: 0, login: "admin", type: "User" }, at: new Date().toISOString(), payload: { truncated: true } } as RepoEvent),
    );
    const { indexConsumer, REFETCH } = await import("../src/events/queue");
    await indexConsumer(fakeBatch("githost-index", ms), env as unknown as Env);
    expect(ms.filter((m) => m.retried).length).toBe(12 - REFETCH);
  }, UNTIL_MS + 10_000);
});

describe("index: repository deleted", () => {
  const ev = (seq: number, type: string, action: string | null, payload: Record<string, unknown>, visibility = "private", rid = 9) =>
    ({
      seq, id: `${rid}:${seq}`, repo: { id: rid, full_name: "acme/gone", visibility }, type, action,
      actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload,
    }) as unknown as QueueBody;
  const state = (v: number, rid = 9) => ({ type: "githost.state", v, repo: { id: rid, full_name: "acme/gone", visibility: "private" }, summary: { head: "main", refs: 1, updatedAt: 1, lastPush: null, openReviews: 0 }, reviews: [] }) as unknown as QueueBody;
  const names = async (login: string) => ((await IR.repoPage(env, { name: login, admin: false }, "", 100)) as { name: string }[]).map((r) => r.name);

  it("drops the handle's access and summary, ignores late grants, and a recreated repository starts afresh", async () => {
    const ix = indexStub(env as unknown as Env);
    await ix.ingest([ev(1, "repository", "created", { collaborators: [{ login: "ann", role: "admin", refs: null }] }), ev(2, "member", "added", { member: { login: "bob" }, role: "write" }), state(3)]);
    expect(await names("bob")).toContain("acme/gone");
    await ix.ingest([ev(5, "repository", "deleted", {})]);
    expect(await names("ann")).not.toContain("acme/gone");
    expect(await names("bob")).not.toContain("acme/gone");
    expect(await ix.readersOf([{ repo: "acme/gone", logins: ["ann", "bob"] }])).toEqual({ "acme/gone": [] });
    // Late and redelivered events from before the deletion grant nothing.
    await ix.ingest([ev(4, "member", "added", { member: { login: "cat" }, role: "write" }), ev(1, "repository", "created", { collaborators: [{ login: "ann", role: "admin", refs: null }] })]);
    expect(await names("cat")).not.toContain("acme/gone");
    expect(await names("ann")).not.toContain("acme/gone");
    // Recreated under the same name (a new id): seq continues (the wiped marker), state versions start over.
    await ix.ingest([ev(6, "repository", "created", { collaborators: [{ login: "dan", role: "admin", refs: null }] }, "private", 10), state(1, 10)]);
    expect(await names("dan")).toContain("acme/gone");
    expect(await names("bob")).not.toContain("acme/gone");
  });
});

describe("index: rows keyed by repository id", () => {
  const ev = (rid: number, seq: number, type: string, action: string | null, payload: Record<string, unknown>) =>
    ({
      seq, id: `${rid}:${seq}`, repo: { id: rid, full_name: "acme/reused", visibility: "private" }, type, action,
      actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload,
    }) as unknown as QueueBody;
  const made = (rid: number, seq: number, login: string) => ev(rid, seq, "repository", "created", { collaborators: [{ login, role: "admin", refs: null }] });
  const state = (rid: number, v: number, title: string, head: string) =>
    ({ type: "githost.state", v, repo: { id: rid, full_name: "acme/reused", visibility: "private" }, summary: { head, refs: 1, updatedAt: 1, lastPush: null, openReviews: 1 }, reviews: [{ kind: "pull", id: 1, state: "open", updated_at: Date.now(), data: { title } }] }) as unknown as QueueBody;
  const ix = () => indexStub(env as unknown as Env);
  /** Runs the Index's alarm until its mirror outbox is empty (the alarm stays set for retention). */
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      { const s = await ix().mirrorStatus(); if (s.pending === 0 && !s.pruning) return; }
      await runDurableObjectAlarm(ix() as unknown as DurableObjectStub);
    }
    throw new Error("the Index mirror never drained");
  };
  const who = (name: string) => ({ name, admin: false });
  const view = async (name: string) => ({
    marks: (await IR.events(env, who(name), { after: 0, limit: 100, repo: "acme/reused" })).events.map((e) => (e as unknown as { mark: string }).mark),
    reviews: (await IR.reviewPage(env, who(name), { states: null, repo: "acme/reused", order: "recent", after: null, limit: 10 })).reviews.map((r) => (r as { title: string }).title),
    listed: ((await IR.repoPage(env, who(name), "", 100)) as { name: string; defaultBranch: string | null }[]).filter((r) => r.name === "acme/reused").map((r) => r.defaultBranch),
  });

  it("a repository recreated under a used name (a new id) shares nothing with the old one, even with no deletion seen", async () => {
    await ix().ingest([made(101, 1, "ann"), ev(101, 2, "issues", "opened", { mark: "old" }), state(101, 5, "old pr", "old-main")]);
    expect(await view("ann")).toEqual({ marks: ["old"], reviews: ["old pr"], listed: ["old-main"] });
    // The old one's deletion never arrives first: the new id takes the name over.
    await ix().ingest([made(102, 4, "bob"), ev(102, 5, "issues", "opened", { mark: "new" }), state(102, 1, "new pr", "new-main")]);
    expect(await view("bob")).toEqual({ marks: ["new"], reviews: ["new pr"], listed: ["new-main"] });
    expect(await view("ann")).toEqual({ marks: [], reviews: [], listed: [] });
    // Late events and state of the old one change nothing (its events stay in the feed, its own).
    await ix().ingest([
      ev(101, 3, "member", "added", { member: { login: "cat" }, role: "write" }),
      ev(101, 3, "issues", "edited", { mark: "late" }),
      state(101, 9, "late pr", "late-main"),
      ev(101, 6, "repository", "deleted", {}),
    ]);
    expect(await view("cat")).toEqual({ marks: [], reviews: [], listed: [] });
    expect(await view("bob")).toEqual({ marks: ["new"], reviews: ["new pr"], listed: ["new-main"] });
    expect(((await ix().readersOf([{ repo: "acme/reused", logins: ["ann", "bob", "cat"] }])) as Record<string, string[]>)["acme/reused"]).toEqual(["bob"]);
  });

  it("the backfill gives rows written before the id columns their ids, a bounded step at a time", async () => {
    const R = "acme/legacy";
    const legacy = (seq: number, type: string, action: string | null, payload: Record<string, unknown>) =>
      ({ seq, id: `110:${seq}`, repo: { id: 110, full_name: R, visibility: "private" }, type, action, actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
    const n = 60;
    await ix().ingest([
      legacy(1, "repository", "created", { collaborators: [{ login: "lee", role: "write", refs: null }] }),
      ...Array.from({ length: n }, (_, i) => legacy(2 + i, "issues", "opened", { mark: `m${i}` })),
      { type: "githost.state", v: 1, repo: { id: 110, full_name: R, visibility: "private" }, summary: null, reviews: [{ kind: "pull", id: 7, state: "open", updated_at: 1, data: { title: "legacy pr" } }] } as unknown as QueueBody,
    ]);
    const seenBy = async () => ({
      events: (await IR.events(env, who("lee"), { after: 0, limit: 500, repo: R })).events.length,
      reviews: (await IR.reviewPage(env, who("lee"), { states: null, repo: R, order: "recent", after: null, limit: 10 })).reviews.length,
      listed: ((await IR.repoPage(env, who("lee"), "", 100)) as { name: string }[]).some((r) => r.name === R),
    });
    expect(await seenBy()).toEqual({ events: n, reviews: 1, listed: true });
    // As before the id columns: these rows have no rid, and the backfill starts over.
    await runInDurableObject(ix() as unknown as DurableObjectStub, (_o, state) => {
      for (const t of ["access", "team_grants", "review_index", "feed"]) state.storage.sql.exec(`UPDATE ${t} SET rid = NULL WHERE repo = ?`, R);
      state.storage.sql.exec("DELETE FROM ix_meta");
      // Rows from before the feed was slimmed can be large: three of 600 KB.
      const fat = "x".repeat(600_000);
      state.storage.sql.exec("UPDATE feed SET data = json_set(data, '$.mark', json_extract(data, '$.mark') || ?) WHERE repo = ? AND repo_seq IN (2, 3, 4)", fat, R);
    });
    // DB_INDEX hides rows without an id (it reads `rid` as it is) until the backfill gives them one.
    await ix().remirror(R);
    await settle();
    expect(await seenBy()).toEqual({ events: 0, reviews: 0, listed: false });
    const { Index, BACKFILL_ROWS } = await import("../src/events/index-do");
    expect(BACKFILL_ROWS).toBe(2000);
    await runInDurableObject(ix() as unknown as DurableObjectStub, async (_o, state) => {
      const fresh = new Index(state as unknown as DurableObjectState, env as unknown as Env);
      let steps = 0;
      while (fresh.backfill().left) if (++steps > 1000) throw new Error("backfill never ends");
      const nulls = ["access", "review_index", "feed"].map((t) => state.storage.sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ${t} WHERE repo = ? AND rid IS NULL`, R).one().c);
      expect(nulls).toEqual([0, 0, 0]);
      // Three 600 KB rows: no step takes more than 1 MiB of them, so it took at least two more.
      expect(steps).toBeGreaterThanOrEqual(2);
      expect(state.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM feed WHERE repo = ? AND rid = 110", R).one().c).toBe(n);
    });
    // The backfill's updates reach DB_INDEX through the mirror like any write.
    await ix().remirror(R);
    await settle();
    expect(await seenBy()).toEqual({ events: n, reviews: 1, listed: true });
  });
});

describe("index: public repositories in cross-repository views", () => {
  const ev = (seq: number, type: string, action: string | null, payload: Record<string, unknown>) =>
    ({
      seq, id: `8:${seq}`, repo: { id: 8, full_name: "acme/vis", visibility: "private" }, type, action,
      actor: { id: 0, login: "ann", type: "User" }, at: new Date().toISOString(), payload,
    }) as unknown as QueueBody;
  const push = (seq: number) => ev(seq, "push", null, { ref: "refs/heads/main", before: A, after: B, default_branch: "main" });
  const state = {
    type: "githost.state", v: 1, repo: { id: 8, full_name: "acme/vis", visibility: "private" },
    summary: { head: "main", refs: 1, updatedAt: 1, lastPush: null, openReviews: 1 },
    reviews: [{ kind: "pull", id: 1, state: "open", updated_at: Date.now(), data: { title: "vis pr" } }],
  } as unknown as QueueBody;
  const zed = { name: "zed", admin: false };
  const ann = { name: "ann", admin: false };
  const seen = async (p: typeof zed) => {
    const ix = indexStub(env as unknown as Env);
    const events = (await IR.events(env, p, { after: 0, limit: 100, repo: "acme/vis" })).events.length;
    const reviews = (await IR.reviewPage(env, p, { states: null, repo: "acme/vis", order: "recent", after: null, limit: 10 })).reviews.length;
    const listed = ((await IR.repoPage(env, p, "", 100)) as { name: string }[]).some((r) => r.name === "acme/vis");
    return { events, reviews, listed };
  };

  it("outsiders see a public repository's events and reviews (history too), never a private one's, and never in the repository list", async () => {
    const ix = indexStub(env as unknown as Env);
    await ix.ingest([ev(1, "repository", "created", { collaborators: [{ login: "ann", role: "admin", refs: null }] }), push(2), state]);
    expect(await seen(zed)).toEqual({ events: 0, reviews: 0, listed: false });
    expect(await seen(ann)).toEqual({ events: 1, reviews: 1, listed: true });
    // Private → public: the history already indexed and later events show to everyone.
    await ix.ingest([ev(3, "repository", "publicized", {}), push(4)]);
    expect(await seen(zed)).toEqual({ events: 2, reviews: 1, listed: false });
    // Public → private: all of it is hidden again, history included.
    await ix.ingest([ev(5, "repository", "privatized", {}), push(6)]);
    expect(await seen(zed)).toEqual({ events: 0, reviews: 0, listed: false });
    expect(await seen(ann)).toEqual({ events: 3, reviews: 1, listed: true });
  });
});

describe("index: org facts (who reads a repository, as can() says)", () => {
  let seq = 0;
  const orgEv = (type: string, action: string, payload: Record<string, unknown>, s = ++seq) =>
    ({ seq: s, id: `org:70:${s}`, repo: null, organization: { id: 70, login: "Acme2" }, type, action, actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
  let rseq = 0;
  const repoEv = (type: string, action: string | null, payload: Record<string, unknown>) =>
    ({ seq: ++rseq, id: `71:${rseq}`, repo: { id: 71, full_name: "acme2/proj", visibility: "private" }, type, action, actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload }) as unknown as QueueBody;
  const member = (login: string, role: "admin" | "member") => ({ membership: { user: { login }, role, state: "active" } });
  const team = (id: number, slug: string) => ({ id, slug, name: slug });
  const ix = () => indexStub(env as unknown as Env);
  const readers = async (...logins: string[]) => ((await ix().readersOf([{ repo: "acme2/proj", logins }])) as Record<string, string[]>)["acme2/proj"].sort();
  const role = async (login: string) => (((await IR.repoPage(env, { name: login, admin: false }, "", 100)) as { name: string; role: string }[]).find((r) => r.name === "acme2/proj")?.role ?? null);

  it("owner, base role, teams by id with cascades, and site admins; late events resurrect nothing", async () => {
    await ix().ingest([
      orgEv("account", "created", { account: { id: 70, login: "Acme2", type: "Organization" }, site_admin: false }),
      repoEv("repository", "created", { collaborators: [] }),
      orgEv("organization", "member_added", member("Olive", "admin")),
      orgEv("organization", "member_added", member("mia", "member")),
      orgEv("organization", "member_added", member("tom", "member")),
    ]);
    // Owner: admin. Members: the base role (read, the default). Outsiders: nothing.
    expect(await readers("olive", "mia", "tom", "zed")).toEqual(["mia", "olive", "tom"]);
    expect([await role("olive"), await role("mia"), await role("zed")]).toEqual(["admin", "reader", null]);
    // Base role none: members only through teams.
    await ix().ingest([orgEv("organization", "edited", { default_repository_permission: "none", changes: {} })]);
    expect(await readers("olive", "mia", "tom")).toEqual(["olive"]);
    await ix().ingest([
      orgEv("team", "created", { team: team(5, "ops") }),
      orgEv("membership", "added", { scope: "team", member: { login: "tom" }, team: team(5, "ops") }),
      repoEv("team", "added_to_repository", { team: { id: 5, slug: "ops" }, permission: "push" }),
    ]);
    expect(await readers("mia", "tom")).toEqual(["tom"]);
    expect(await role("tom")).toBe("writer");
    // The team is deleted; a new team of the same slug has a new id and no grant.
    const del = ++seq;
    await ix().ingest([
      orgEv("team", "deleted", { team: team(5, "ops") }, del),
      orgEv("team", "created", { team: team(6, "ops") }),
      orgEv("membership", "added", { scope: "team", member: { login: "tom" }, team: team(6, "ops") }),
    ]);
    expect(await readers("tom")).toEqual([]);
    // A late membership in the deleted team (from before the deletion) brings nothing back.
    await ix().ingest([orgEv("membership", "added", { scope: "team", member: { login: "mia" }, team: team(5, "ops") }, del - 1)]);
    expect(await readers("mia")).toEqual([]);
    // Leaving the org leaves its teams.
    await ix().ingest([repoEv("team", "added_to_repository", { team: { id: 6, slug: "ops" }, permission: "pull" })]);
    expect(await role("tom")).toBe("reader");
    await ix().ingest([orgEv("organization", "member_removed", member("tom", "member"))]);
    expect(await readers("tom")).toEqual([]);
    // Site admins read everything.
    await ix().ingest([orgEv("account", "created", { account: { id: 72, login: "Sam", type: "User" }, site_admin: true })]);
    expect(await readers("sam", "zed")).toEqual(["sam"]);
  });

  it("readersOf expands @org/team mentions to members who read, only for an actor in the org", async () => {
    await ix().ingest([
      orgEv("account", "created", { account: { id: 70, login: "Acme2", type: "Organization" }, site_admin: false }),
      repoEv("repository", "created", { collaborators: [] }),
      orgEv("organization", "member_added", member("Olive", "admin")),
      orgEv("organization", "edited", { default_repository_permission: "none", changes: {} }),
      orgEv("team", "created", { team: team(9, "Docs") }),
      orgEv("organization", "member_added", member("dee", "member")),
      orgEv("organization", "member_added", member("eve", "member")),
      orgEv("membership", "added", { scope: "team", member: { login: "dee" }, team: team(9, "Docs") }),
      orgEv("membership", "added", { scope: "team", member: { login: "eve" }, team: team(9, "Docs") }),
      repoEv("team", "added_to_repository", { team: { id: 9, slug: "Docs" }, permission: "pull" }),
    ]);
    const teamsOf = async (actor: string, ...teams: string[]) =>
      ((await ix().readersOf([{ repo: "acme2/proj", logins: [], teams, actor }])) as { teams?: Record<string, Record<string, string[]>> }).teams?.["acme2/proj"] ?? null;
    // An org member mentions the team (slug in any case): its members who read the repository.
    expect((await teamsOf("Olive", "acme2/docs"))?.["acme2/docs"].sort()).toEqual(["dee", "eve"]);
    // A team that doesn't exist reaches no one.
    expect(await teamsOf("olive", "acme2/nope")).toEqual({ "acme2/nope": [] });
    // An outsider's mention reaches no one: the team isn't theirs to see.
    expect(await teamsOf("zed", "acme2/docs")).toEqual(null);
    // Off the team, eve no longer hears its mentions.
    await ix().ingest([orgEv("membership", "removed", { scope: "team", member: { login: "eve" }, team: team(9, "Docs") })]);
    expect((await teamsOf("olive", "acme2/docs"))?.["acme2/docs"]).toEqual(["dee"]);
  });

  it("a Bot's owner administers its repositories only when the owner is a User", async () => {
    const acct = (id: number, login: string, type: string, extra: Record<string, unknown> = {}) =>
      ({ seq: 1, id: `org:${id}:1`, repo: null, organization: { id, login }, type: "account", action: "created", actor: { id: 0, login: "system", type: "Bot" }, at: new Date().toISOString(), payload: { account: { id, login, type, ...extra }, site_admin: false } }) as unknown as QueueBody;
    const made = (id: number, full_name: string) =>
      ({ seq: 1, id: `${id}:1`, repo: { id, full_name, visibility: "private" }, type: "repository", action: "created", actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload: { collaborators: [] } }) as unknown as QueueBody;
    const memberOf = (oid: number, org: string, login: string) =>
      ({ seq: 2, id: `org:${oid}:2`, repo: null, organization: { id: oid, login: org }, type: "organization", action: "member_added", actor: { id: 0, login: "o", type: "User" }, at: new Date().toISOString(), payload: member(login, "admin") }) as unknown as QueueBody;
    await ix().ingest([
      acct(80, "Uma", "User"),
      acct(81, "Uma-Bot", "Bot", { owner: "UMA" }),
      acct(82, "BotOrg", "Organization"),
      memberOf(82, "BotOrg", "olga"),
      acct(83, "Org-Bot", "Bot", { owner: "BotOrg" }),
      made(84, "uma-bot/tools"),
      made(85, "org-bot/tools"),
    ]);
    const who = async (repo: string, ...logins: string[]) => ((await ix().readersOf([{ repo, logins }])) as Record<string, string[]>)[repo].sort();
    const roleOn = async (login: string, repo: string) =>
      (((await IR.repoPage(env, { name: login, admin: false }, "", 100)) as { name: string; role: string }[]).find((r) => r.name === repo)?.role ?? null);
    // Logins in any case (the Index keeps them lowercased): "Uma" and "UMA" are one User, and repos owned by "Uma-Bot" are its Bot's.
    // A User's Bot: the User reads and administers it, as can() says; outsiders get nothing.
    expect(await who("uma-bot/tools", "uma", "zed")).toEqual(["uma"]);
    expect(await roleOn("uma", "uma-bot/tools")).toBe("admin");
    expect(((await IR.ownerRepoPage(env, { name: "Uma", admin: false }, "uma-bot", false, "", 10)) as { role: string | null }[]).map((r) => r.role)).toEqual(["admin"]);
    // An organization's Bot (as the acceptance agents are): the org's owners get nothing from it.
    expect(await who("org-bot/tools", "olga", "botorg", "zed")).toEqual([]);
    expect(await roleOn("olga", "org-bot/tools")).toBe(null);
  });

  it("an org owner with no direct grant who is @mentioned gets the thread", async () => {
    const owner = await call("POST", "/api/users", { login: "own-ev" });
    const writer = await call("POST", "/api/users", { login: "wri-ev" });
    const oa = { authorization: `Bearer ${owner.json.token}` };
    const wa = { authorization: `Bearer ${writer.json.token}` };
    expect((await call("POST", "/api/orgs", { login: "org-ev" }, oa)).status).toBe(201);
    expect((await call("PATCH", "/api/orgs/org-ev", { baseRole: "none" }, oa)).status).toBe(200);
    const r = await call("POST", "/api/repos", { owner: "org-ev", name: "inbox" }, oa);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    // Invited, and accepting (threat review H6).
    const inv = await call("PUT", "/api/repos/org-ev%2Finbox/grants/wri-ev", { role: "write" }, oa);
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    expect((await call("PATCH", `/api/v3/user/repository_invitations/${inv.json.invitation.id}`, undefined, wa)).status).toBe(204);
    const i = await call("POST", "/api/v3/repos/org-ev/inbox/issues", { title: "Owner, please look", body: "@own-ev the release notes need your sign-off" }, wa);
    expect(i.status, JSON.stringify(i.json)).toBe(201);
    const list = await until(
      () => call("GET", "/api/v3/notifications", undefined, oa),
      (x) => Array.isArray(x.json) && x.json.some((t: { subject: { title: string } }) => t.subject.title === "Owner, please look"),
      "the org owner's inbox has the thread",
    );
    expect(list.json.find((t: { subject: { title: string } }) => t.subject.title === "Owner, please look")).toMatchObject({ reason: "mention", repository: { full_name: "org-ev/inbox" } });
  }, 2 * UNTIL_MS + 10_000);
});

describe("webhooks", () => {
  it("REST: create, list, edit, read config, refuse readers, delete", async () => {
    const rita = await principal("hook-rita");
    expect((await call("POST", "/api/repos", { name: "hooked", writers: [], readers: ["hook-rita"] })).status).toBe(201);
    const P = "/api/v3/repos/acceptance/hooked/hooks";
    const bad = await call("POST", P, { config: { url: "ftp://x" } });
    expect(bad.status).toBe(422);
    const c = await call("POST", P, { name: "web", active: false, events: ["push"], config: { url: "http://hooks.example.com/hook", content_type: "json", secret: "s3" } });
    expect(c.status).toBe(201);
    expect(c.json).toMatchObject({ type: "Repository", name: "web", active: false, events: ["push"], config: { url: "http://hooks.example.com/hook", content_type: "json", secret: "********" } });
    expect(c.json.deliveries_url).toMatch(/\/api\/v3\/repos\/acceptance\/hooked\/hooks\/\d+\/deliveries$/);
    expect((await call("GET", P, undefined, rita.auth)).status).toBe(404);
    expect((await call("GET", P)).json.length).toBe(1);
    const e = await call("PATCH", `${P}/${c.json.id}`, { add_events: ["pull_request"], remove_events: ["push"] });
    expect(e.json.events).toEqual(["pull_request"]);
    expect((await call("GET", `${P}/${c.json.id}/config`)).json).toEqual({ content_type: "json", insecure_ssl: "0", url: "http://hooks.example.com/hook", secret: "********" });
    expect((await call("DELETE", `${P}/${c.json.id}`)).status).toBe(204);
    expect((await call("GET", `${P}/${c.json.id}`)).status).toBe(404);
  });

  it("refuses webhook targets inside the operator's network, unless the operator allows them", async () => {
    const no = {};
    const ok = (u: string) => hookTargetRefusal(new URL(u), no);
    for (const u of [
      "http://127.0.0.1/x", "http://127.1/x", "http://2130706433/x", "http://0x7f000001/x", "http://0177.0.0.1/x", "http://0.0.0.0/x",
      "http://10.1.2.3/x", "http://172.16.0.1/x", "http://172.31.255.255/x", "http://192.168.1.1/x", "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/x", "http://224.0.0.1/x", "http://[::1]/x", "http://[::]/x", "http://[fd00::1]/x", "http://[fe80::1]/x",
      "http://[::ffff:127.0.0.1]/x", "http://[::ffff:10.0.0.1]/x", "http://[64:ff9b::a00:1]/x", "http://[2002:a00:1::]/x",
      "http://localhost:8787/internal/packs/x", "http://LOCALHOST./x", "http://api.localhost/x", "http://printer.local/x", "http://gateway.internal/x", "http://intranet/x",
    ])
      expect(ok(u), u).not.toBeNull();
    for (const u of ["https://hooks.example.com/in", "http://203.0.113.0.example.org/x", "http://8.8.8.8/x", "http://172.32.0.1/x", "http://[2606:4700::1111]/x", "https://hooks.test:8443/a?b=c"])
      expect(ok(u), u).toBeNull();
    expect(hookTargetRefusal(new URL("ftp://hooks.example.com/"), no)).toMatch(/http/);
    // The operator's general setting: private targets allowed (an internal CI server).
    expect(hookTargetRefusal(new URL("http://10.1.2.3/x"), { WEBHOOK_PRIVATE_TARGETS: "allow" })).toBeNull();

    expect((await call("POST", "/api/repos", { name: "hooktargets", writers: [] })).status).toBe(201);
    const P = "/api/v3/repos/acceptance/hooktargets/hooks";
    for (const url of ["http://127.0.0.1:8787/internal/packs/x", "http://[::1]/", "http://169.254.169.254/", "http://localhost/"]) {
      const r = await call("POST", P, { config: { url, content_type: "json" } });
      expect([r.status, r.json.message], url).toEqual([422, expect.stringMatching(/^Validation Failed: config\.url /)]);
    }
    const h = await call("POST", P, { active: false, config: { url: "https://hooks.example.com/in", content_type: "json" } });
    expect(h.status).toBe(201);
    expect((await call("PATCH", `${P}/${h.json.id}/config`, { url: "http://10.0.0.1/" })).status).toBe(422);
    expect((await call("PATCH", `${P}/${h.json.id}`, { config: { url: "http://192.168.0.1/" } })).status).toBe(422);
  });

  it("a hook saved with an inside URL isn't delivered; responses are read only as far as the log keeps; errors name nothing", async () => {
    await call("POST", "/api/repos", { name: "inside", writers: [] });
    const stub = repoStub(env, "acceptance/inside");
    await stub.update({ repo: "inside", name: "pusher", kind: "agent" }, [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }], false);
    const seq = ((await stub.event(1)) as RepoEvent).type === "push" ? 1 : 2;
    // Saved before this check existed (straight through the DO): refused at delivery, not retried.
    const inside = (await stub.createHook("acceptance/inside", { name: "web", active: true, events: ["push"], config: { url: "http://127.0.0.1:8788/health", content_type: "json", insecure_ssl: "0", secret: null } })) as { id: number };
    let sent = 0;
    let pulled = 0;
    let mode: "stream" | "throw" = "stream";
    const send = (async () => {
      sent++;
      if (mode === "throw") throw new Error("connect ECONNREFUSED 10.9.8.7:5432");
      // An endless body: the delivery must stop reading once the log has what it keeps.
      const body = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(65536).fill(120)); } });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const e = { ...(env as unknown as Env), HOOK_BACKOFF: undefined };
    const msg = (hook: number, guid: string): DeliveryMessage => ({ repo: "acceptance/inside", hook, seq, event: "push", action: null, guid });
    const m1 = fakeMessage(msg(inside.id, "21111111-2222-5333-8444-555555555555"), 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m1]), e, send);
    expect([sent, m1.acked, m1.retried]).toEqual([0, true, null]);
    const D = `/api/v3/repos/acceptance/inside/hooks/${inside.id}/deliveries`;
    expect((await call("GET", D)).json[0]).toMatchObject({ status_code: 0, status: expect.stringMatching(/^refused: the URL is not a public address/) });
    // The operator allows private targets: delivered; an endless body is cut at the excerpt.
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [fakeMessage(msg(inside.id, "31111111-2222-5333-8444-555555555555"), 1)]), { ...e, WEBHOOK_PRIVATE_TARGETS: "allow" }, send);
    expect(sent).toBe(1);
    expect(pulled).toBeLessThan(8);
    const full = (await call("GET", `${D}/${(await call("GET", D)).json[0].id}`)).json;
    expect(full.response.payload.length).toBe(4096);
    // A connection error says only that it failed: not which port or host answered.
    const pub = (await stub.createHook("acceptance/inside", { name: "web", active: true, events: ["push"], config: { url: "https://hooks.example.com/in", content_type: "json", insecure_ssl: "0", secret: null } })) as { id: number };
    mode = "throw";
    const m3 = fakeMessage(msg(pub.id, "41111111-2222-5333-8444-555555555555"), 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m3]), e, send);
    expect(m3.retried).toEqual({ delaySeconds: 60 });
    const last = (await call("GET", `/api/v3/repos/acceptance/inside/hooks/${pub.id}/deliveries`)).json[0];
    expect(last.status).toBe("failed to connect");
  });

  it("delivers signed, GitHub-shaped requests; retries 5xx with backoff, gives up after five; logs every attempt", async () => {
    await call("POST", "/api/repos", { name: "deliv", writers: [] });
    const stub = repoStub(env, "acceptance/deliv");
    // Created inactive through the DO (no ping), then the push event is delivered to it.
    await stub.update({ repo: "deliv", name: "pusher", kind: "agent" }, [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }], false);
    const h = (await stub.createHook("acceptance/deliv", { name: "web", active: true, events: ["push"], config: { url: "http://hooks.test/in", content_type: "json", insecure_ssl: "0", secret: "topsecret" } })) as { id: number };
    const seq = ((await stub.event(1)) as RepoEvent).type === "push" ? 1 : 2;
    const msg: DeliveryMessage = { repo: "acceptance/deliv", hook: h.id, seq, event: "push", action: null, guid: "11111111-2222-5333-8444-555555555555" };
    const seen: Request[] = [];
    let status = 502;
    const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response("nope", { status });
    }) as typeof fetch;
    const e = { ...(env as unknown as Env), HOOK_BACKOFF: undefined };
    // Attempt 1 fails: retried after 60 s.
    const m1 = fakeMessage(msg, 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m1]), e, send);
    expect(m1.retried).toEqual({ delaySeconds: 60 });
    const req = seen[0];
    const body = await req.clone().text();
    expect(req.headers.get("x-github-event")).toBe("push");
    expect(req.headers.get("x-github-delivery")).toBe(msg.guid);
    expect(req.headers.get("x-github-hook-id")).toBe(String(h.id));
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("x-hub-signature-256")).toBe(await sign("topsecret", body));
    const payload = JSON.parse(body);
    expect(payload).toMatchObject({ ref: "refs/heads/main", before: "0".repeat(40), after: A, created: true, deleted: false, sender: { login: "pusher", type: "Bot" } });
    expect(payload.repository).toMatchObject({ name: "deliv", full_name: "acceptance/deliv", private: true });
    // Attempts 2..5 back off 5 m, 30 m, 2 h, 6 h; the sixth gives up.
    for (const [attempt, delay] of [[2, 300], [3, 1800], [4, 7200], [5, 21600]]) {
      const m = fakeMessage(msg, attempt);
      await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m]), e, send);
      expect(m.retried).toEqual({ delaySeconds: delay });
    }
    const m6 = fakeMessage(msg, 6);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m6]), e, send);
    expect([m6.acked, m6.retried]).toEqual([true, null]);
    // A 4xx is not retried; a 2xx is done.
    status = 404;
    const m7 = fakeMessage(msg, 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m7]), e, send);
    expect(m7.acked).toBe(true);
    status = 200;
    const m8 = fakeMessage(msg, 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m8]), e, send);
    expect(m8.acked).toBe(true);
    // The log: eight attempts, newest first, with GitHub's fields; one in full; redeliver.
    const P = `/api/v3/repos/acceptance/deliv/hooks/${h.id}`;
    const log = (await call("GET", `${P}/deliveries?per_page=5`)).json;
    expect(log.length).toBe(5);
    expect(log[0]).toMatchObject({ guid: msg.guid, status_code: 200, event: "push", redelivery: false });
    expect(log[1]).toMatchObject({ status_code: 404 });
    const page2 = await call("GET", `${P}/deliveries?per_page=5`);
    expect(page2.headers.get("link")).toMatch(/cursor=\d+.*rel="next"/);
    const one = (await call("GET", `${P}/deliveries/${log[0].id}`)).json;
    expect(one.request.payload.after).toBe(A);
    expect(one.request.headers["x-hub-signature-256"]).toMatch(/^sha256=/);
    expect(one.response).toMatchObject({ payload: "nope" });
    expect((await call("POST", `${P}/deliveries/${log[0].id}/attempts`)).status).toBe(202);
    expect((await call("GET", `${P}`)).json.last_response).toMatchObject({ code: 200, status: "active" });
  });
});

describe("notifications", () => {
  it("a comment reaches the review author's inbox, not the commenter's; read, count, done", async () => {
    const al = await principal("n-alice");
    const ri = await principal("n-rita");
    await call("POST", "/api/repos", { name: "notes", writers: ["n-alice"], readers: ["n-rita"] });
    const stub = repoStub(env, "acceptance/notes");
    const { review } = await stub.propose({ repo: "notes", name: "n-alice", kind: "agent" }, { target: "refs/heads/main", topic: "", head: A, title: "Please look", description: null, reason: "api" });
    expect((await call("POST", `/api/repos/notes/reviews/${review.id}/comments`, { body: "looks off" }, ri.auth)).status).toBe(201);
    const list = await until(
      () => call("GET", "/api/v3/notifications", undefined, al.auth),
      (r) => r.json.length === 1,
      "the author's inbox has the thread",
    );
    const t = list.json[0];
    // collab gives the author reason "comment" on a comment (issues/store.ts record()).
    expect(["author", "comment"]).toContain(t.reason);
    expect(t).toMatchObject({ unread: true, subject: { title: "Please look", type: "PullRequest" }, repository: { full_name: "acceptance/notes" } });
    expect(new URL(t.repository.html_url).pathname).toBe("/acceptance/notes");
    expect((await call("GET", "/api/v3/notifications/count", undefined, al.auth)).json).toEqual({ unread: 1 });
    expect((await call("GET", "/api/v3/notifications", undefined, ri.auth)).json).toEqual([]);
    expect((await call("GET", "/api/v3/repos/acceptance/notes/notifications", undefined, al.auth)).json.length).toBe(1);
    expect((await call("PATCH", `/api/v3/notifications/threads/${t.id}`, undefined, al.auth)).status).toBe(205);
    expect((await call("GET", "/api/v3/notifications/count", undefined, al.auth)).json).toEqual({ unread: 0 });
    expect((await call("GET", "/api/v3/notifications", undefined, al.auth)).json).toEqual([]);
    expect((await call("GET", "/api/v3/notifications?all=true", undefined, al.auth)).json[0].unread).toBe(false);
    // A second comment makes the same thread unread again; marking all read clears it.
    await call("POST", `/api/repos/notes/reviews/${review.id}/comments`, { body: "still off" }, ri.auth);
    await until(() => call("GET", "/api/v3/notifications/count", undefined, al.auth), (r) => r.json.unread === 1, "unread again");
    expect((await call("PUT", "/api/v3/notifications", {}, al.auth)).status).toBe(202);
    expect((await call("GET", "/api/v3/notifications/count", undefined, al.auth)).json).toEqual({ unread: 0 });
    expect((await call("DELETE", `/api/v3/notifications/threads/${t.id}`, undefined, al.auth)).status).toBe(204);
    expect((await call("GET", "/api/v3/notifications?all=true", undefined, al.auth)).json).toEqual([]);
    expect((await call("GET", "/api/v3/notifications", undefined, {})).status).toBe(401);
  }, 2 * UNTIL_MS + 10_000);
});
