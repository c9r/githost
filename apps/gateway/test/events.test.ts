// Events, queues, webhooks and notifications (MODEL.md §5) in the Workers runtime.
import { constructed } from "./construct";
import type { QueueRetryOptions } from "@cloudflare/workers-types";
import {
  SELF,
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import worker from "../src/index";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import type { Env } from "../src/env";
import {
  isOrgEvent,
  isRepoEvent,
  type OrgEvent,
  type QueueBody,
  type RepoEvent,
  type RepoRef,
  setRepoIdentity,
  storedEvent,
} from "../src/events/emit";
import type { JsonObject } from "../src/json";
import type { SearchMessage } from "../src/search/seam";
import type { Readers } from "../src/events/feed";
import { fakeBatch, fakeMessage } from "./batch";
import { stringMatching } from "./matchers";
import { envWith, NO_DIRECTORY, sink, tenantAnswering } from "./env-with";
import { ROUTE_SENDS, ROUTER_BATCH, ROUTES, router } from "../src/events/queue";
import { catchUpDelay, notifyConsumer } from "../src/events/notify";
import { MAX_TEAM_MENTIONS, mentions, teamMentions } from "../src/issues/store";
import {
  backoff,
  DEFAULT_BACKOFF,
  deliveryConsumer,
  sign,
} from "../src/hooks/deliver";
import { hookTargetRefusal } from "../src/hooks/target";
import type { DeliveryMessage } from "../src/hooks/store";

const ADMIN = { authorization: "Bearer test-admin" };
const A = "a".repeat(40);
const B = "b".repeat(40);

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text !== "" ? JSON.parse(text) : null) as T,
    headers: res.headers,
  };
}

/**
 * Poll until `ok`, up to UNTIL_MS: queue hops (router → index or notify → inbox) run on the
 * runtime's own schedule, slower under a loaded shared gate. A test that polls sets its own
 * timeout above UNTIL_MS times its polls, so a slow hop waits instead of failing at vitest's 5 s.
 */
const UNTIL_MS = 20_000;
async function until<T>(
  f: () => Promise<T>,
  ok: (v: T) => boolean,
  what = "condition",
): Promise<T> {
  const end = Date.now() + UNTIL_MS;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end)
      throw new Error(`${what}: not reached after ${UNTIL_MS} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** One notification thread, as the inbox lists it. */
interface Thread {
  id: string;
  reason: string;
  unread: boolean;
  repository: { html_url: string };
}

async function principal(name: string) {
  const r = await call<{ token: string }>("POST", "/api/principals", {
    name,
    kind: "agent",
  });
  expect(r.status).toBe(201);
  return { name, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** An event with the fields a routing test doesn't look at filled in. */
const repoEvent = (
  e: Pick<RepoEvent, "type" | "payload"> & Partial<RepoEvent>,
): RepoEvent => ({
  seq: 1,
  id: "r:1",
  repo: { id: 1, full_name: "o/r", visibility: "private" },
  action: null,
  actor: { id: 0, login: "o", type: "User" },
  at: new Date().toISOString(),
  ...e,
});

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
    const e = envWith({
      accounts: NO_DIRECTORY,
      TENANT: tenantAnswering((xs) =>
        Object.fromEntries(xs.map((x) => [x.repo, x.logins])),
      ),
      NotifyDeliverQueue: sink(out),
    });
    const ev = (self: boolean): RepoEvent => ({
      seq: 1,
      id: `n:${self}`,
      repo: { id: 1, full_name: "acceptance/n", visibility: "private" },
      type: "workflow_run",
      action: "completed",
      actor: { id: 0, login: "trig", type: "Bot" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: {
          type: "CheckSuite",
          title: "ci #1 failed on main",
          url: "/x",
        },
        participants: [
          { login: "trig", reason: "ci_activity", self },
          { login: "other", reason: "author" },
        ],
      },
    });
    await notifyConsumer(
      fakeBatch("githost-notify", [fakeMessage(ev(false), 1)]),
      e,
    );
    // The actor isn't told, but its own change is a look (events/slots.ts).
    expect(out.map((d) => [d.login, d.reason])).toEqual([
      ["other", "author"],
      ["trig", undefined],
    ]);
    out.length = 0;
    await notifyConsumer(
      fakeBatch("githost-notify", [fakeMessage(ev(true), 1)]),
      e,
    );
    // Deliveries go out in recipient order (events/notify.ts keyOf).
    expect(out.map((d) => [d.login, d.reason])).toEqual([
      ["other", "author"],
      ["trig", "ci_activity"],
    ]);
    out.length = 0;
    // An app (the record pass's `githost`, when it can't tell who pushed) has no Inbox: no look.
    await notifyConsumer(
      fakeBatch("githost-notify", [
        fakeMessage(
          {
            ...ev(false),
            id: "n:app",
            actor: { id: 0, login: "githost", type: "Bot", kind: "app" },
          },
          1,
        ),
      ]),
      e,
    );
    expect(out.map((d) => [d.login, d.reason])).toEqual([
      ["other", "author"],
      ["trig", "ci_activity"],
    ]);
    out.length = 0;
    // `@trig` typed by `Trig` is still the actor's own act: a look, not a mention.
    await notifyConsumer(
      fakeBatch("githost-notify", [
        fakeMessage(
          {
            ...ev(false),
            id: "n:case",
            actor: { id: 0, login: "Trig", type: "Bot" },
            notify: {
              subject: { type: "Issue", number: 1, title: "t", url: "/x" },
              participants: [
                { login: "trig", reason: "mention" },
                { login: "other", reason: "author" },
              ],
            },
          },
          1,
        ),
      ]),
      e,
    );
    expect(out.map((d) => [d.login.toLowerCase(), d.reason])).toEqual([
      ["other", "author"],
      ["trig", undefined],
    ]);
  });

  it("notify carries who made an agent actor, in the same directory batch (a delegation's push names it)", async () => {
    const out: { login: string; actor?: { login: string; owner?: string } }[] =
      [];
    const statements: unknown[][] = [];
    const directory: typeof NO_DIRECTORY = {
      withSession: () => ({
        prepare: () => ({ bind: () => ({}) }),
        batch: async (xs) => {
          statements.push(xs);
          return [
            { results: [] },
            { results: [] },
            { results: [{ login: "builder-7", owner: "maya" }] },
          ];
        },
      }),
    };
    const e = envWith({
      accounts: directory,
      TENANT: tenantAnswering((xs) =>
        Object.fromEntries(xs.map((x) => [x.repo, x.logins])),
      ),
      NotifyDeliverQueue: sink(out),
    });
    const ev: RepoEvent = {
      seq: 1,
      id: "d:1",
      repo: { id: 1, full_name: "acceptance/d", visibility: "private" },
      type: "decision",
      action: "decided",
      actor: { id: 0, login: "builder-7", type: "Bot", kind: "agent" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: { type: "Issue", number: 1, title: "Cache?", url: "/x" },
        participants: [{ login: "maya", reason: "delegated" }],
      },
    };
    await notifyConsumer(fakeBatch("githost-notify", [fakeMessage(ev, 1)]), e);
    expect(statements.length, "one directory batch").toBe(1);
    expect(out.find((d) => d.login === "maya")?.actor).toEqual({
      login: "builder-7",
      type: "Bot",
      owner: "maya",
    });
  });

  it("notify expands @org/team participants (team_mention) through the same tenant call; direct reasons win", async () => {
    const out: { login: string; reason: string }[] = [];
    const calls: unknown[] = [];
    const e = envWith({
      accounts: NO_DIRECTORY,
      TENANT: tenantAnswering((xs) => {
        calls.push(xs);
        const r: Readers = Object.fromEntries(
          xs.map((x) => [x.repo, x.logins]),
        );
        r.teams = { t: { "acme/docs": ["ann", "bob", "me"] } };
        return r;
      }),
      NotifyDeliverQueue: sink(out),
    });
    const ev: RepoEvent = {
      seq: 1,
      id: "t:1",
      repo: { id: 1, full_name: "acceptance/t", visibility: "private" },
      type: "issue_comment",
      action: "created",
      actor: { id: 0, login: "me", type: "User" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: { type: "Issue", number: 1, title: "t", url: "/x" },
        participants: [
          { login: "ann", reason: "author" },
          { login: "acme/docs", reason: "team_mention" },
        ],
      },
    };
    await notifyConsumer(fakeBatch("githost-notify", [fakeMessage(ev, 1)]), e);
    expect(calls).toEqual([
      [
        {
          repo: "t",
          seq: 1,
          logins: ["ann"],
          teams: ["acme/docs"],
          actor: "me",
        },
      ],
    ]);
    // ann keeps "author"; bob hears as a team member; the actor never hears their own mention.
    expect(out.map((d) => [d.login, d.reason])).toEqual([
      ["ann", "author"],
      ["bob", "team_mention"],
      ["me", undefined],
    ]);
  });

  it("notify waits (retries) while the tenant hasn't applied a repository's earlier events, then delivers", async () => {
    const out: { login: string }[] = [];
    let applied = 0;
    const e = envWith({
      accounts: NO_DIRECTORY,
      TENANT: tenantAnswering((xs) => {
        const r: Readers = {};
        for (const x of xs)
          if (x.seq !== undefined && applied < x.seq - 1)
            (r.behind ??= []).push(x.repo);
          else r[x.repo] = applied > 0 ? x.logins : [];
        return r;
      }),
      NotifyDeliverQueue: sink(out),
    });
    const ev: RepoEvent = {
      seq: 3,
      id: "w:3",
      repo: { id: 1, full_name: "acceptance/w", visibility: "private" },
      type: "issue_comment",
      action: "created",
      actor: { id: 0, login: "a", type: "User" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: { type: "Issue", number: 1, title: "t", url: "/x" },
        participants: [{ login: "author", reason: "author" }],
      },
    };
    const m = fakeMessage(ev, 1);
    await notifyConsumer(fakeBatch("githost-notify", [m]), e);
    expect([m.retried, out.map((d) => d.login)]).toEqual([
      { delaySeconds: 2 },
      [],
    ]);
    applied = 2;
    const again = fakeMessage(ev, 2);
    await notifyConsumer(fakeBatch("githost-notify", [again]), e);
    expect([again.retried, out.map((d) => d.login)]).toEqual([
      null,
      // In recipient order (events/notify.ts keyOf): the actor's look, then the author.
      ["a", "author"],
    ]);
  });

  it("notify's wait for the tenant grows, and ends: past CATCH_UP_TRIES it delivers to the readers known", async () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(catchUpDelay)).toEqual([
      2, 4, 8, 16, 30, 30, 30,
    ]);
    const out: { login: string }[] = [];
    const asked: (number | undefined)[] = [];
    const e = envWith({
      accounts: NO_DIRECTORY,
      // An index that never catches up: every ask with a seq is behind.
      TENANT: tenantAnswering((xs) => {
        const r: Readers = {};
        for (const x of xs) {
          asked.push(x.seq);
          if (x.seq !== undefined) (r.behind ??= []).push(x.repo);
          else r[x.repo] = x.logins;
        }
        return r;
      }),
      NotifyDeliverQueue: sink(out),
    });
    const ev: RepoEvent = {
      seq: 9,
      id: "g:9",
      repo: { id: 1, full_name: "acceptance/g", visibility: "private" },
      type: "issue_comment",
      action: "created",
      actor: { id: 0, login: "a", type: "User" },
      at: new Date().toISOString(),
      payload: {},
      notify: {
        subject: { type: "Issue", number: 1, title: "t", url: "/x" },
        participants: [{ login: "author", reason: "author" }],
      },
    };
    const seventh = fakeMessage(ev, 7);
    await notifyConsumer(fakeBatch("githost-notify", [seventh]), e);
    expect([seventh.retried, out.length]).toEqual([{ delaySeconds: 30 }, 0]);
    const eighth = fakeMessage(ev, 8);
    await notifyConsumer(fakeBatch("githost-notify", [eighth]), e);
    expect([eighth.retried, asked, out.map((d) => d.login)]).toEqual([
      null,
      [9, undefined],
      ["a", "author"],
    ]);
  });

  it("org events (repo null) go to the index only", async () => {
    const sent = {
      index: [] as QueueBody[],
      ci: [] as QueueBody[],
      collab: [] as QueueBody[],
      notify: [] as QueueBody[],
      hooks: [] as QueueBody[],
      search: [] as (QueueBody | SearchMessage)[],
    };
    const e = envWith({
      INDEX_QUEUE: sink(sent.index),
      CI_QUEUE: sink(sent.ci),
      COLLAB_QUEUE: sink(sent.collab),
      NOTIFY_QUEUE: sink(sent.notify),
      HOOKS_QUEUE: sink(sent.hooks),
      SEARCH_INDEX: sink(sent.search),
    });
    const org: OrgEvent = {
      seq: 1,
      id: "org:7:1",
      repo: null,
      organization: { id: 7, login: "acme" },
      type: "membership",
      action: "added",
      actor: { id: 0, login: "o", type: "User" },
      at: new Date().toISOString(),
      payload: { scope: "team", member: { login: "m" }, team: { slug: "t" } },
    };
    const push: RepoEvent = {
      seq: 1,
      id: "1:1",
      repo: { id: 1, full_name: "acme/r", visibility: "private" },
      type: "push",
      action: null,
      actor: { id: 0, login: "o", type: "User" },
      at: new Date().toISOString(),
      payload: {
        ref: "refs/heads/main",
        default_branch: "main",
        deleted: false,
      },
    };
    await router(
      fakeBatch<QueueBody>("githost-events", [
        fakeMessage(org, 1),
        fakeMessage(push, 1),
      ]),
      e,
    );
    expect(sent.index).toEqual([org, push]);
    expect(sent.hooks).toEqual([push]);
    expect(sent.ci).toEqual([push]);
    expect(sent.search).toEqual([push]);
  });

  it("ci gets pushes, pull requests and merge groups (the merge queue's required checks)", () => {
    const wants = ROUTES.find((r) => r.binding === "CI_QUEUE")!.wants;
    const ev = (type: string) => repoEvent({ type, payload: {} });
    expect(
      ["push", "pull_request", "merge_group", "issues", "check_run"].map((t) =>
        wants(ev(t)),
      ),
    ).toEqual([true, true, true, false, false]);
  });

  it("collab gets only pushes that name outgoing fork pull requests", () => {
    const wants = ROUTES.find((r) => r.binding === "COLLAB_QUEUE")!.wants;
    const push = (payload: JsonObject) => repoEvent({ type: "push", payload });
    expect(
      wants(
        push({
          ref: "refs/heads/f",
          outgoing_pulls: [{ base: "acceptance/up", number: 3 }],
        }),
      ),
    ).toBe(true);
    expect(wants(push({ ref: "refs/heads/f", outgoing_pulls: [] }))).toBe(
      false,
    );
    expect(wants(push({ ref: "refs/heads/f" }))).toBe(false);
    expect(
      wants(
        repoEvent({
          type: "pull_request",
          payload: { outgoing_pulls: [{ base: "x", number: 1 }] },
        }),
      ),
    ).toBe(false);
  });

  it("collab gets pushes that move the default branch, and public repositories' outgoing references", () => {
    const wants = ROUTES.find((r) => r.binding === "COLLAB_QUEUE")!.wants;
    const push = (payload: JsonObject) => repoEvent({ type: "push", payload });
    const main = {
      ref: "refs/heads/main",
      default_branch: "main",
      created: false,
      deleted: false,
    };
    expect(wants(push({ ...main, outgoing_pulls: [] }))).toBe(true);
    expect(wants(push({ ...main, ref: "refs/heads/topic" }))).toBe(false);
    expect(wants(push({ ...main, created: true }))).toBe(false);
    expect(wants(push({ ...main, deleted: true }))).toBe(false);
    expect(wants(push({ ...main, ref: "refs/tags/main" }))).toBe(false);
    const xref = (visibility: RepoRef["visibility"]) =>
      repoEvent({
        type: "collab.cross_reference_out",
        repo: { id: 1, full_name: "o/r", visibility },
        payload: { refs: [{ repo: "o/r", number: 1 }] },
      });
    expect(wants(xref("public"))).toBe(true);
    expect(wants(xref("private"))).toBe(false);
    const del = (payload: JsonObject) =>
      repoEvent({ type: "repository", action: "deleted", payload });
    expect(
      wants(
        del({
          fork_links: {
            outgoing_pulls: [{ base: "o/r", base_key: "r1", number: 1 }],
            incoming_forks: [],
            truncated: false,
          },
        }),
      ),
    ).toBe(true);
    expect(
      wants(
        del({
          fork_links: {
            outgoing_pulls: [],
            incoming_forks: [{ repo: "o/f", key: "r2" }],
            truncated: true,
          },
        }),
      ),
    ).toBe(true);
    expect(wants(del({}))).toBe(false);
  });

  it("router: a production batch of the largest messages goes whole, in ≤ ROUTE_SENDS sendBatches a route; past that, the rest is retried", async () => {
    const big = (i: number) =>
      fakeMessage<QueueBody>({
        seq: i,
        id: `big:${i}`,
        repo: { id: undefined, full_name: "big", visibility: "private" },
        type: "push",
        action: null,
        actor: { id: 0, login: "x", type: "Bot", kind: "agent" },
        at: new Date().toISOString(),
        payload: {
          ref: "refs/heads/x",
          before: A,
          after: B,
          pad: "x".repeat(119_000),
        },
      });
    const sends: Record<string, number[]> = {};
    const fakes = Object.fromEntries(
      ROUTES.map((r) => [
        r.binding,
        {
          sendBatch: async (xs: unknown[]) =>
            void (sends[r.binding] ??= []).push(xs.length),
        },
      ]),
    );
    const re = { ...env, ...fakes };
    const ms = Array.from({ length: ROUTER_BATCH }, (_, i) => big(i));
    await router(fakeBatch("githost-events", ms), re);
    expect(ms.filter((m) => m.retried !== null)).toEqual([]);
    expect(sends.INDEX_QUEUE).toEqual([2, 2]);
    for (const n of Object.values(sends))
      expect(n.length).toBeLessThanOrEqual(ROUTE_SENDS);
    // A local batch (larger than production's) of them: what fits goes, the rest comes back.
    for (const k of Object.keys(sends)) delete sends[k];
    const more = Array.from({ length: 7 }, (_, i) => big(10 + i));
    await router(fakeBatch("githost-events", more), re);
    expect(more.map((m) => m.retried)).toEqual([
      ...Array<null>(4).fill(null),
      ...Array<QueueRetryOptions>(3).fill({ delaySeconds: 1 }),
    ]);
    expect(sends.INDEX_QUEUE).toEqual([2, 2]);
  });

  it("every queue handler stays within the subrequest budget: a configured batch through the router", async () => {
    const ev = (seq: number): RepoEvent => ({
      seq,
      id: `bud:${seq}`,
      repo: { id: undefined, full_name: "bud", visibility: "private" },
      type: "push",
      action: null,
      actor: { id: 0, login: "x", type: "Bot", kind: "agent" },
      at: new Date().toISOString(),
      payload: { ref: "refs/heads/main", before: A, after: B },
    });
    const batch = createMessageBatch<QueueBody>(
      "githost-events",
      Array.from({ length: ROUTER_BATCH }, (_, i) => ({
        id: `m${i}`,
        timestamp: new Date(),
        attempts: 1,
        body: ev(i + 1),
      })),
    );
    const ctx = createExecutionContext();
    await worker.queue(batch, env);
    const r = await getQueueResult(batch, ctx);
    expect(r.outcome).toBe("ok");
    expect(r.retryMessages).toEqual([]);
  });

  it(
    "the index fetches truncated payloads back, at most REFETCH per batch",
    async () => {
      await call("POST", "/api/repos", { name: "trunc", writers: [] });
      const big = "y".repeat(130_000);
      const stub = await constructed(repoStub(env, "acceptance/trunc"));
      const { review } = await stub.propose(
        { repo: "trunc", name: "admin", kind: "admin" },
        {
          target: "refs/heads/main",
          topic: "",
          head: A,
          title: "t",
          description: null,
          reason: "api",
        },
      );
      // The Repo DO write POST …/issues/:n/comments makes (that route caps a body at 65,536 characters).
      expect(
        "ok" in
          (await stub.collab(
            { repo: "trunc", name: "admin", kind: "admin" },
            { op: "comment", n: review.id, body: big },
          )),
      ).toBe(true);
      const f = await until(
        () =>
          call<{ events: { body: string }[] }>(
            "GET",
            "/api/events?repo=trunc&types=issue_comment",
          ),
        (r) => r.json.events.length === 1,
        "the index has the event",
      );
      // Fetched back whole, then slimmed for the feed (FEED_TEXT): the whole body is the
      // repository's own events' (GET /repos/:o/:r/events, from the Repo DO).
      expect(f.json.events[0]?.body).toBe(`${big.slice(0, 279)}…`);
      const v3 = await call(
        "GET",
        "/api/v3/repos/acceptance/trunc/events?per_page=100",
      );
      expect(v3.status).toBe(200);
      // No review.* events (removed in v0.3.0); the issue_comment carries the body.
      const list = v3.json as {
        type: string;
        payload: { body?: string; comment?: { body?: string } };
      }[];
      expect(
        list.filter((x) => x.type.startsWith("Review")).map((x) => x.type),
      ).toEqual([]);
      const whole = list.find(
        (x) =>
          (x.payload.comment?.body ?? x.payload.body)?.startsWith("yyy") ===
          true,
      );
      expect(
        (whole?.payload.comment?.body ?? whole?.payload.body)?.length,
      ).toBe(130_000);
      // Twelve truncated events in one batch (twice the configured size): REFETCH fetched back, the rest retried later.
      const ms = Array.from({ length: 12 }, (_, i) =>
        fakeMessage<QueueBody>({
          ...(f.json.events[0] as object),
          seq: 1000 + i,
          id: `x:${i}`,
          type: "issue_comment",
          action: "created",
          repo: { id: undefined, full_name: "trunc", visibility: "private" },
          actor: { id: 0, login: "admin", type: "User" },
          at: new Date().toISOString(),
          payload: { truncated: true },
        }),
      );
      const { indexConsumer, REFETCH } = await import("../src/events/queue");
      await indexConsumer(fakeBatch("githost-index", ms), env);
      expect(ms.filter((m) => m.retried !== null).length).toBe(12 - REFETCH);
    },
    UNTIL_MS + 10_000,
  );
});

describe("org mentions, end to end", () => {
  it(
    "an org owner with no direct grant who is @mentioned gets the thread",
    async () => {
      const owner = await call<{ token: string }>("POST", "/api/users", {
        login: "own-ev",
      });
      const writer = await call<{ token: string }>("POST", "/api/users", {
        login: "wri-ev",
      });
      const oa = { authorization: `Bearer ${owner.json.token}` };
      const wa = { authorization: `Bearer ${writer.json.token}` };
      expect(
        (await call("POST", "/api/orgs", { login: "org-ev" }, oa)).status,
      ).toBe(201);
      expect(
        (await call("PATCH", "/api/orgs/org-ev", { baseRole: "none" }, oa))
          .status,
      ).toBe(200);
      const r = await call(
        "POST",
        "/api/repos",
        { owner: "org-ev", name: "inbox" },
        oa,
      );
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      // Invited, and accepting (threat review H6).
      const inv = await call<{ invitation: { id: number } }>(
        "PUT",
        "/api/repos/org-ev%2Finbox/grants/wri-ev",
        { role: "write" },
        oa,
      );
      expect(inv.status, JSON.stringify(inv.json)).toBe(201);
      expect(
        (
          await call(
            "PATCH",
            `/api/v3/user/repository_invitations/${inv.json.invitation.id}`,
            undefined,
            wa,
          )
        ).status,
      ).toBe(204);
      const i = await call(
        "POST",
        "/api/v3/repos/org-ev/inbox/issues",
        {
          title: "Owner, please look",
          body: "@own-ev the release notes need your sign-off",
        },
        wa,
      );
      expect(i.status, JSON.stringify(i.json)).toBe(201);
      const list = await until(
        () =>
          call<{ subject: { title: string } }[]>(
            "GET",
            "/api/v3/notifications",
            undefined,
            oa,
          ),
        (x) =>
          Array.isArray(x.json) &&
          x.json.some((t) => t.subject.title === "Owner, please look"),
        "the org owner's inbox has the thread",
      );
      expect(
        list.json.find((t) => t.subject.title === "Owner, please look"),
      ).toMatchObject({
        reason: "mention",
        repository: { full_name: "org-ev/inbox" },
      });
    },
    2 * UNTIL_MS + 10_000,
  );
});

describe("webhooks", () => {
  it("REST: create, list, edit, read config, refuse readers, delete", async () => {
    const rita = await principal("hook-rita");
    expect(
      (
        await call("POST", "/api/repos", {
          name: "hooked",
          writers: [],
          readers: ["hook-rita"],
        })
      ).status,
    ).toBe(201);
    const P = "/api/v3/repos/acceptance/hooked/hooks";
    const bad = await call("POST", P, { config: { url: "ftp://x" } });
    expect(bad.status).toBe(422);
    const c = await call<{ id: number; deliveries_url: string }>("POST", P, {
      name: "web",
      active: false,
      events: ["push"],
      config: {
        url: "http://hooks.example.com/hook",
        content_type: "json",
        secret: "s3",
      },
    });
    expect(c.status).toBe(201);
    expect(c.json).toMatchObject({
      type: "Repository",
      name: "web",
      active: false,
      events: ["push"],
      config: {
        url: "http://hooks.example.com/hook",
        content_type: "json",
        secret: "********",
      },
    });
    expect(c.json.deliveries_url).toMatch(
      /\/api\/v3\/repos\/acceptance\/hooked\/hooks\/\d+\/deliveries$/,
    );
    expect((await call("GET", P, undefined, rita.auth)).status).toBe(404);
    expect((await call<unknown[]>("GET", P)).json.length).toBe(1);
    const e = await call<{ events: string[] }>("PATCH", `${P}/${c.json.id}`, {
      add_events: ["pull_request"],
      remove_events: ["push"],
    });
    expect(e.json.events).toEqual(["pull_request"]);
    expect((await call("GET", `${P}/${c.json.id}/config`)).json).toEqual({
      content_type: "json",
      insecure_ssl: "0",
      url: "http://hooks.example.com/hook",
      secret: "********",
    });
    expect((await call("DELETE", `${P}/${c.json.id}`)).status).toBe(204);
    expect((await call("GET", `${P}/${c.json.id}`)).status).toBe(404);
  });

  it("refuses webhook targets inside the operator's network, unless the operator allows them", async () => {
    const no = {};
    const ok = (u: string) => hookTargetRefusal(new URL(u), no);
    for (const u of [
      "http://127.0.0.1/x",
      "http://127.1/x",
      "http://2130706433/x",
      "http://0x7f000001/x",
      "http://0177.0.0.1/x",
      "http://0.0.0.0/x",
      "http://10.1.2.3/x",
      "http://172.16.0.1/x",
      "http://172.31.255.255/x",
      "http://192.168.1.1/x",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/x",
      "http://224.0.0.1/x",
      "http://[::1]/x",
      "http://[::]/x",
      "http://[fd00::1]/x",
      "http://[fe80::1]/x",
      "http://[::ffff:127.0.0.1]/x",
      "http://[::ffff:10.0.0.1]/x",
      "http://[64:ff9b::a00:1]/x",
      "http://[2002:a00:1::]/x",
      "http://localhost:8787/internal/packs/x",
      "http://LOCALHOST./x",
      "http://api.localhost/x",
      "http://printer.local/x",
      "http://gateway.internal/x",
      "http://intranet/x",
    ])
      expect(ok(u), u).not.toBeNull();
    for (const u of [
      "https://hooks.example.com/in",
      "http://203.0.113.0.example.org/x",
      "http://8.8.8.8/x",
      "http://172.32.0.1/x",
      "http://[2606:4700::1111]/x",
      "https://hooks.test:8443/a?b=c",
    ])
      expect(ok(u), u).toBeNull();
    expect(hookTargetRefusal(new URL("ftp://hooks.example.com/"), no)).toMatch(
      /http/,
    );
    // The operator's general setting: private targets allowed (an internal CI server).
    expect(
      hookTargetRefusal(new URL("http://10.1.2.3/x"), {
        WEBHOOK_PRIVATE_TARGETS: "allow",
      }),
    ).toBeNull();

    expect(
      (await call("POST", "/api/repos", { name: "hooktargets", writers: [] }))
        .status,
    ).toBe(201);
    const P = "/api/v3/repos/acceptance/hooktargets/hooks";
    for (const url of [
      "http://127.0.0.1:8787/internal/packs/x",
      "http://[::1]/",
      "http://169.254.169.254/",
      "http://localhost/",
    ]) {
      const r = await call<{ message: string }>("POST", P, {
        config: { url, content_type: "json" },
      });
      expect([r.status, r.json.message], url).toEqual([
        422,
        expect.stringMatching(/^Validation Failed: config\.url /),
      ]);
    }
    const h = await call<{ id: number }>("POST", P, {
      active: false,
      config: { url: "https://hooks.example.com/in", content_type: "json" },
    });
    expect(h.status).toBe(201);
    expect(
      (
        await call("PATCH", `${P}/${h.json.id}/config`, {
          url: "http://10.0.0.1/",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("PATCH", `${P}/${h.json.id}`, {
          config: { url: "http://192.168.0.1/" },
        })
      ).status,
    ).toBe(422);
  });

  it("a hook saved with an inside URL isn't delivered; responses are read only as far as the log keeps; errors name nothing", async () => {
    await call("POST", "/api/repos", { name: "inside", writers: [] });
    const stub = await constructed(repoStub(env, "acceptance/inside"));
    await stub.update(
      { repo: "inside", name: "pusher", kind: "agent" },
      [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }],
      false,
    );
    const first = await runInDurableObject(stub, (r: Repo) => r.event(1));
    assert(first !== undefined, "the push emitted no event 1");
    const seq = first.type === "push" ? 1 : 2;
    // Saved before this check existed (straight through the DO): refused at delivery, not retried.
    const inside = (await stub.createHook("acceptance/inside", {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: "http://127.0.0.1:8788/health",
        content_type: "json",
        insecure_ssl: "0",
        secret: null,
      },
    })) as { id: number };
    let sent = 0;
    let pulled = 0;
    let mode: "stream" | "throw" = "stream";
    const send = (async () => {
      sent++;
      if (mode === "throw")
        throw new Error("connect ECONNREFUSED 10.9.8.7:5432");
      // An endless body: the delivery must stop reading once the log has what it keeps.
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled++;
          c.enqueue(new Uint8Array(65536).fill(120));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const { HOOK_BACKOFF: _backoff, ...e } = env;
    const msg = (hook: number, guid: string): DeliveryMessage => ({
      repo: "acceptance/inside",
      hook,
      seq,
      event: "push",
      action: null,
      guid,
    });
    const m1 = fakeMessage(
      msg(inside.id, "21111111-2222-5333-8444-555555555555"),
      1,
    );
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m1]), e, send);
    expect([sent, m1.acked, m1.retried]).toEqual([0, true, null]);
    const D = `/api/v3/repos/acceptance/inside/hooks/${inside.id}/deliveries`;
    expect((await call<unknown[]>("GET", D)).json[0]).toMatchObject({
      status_code: 0,
      status: stringMatching(/^refused: the URL is not a public address/),
    });
    // The operator allows private targets: delivered; an endless body is cut at the excerpt.
    await deliveryConsumer(
      fakeBatch("githost-hook-deliveries", [
        fakeMessage(msg(inside.id, "31111111-2222-5333-8444-555555555555"), 1),
      ]),
      { ...e, WEBHOOK_PRIVATE_TARGETS: "allow" },
      send,
    );
    expect(sent).toBe(1);
    expect(pulled).toBeLessThan(8);
    const full = (
      await call<{ response: { payload: string } }>(
        "GET",
        `${D}/${(await call<{ id: number }[]>("GET", D)).json[0]?.id}`,
      )
    ).json;
    expect(full.response.payload.length).toBe(4096);
    // A connection error says only that it failed: not which port or host answered.
    const pub = (await stub.createHook("acceptance/inside", {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: "https://hooks.example.com/in",
        content_type: "json",
        insecure_ssl: "0",
        secret: null,
      },
    })) as { id: number };
    mode = "throw";
    const m3 = fakeMessage(
      msg(pub.id, "41111111-2222-5333-8444-555555555555"),
      1,
    );
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m3]), e, send);
    expect(m3.retried).toEqual({ delaySeconds: 60 });
    const last = (
      await call<{ status: string }[]>(
        "GET",
        `/api/v3/repos/acceptance/inside/hooks/${pub.id}/deliveries`,
      )
    ).json[0];
    expect(last?.status).toBe("failed to connect");
  });

  it("delivers signed, GitHub-shaped requests; retries 5xx with backoff, gives up after five; logs every attempt", async () => {
    await call("POST", "/api/repos", { name: "deliv", writers: [] });
    const stub = await constructed(repoStub(env, "acceptance/deliv"));
    // Created inactive through the DO (no ping), then the push event is delivered to it.
    await stub.update(
      { repo: "deliv", name: "pusher", kind: "agent" },
      [{ ref: "refs/heads/main", old: "0".repeat(40), new: A }],
      false,
    );
    const h = (await stub.createHook("acceptance/deliv", {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: "http://hooks.test/in",
        content_type: "json",
        insecure_ssl: "0",
        secret: "topsecret",
      },
    })) as { id: number };
    const first = await runInDurableObject(stub, (r: Repo) => r.event(1));
    assert(first !== undefined, "the push emitted no event 1");
    const seq = first.type === "push" ? 1 : 2;
    const msg: DeliveryMessage = {
      repo: "acceptance/deliv",
      hook: h.id,
      seq,
      event: "push",
      action: null,
      guid: "11111111-2222-5333-8444-555555555555",
    };
    const seen: Request[] = [];
    let status = 502;
    const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response("nope", { status });
    }) as typeof fetch;
    const { HOOK_BACKOFF: _backoff, ...e } = env;
    // Attempt 1 fails: retried after 60 s.
    const m1 = fakeMessage(msg, 1);
    await deliveryConsumer(fakeBatch("githost-hook-deliveries", [m1]), e, send);
    expect(m1.retried).toEqual({ delaySeconds: 60 });
    const [req] = seen;
    assert(req !== undefined, "no request sent");
    const body = await req.clone().text();
    expect(req.headers.get("x-github-event")).toBe("push");
    expect(req.headers.get("x-github-delivery")).toBe(msg.guid);
    expect(req.headers.get("x-github-hook-id")).toBe(String(h.id));
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("x-hub-signature-256")).toBe(
      await sign("topsecret", body),
    );
    const payload = JSON.parse(body) as { repository: unknown };
    expect(payload).toMatchObject({
      ref: "refs/heads/main",
      before: "0".repeat(40),
      after: A,
      created: true,
      deleted: false,
      sender: { login: "pusher", type: "Bot" },
    });
    expect(payload.repository).toMatchObject({
      name: "deliv",
      full_name: "acceptance/deliv",
      private: true,
    });
    // Attempts 2..5 back off 5 m, 30 m, 2 h, 6 h; the sixth gives up.
    for (const [attempt, delay] of [
      [2, 300],
      [3, 1800],
      [4, 7200],
      [5, 21600],
    ]) {
      const m = fakeMessage(msg, attempt);
      await deliveryConsumer(
        fakeBatch("githost-hook-deliveries", [m]),
        e,
        send,
      );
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
    const log = (
      await call<{ id: number }[]>("GET", `${P}/deliveries?per_page=5`)
    ).json;
    expect(log.length).toBe(5);
    expect(log[0]).toMatchObject({
      guid: msg.guid,
      status_code: 200,
      event: "push",
      redelivery: false,
    });
    expect(log[1]).toMatchObject({ status_code: 404 });
    const page2 = await call("GET", `${P}/deliveries?per_page=5`);
    expect(page2.headers.get("link")).toMatch(/cursor=\d+.*rel="next"/);
    const one = (
      await call<{
        request: {
          payload: { after: string };
          headers: Record<string, string>;
        };
        response: unknown;
      }>("GET", `${P}/deliveries/${log[0]?.id}`)
    ).json;
    expect(one.request.payload.after).toBe(A);
    expect(one.request.headers["x-hub-signature-256"]).toMatch(/^sha256=/);
    expect(one.response).toMatchObject({ payload: "nope" });
    expect(
      (await call("POST", `${P}/deliveries/${log[0]?.id}/attempts`)).status,
    ).toBe(202);
    expect(
      (await call<{ last_response: unknown }>("GET", `${P}`)).json
        .last_response,
    ).toMatchObject({
      code: 200,
      status: "active",
    });
  });
});

describe("notifications", () => {
  it(
    "a comment reaches the review author's inbox, not the commenter's; read, count, done",
    async () => {
      const al = await principal("n-alice");
      const ri = await principal("n-rita");
      await call("POST", "/api/repos", {
        name: "notes",
        writers: ["n-alice"],
        readers: ["n-rita"],
      });
      const stub = await constructed(repoStub(env, "acceptance/notes"));
      const { review } = await stub.propose(
        { repo: "notes", name: "n-alice", kind: "agent" },
        {
          target: "refs/heads/main",
          topic: "",
          head: A,
          title: "Please look",
          description: null,
          reason: "api",
        },
      );
      expect(
        (
          await call(
            "POST",
            `/api/repos/notes/issues/${review.id}/comments`,
            { body: "looks off" },
            ri.auth,
          )
        ).status,
      ).toBe(201);
      const list = await until(
        () =>
          call<Thread[]>("GET", "/api/v3/notifications", undefined, al.auth),
        (r) => r.json.length === 1,
        "the author's inbox has the thread",
      );
      const t = list.json[0];
      assert(t !== undefined, "the inbox has no thread");
      // collab gives the author reason "comment" on a comment (issues/store.ts record()).
      expect(["author", "comment"]).toContain(t.reason);
      expect(t).toMatchObject({
        unread: true,
        subject: { title: "Please look", type: "PullRequest" },
        repository: { full_name: "acceptance/notes" },
      });
      expect(new URL(t.repository.html_url).pathname).toBe("/acceptance/notes");
      expect(
        (await call("GET", "/api/v3/notifications/count", undefined, al.auth))
          .json,
      ).toEqual({ unread: 1 });
      expect(
        (await call("GET", "/api/v3/notifications", undefined, ri.auth)).json,
      ).toEqual([]);
      expect(
        (
          await call<unknown[]>(
            "GET",
            "/api/v3/repos/acceptance/notes/notifications",
            undefined,
            al.auth,
          )
        ).json.length,
      ).toBe(1);
      expect(
        (
          await call(
            "PATCH",
            `/api/v3/notifications/threads/${t.id}`,
            undefined,
            al.auth,
          )
        ).status,
      ).toBe(205);
      expect(
        (await call("GET", "/api/v3/notifications/count", undefined, al.auth))
          .json,
      ).toEqual({ unread: 0 });
      expect(
        (await call("GET", "/api/v3/notifications", undefined, al.auth)).json,
      ).toEqual([]);
      expect(
        (
          await call<Thread[]>(
            "GET",
            "/api/v3/notifications?all=true",
            undefined,
            al.auth,
          )
        ).json[0]?.unread,
      ).toBe(false);
      // A second comment makes the same thread unread again; marking all read clears it.
      await call(
        "POST",
        `/api/repos/notes/issues/${review.id}/comments`,
        { body: "still off" },
        ri.auth,
      );
      await until(
        () =>
          call<{ unread: number }>(
            "GET",
            "/api/v3/notifications/count",
            undefined,
            al.auth,
          ),
        (r) => r.json.unread === 1,
        "unread again",
      );
      expect(
        (await call("PUT", "/api/v3/notifications", {}, al.auth)).status,
      ).toBe(202);
      expect(
        (await call("GET", "/api/v3/notifications/count", undefined, al.auth))
          .json,
      ).toEqual({ unread: 0 });
      expect(
        (
          await call(
            "DELETE",
            `/api/v3/notifications/threads/${t.id}`,
            undefined,
            al.auth,
          )
        ).status,
      ).toBe(204);
      expect(
        (
          await call(
            "GET",
            "/api/v3/notifications?all=true",
            undefined,
            al.auth,
          )
        ).json,
      ).toEqual([]);
      expect(
        (await call("GET", "/api/v3/notifications", undefined, {})).status,
      ).toBe(401);
    },
    2 * UNTIL_MS + 10_000,
  );
});

describe("events from a DO with no identity", () => {
  it("a stored event goes out only once the repository has an identity; org and repo events are told apart on the wire", async () => {
    // A Repo DO nobody created through the API: no name, id or visibility in its meta.
    const stub = await constructed(repoStub(env, "acceptance/nameless-events"));
    await runInDurableObject(stub, (_r: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO repo_events (type, action, actor, at, payload, notify) VALUES ('push', NULL, ?, ?, '{}', NULL)",
        JSON.stringify({ id: 1, login: "pusher", type: "Bot", kind: "agent" }),
        Date.now(),
      );
      const seq = sql
        .exec<{ seq: number }>("SELECT max(seq) AS seq FROM repo_events")
        .one().seq;
      expect(storedEvent(sql, seq)).toBeUndefined();
      setRepoIdentity(sql, {
        full_name: "acceptance/nameless-events",
        id: 7,
        visibility: "private",
      });
      const e = storedEvent(sql, seq);
      assert(e !== undefined, "no event once the repository has an identity");
      expect(e.repo.full_name).toBe("acceptance/nameless-events");
      // As the queue delivers them: JSON, where an org event's repo is null.
      const wire = (b: RepoEvent | OrgEvent) =>
        JSON.parse(JSON.stringify(b)) as QueueBody;
      const org: OrgEvent = {
        ...e,
        repo: null,
        organization: { login: "org", id: 3 },
      };
      expect([isRepoEvent(wire(e)), isOrgEvent(wire(e))]).toEqual([
        true,
        false,
      ]);
      expect([isRepoEvent(wire(org)), isOrgEvent(wire(org))]).toEqual([
        false,
        true,
      ]);
    });
  });
});
