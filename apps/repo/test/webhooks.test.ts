// Repository webhooks in the Workers runtime: the Repo object's routes with a fake Tenant (roles
// from a map) and a fake webhooks port that records each send and name lookup, and the
// githost-hook-deliveries consumer with a fake send. Every call outside the object is counted
// against the route's or the consumer's bound. Covers main's checks (tests/parity/git.ts
// G-497..G-515): hooks:admin or 404, the hook's fields, the SSRF guard at create and before each
// send, the secret sealed and masked, MAX_HOOKS, the fan-out, signed delivery, retries and their
// backoff, the response excerpt, redelivery and its 422, and the log's caps.
import * as MembersOps from "../src/repo/members-ops.ts";
import * as Members from "../src/repo/members.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { issueOf } from "@githost/github-shapes/ids";
import { actOf, byOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { hubSignature } from "@githost/github-shapes/webhooks";
import * as AuditSql from "@githost/lib/audit-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { Principal, Sub } from "@githost/lib/claims";
import * as RecordEvent from "../src/events/record.ts";
import { RepoDomain } from "../src/repo/repo-domain.ts";
import { REPO_ROUTES } from "../src/repo/repo-routes.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Webhooks from "../src/webhooks/webhooks.ts";
import {
  ASKS_PER_HOUR,
  DELIVERY_KEEP_MS,
  FAILING_FOR_MS,
  KEEP_DELIVERIES,
  MAX_HOOKS,
  OFF_AFTER_FAILURES,
} from "../src/webhooks/webhooks.ts";
import {
  BACKOFF,
  RESPONSE_EXCERPT,
  processBatch,
  type DeliveryPorts,
} from "../src/webhooks/webhooks-queue.ts";
import {
  DELIVERY_SUBREQUESTS,
  WEBHOOKS_ROUTES,
} from "../src/webhooks/webhooks-routes.ts";
import * as WebhooksSql from "../src/webhooks/webhooks-sql.ts";
import type { Account } from "@githost/github-shapes/users";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesDeps from "../src/issues/issues-deps.ts";
import * as IssuesSubs from "../src/issues/issues-subs.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as ProtectionOps from "../src/protection/protection-ops.ts";
import type * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { recorded } from "../src/repo/acting.ts";

const OWNER = 11;
const STRANGER = 22;
const WRITER = 33;
const ADMIN = 44;
/** ADMIN's agent. */
const AGENT = 55;

const HOOK_URL = "https://hooks.example.com/githost";
const SECRET = "It's a Secret to Everybody";

type Stub = DurableObjectStub;

/** Run `fn` in the repository's object. */
function inObject<T>(
  stub: Stub,
  fn: (o: RepoDomain, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(
    stub,
    async (instance: unknown, state: DurableObjectState) => {
      if (!(instance instanceof RepoDomain))
        throw new Error("not a RepoDomain");
      return fn(instance, state);
    },
  );
}

/** What the fakes saw: Tenant role reads, sends, name lookups, in order. */
interface Calls {
  readonly log: string[];
  readonly sent: Webhooks.DeliveryMessage[];
  /** The engine's answer to each action it's asked; without one, it refuses. */
  readonly engine: Map<string, unknown>;
  readonly asked: {
    readonly action: string;
    readonly params: Readonly<Record<string, unknown>>;
  }[];
}

const ROLES: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map([
  [WRITER, "write"],
  [ADMIN, "admin"],
]);

const PEOPLE: ReadonlyMap<number, Account> = new Map([
  [OWNER, { id: OWNER, login: "octo", type: "Organization" }],
  [ADMIN, { id: ADMIN, login: "ada", type: "User" }],
  [WRITER, { id: WRITER, login: "wren", type: "User" }],
  [AGENT, { id: AGENT, login: "ada/fixer", type: "Bot" }],
]);
const FORK = 900;

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(id) });

/** A signed-out caller, through api. */
const signedOut = (): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "collab", anonymous: true },
  });

const repoClaim = (sub: Sub): Promise<string> =>
  testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub });

let nextRepo = 7000;

/** A constructed, public `r<repoId>` owned by OWNER, its ports faked into `calls`. */
async function repository(): Promise<{
  stub: Stub;
  calls: Calls;
  repoId: number;
}> {
  nextRepo += 1;
  const repoId = nextRepo;
  const calls: Calls = { log: [], sent: [], engine: new Map(), asked: [] };
  const stub: Stub = env.RepoDomain.getByName("r" + String(repoId));
  await inObject(stub, (instance: RepoDomain) => {
    const real = instance.portsOf();
    instance.ports = {
      ...real,
      tenant: {
        ...real.tenant,
        role: async (_t, q) => {
          calls.log.push("role " + String(q.accountId));
          return {
            role: ROLES.get(q.accountId) ?? null,
            inside: (ROLES.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [],
            paths: [],
            countsAs: null,
            cappedBy: null,
            grantVersion: 0,
            grant: null,
            stopped: null,
            teams: [],
          };
        },
        settle: async () => {},
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      engine: {
        ...noEngine,
        code: async <T>(
          _granted: unknown,
          action: string,
          params: Readonly<Record<string, unknown>>,
        ) => {
          calls.log.push("engine " + action);
          calls.asked.push({ action, params });
          const answer = calls.engine.get(action);
          return answer === undefined
            ? { ok: false, status: 422, message: "Timeout" }
            : { ok: true, value: answer as T };
        },
      },
      webhooks: {
        send: async (messages) => {
          calls.log.push("send " + String(messages.length));
          calls.sent.push(...messages);
        },
        names: async (ids, forks) => {
          calls.log.push(
            [
              "names " + ids.join(","),
              ...forks.map((f) => "fork " + String(f)),
            ].join(" "),
          );
          return {
            people: new Map(
              ids.flatMap((id) => {
                const a = PEOPLE.get(id);
                return a === undefined ? [] : [[id, a] as const];
              }),
            ),
            forks: new Map(
              forks.includes(FORK)
                ? [
                    [
                      FORK,
                      {
                        id: FORK,
                        owner: "wren",
                        name: "hooked",
                        ownerId: WRITER,
                      },
                    ],
                  ]
                : [],
            ),
          };
        },
      },
    };
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await repoClaim({
          kind: "service",
          purpose: "construct",
          anonymous: true,
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "hooked",
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  calls.log.length = 0;
  return { stub, calls, repoId };
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function as(
  stub: Stub,
  who: number | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await stub.fetch("https://repo" + path, {
    method,
    headers: {
      Authorization:
        "Bearer " + (who === null ? await signedOut() : await sealOf(who)),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed };
}

function field(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;
}

function num(v: unknown): number {
  if (typeof v !== "number") throw new Error("not a number: " + String(v));
  return v;
}

function str(v: unknown): string {
  if (typeof v !== "string") throw new Error("not a string: " + String(v));
  return v;
}

function list(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error("not a list");
  return v;
}

/** The most subrequests a route of the table may make. */
function bound(method: string, path: string): number {
  const r = WEBHOOKS_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

/** What one route call cost outside the object: the Tenant's reads, sends and name lookups. */
function spent(calls: Calls): number {
  const n = calls.log.length;
  calls.log.length = 0;
  return n;
}

async function createHook(
  stub: Stub,
  write: Webhooks.Write,
  who = OWNER,
): Promise<Answer> {
  return as(stub, who, "POST", "/webhooks", write);
}

/** A hook made by OWNER; its id. */
async function hookId(stub: Stub, write: Webhooks.Write): Promise<number> {
  const a = await createHook(stub, write);
  expect(a.status).toBe(201);
  return num(field(a.body, "webhookId"));
}

/** Record `def` as the repository's write would, then drain the queue as its alarm does. */
async function recordAndDrain(
  stub: Stub,
  def: Parameters<typeof RecordEvent.event>[1],
): Promise<void> {
  await inObject(stub, async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    context.storage.transactionSync(() => {
      RecordEvent.event(context, def, Date.now(), byOf(context.sql));
    });
    // The webhook's turn may come an alarm after the event's own fan-out, which takes most of one's budget.
    const queued = () =>
      context.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'webhooks/fanout'",
        )
        .one().n;
    await instance.alarm();
    for (let i = 0; queued() > 0 && i < 10; i++) await instance.alarm();
  });
}

const PUSH: Parameters<typeof RecordEvent.event>[1] = {
  type: "refs.pushed",
  actor: { accountId: ADMIN, ownerId: null },
  subject: { kind: "ref", id: "refs/heads/main" },
  payload: { ref: "refs/heads/main", old: "a".repeat(40), new: "b".repeat(40) },
};

/** A batch of `messages` as the queue gives it, recording each ack and retry. */
function batchOf(
  bodies: readonly unknown[],
  attempts = 1,
): { batch: MessageBatch<unknown>; outcome: string[] } {
  const outcome: string[] = [];
  const messages: Message<unknown>[] = bodies.map((body, i) => ({
    id: String(i),
    timestamp: new Date(),
    body,
    attempts,
    ack: () => {
      outcome.push("ack");
    },
    retry: (o?: { delaySeconds?: number }) => {
      outcome.push("retry " + String(o?.delaySeconds ?? 0));
    },
  }));
  return {
    batch: {
      queue: "githost-hook-deliveries",
      messages,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      ackAll: () => undefined,
      retryAll: () => undefined,
    },
    outcome,
  };
}

interface Sends {
  readonly requests: { url: string; init: RequestInit }[];
  domainCalls: number;
}

/** The consumer's ports: the real RepoDomain, counted, and `answer` for each POST to a hook. */
function deliveryPorts(
  answer: (url: string, init: RequestInit) => Promise<Response>,
): { ports: DeliveryPorts; sends: Sends } {
  const sends: Sends = { requests: [], domainCalls: 0 };
  return {
    sends,
    ports: {
      domain: (repoId) => ({
        fetch: (input, init) => {
          sends.domainCalls += 1;
          return env.RepoDomain.getByName("r" + String(repoId)).fetch(
            input,
            init,
          );
        },
      }),
      send: (url, init) => {
        sends.requests.push({ url, init });
        return answer(url, init);
      },
      now: () => Date.now(),
    },
  };
}

const ok = (): Promise<Response> =>
  Promise.resolve(
    new Response("thanks", { status: 200, headers: { "x-seen": "yes" } }),
  );

function header(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

async function deliveries(stub: Stub, webhookId: number): Promise<unknown[]> {
  const a = await as(
    stub,
    OWNER,
    "GET",
    "/webhooks/" + String(webhookId) + "/deliveries",
  );
  expect(a.status).toBe(200);
  return list(field(a.body, "items"));
}

describe("who may see a repository's hooks (G-497, G-498)", () => {
  it("is hooks:admin; a writer, a stranger and a signed-out caller get Not Found", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL });
    const paths: [string, string, unknown][] = [
      ["GET", "/webhooks", undefined],
      ["POST", "/webhooks", { url: HOOK_URL }],
      ["GET", "/webhooks/" + String(id), undefined],
      ["PATCH", "/webhooks/" + String(id), { active: false }],
      ["DELETE", "/webhooks/" + String(id), undefined],
      ["POST", "/webhooks/" + String(id) + "/pings", undefined],
      ["GET", "/webhooks/" + String(id) + "/deliveries", undefined],
      ["GET", "/webhooks/" + String(id) + "/deliveries/1", undefined],
      ["POST", "/webhooks/" + String(id) + "/deliveries/1/attempts", undefined],
    ];
    for (const who of [WRITER, STRANGER, null])
      for (const [method, path, body] of paths) {
        const a = await as(stub, who, method, path, body);
        expect([method, path, who, a.status]).toEqual([method, path, who, 404]);
      }
    // Nothing was sent for any of them.
    expect(calls.sent.map((m) => m.event)).toEqual(["ping"]);
    calls.log.length = 0;
    // An admin who isn't the owner: one Tenant read.
    const listed = await as(stub, ADMIN, "GET", "/webhooks");
    expect(listed.status).toBe(200);
    expect(list(listed.body)).toHaveLength(1);
    expect(calls.log).toEqual(["role " + String(ADMIN)]);
  });

  it("answers 404 for a hook id that isn't a positive integer (G-509)", async () => {
    const { stub } = await repository();
    for (const id of ["0", "abc", "-1", "1.5", "99999999999999999999"])
      expect((await as(stub, OWNER, "GET", "/webhooks/" + id)).status).toBe(
        404,
      );
  });

  it("is not the consumer's: prepare and record refuse a person's seal", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, { url: HOOK_URL });
    for (const path of ["/prepare", "/deliveries"])
      expect(
        (await as(stub, OWNER, "POST", "/webhooks/" + String(id) + path, {}))
          .status,
      ).toBeGreaterThanOrEqual(400);
  });
});

describe("a hook's fields (G-500..G-507)", () => {
  it("refuses a URL that isn't public http(s), at create and on change (G-500..G-503)", async () => {
    const { stub } = await repository();
    const refused: [string, string][] = [
      ["not a url", "config.url is not a URL"],
      ["ftp://hooks.example.com/", "config.url must be http or https"],
      ["file:///etc/passwd", "config.url must be http or https"],
      [
        "http://169.254.169.254/latest/meta-data/",
        "config.url is not a public address",
      ],
      ["http://127.0.0.1:8080/", "config.url is not a public address"],
      ["http://2130706433/", "config.url is not a public address"],
      ["http://0x7f.1/", "config.url is not a public address"],
      ["http://10.1.2.3/", "config.url is not a public address"],
      ["http://172.16.0.1/", "config.url is not a public address"],
      ["http://192.168.1.1/", "config.url is not a public address"],
      ["http://100.64.0.1/", "config.url is not a public address"],
      ["http://224.0.0.1/", "config.url is not a public address"],
      ["http://198.18.0.1/", "config.url is not a public address"],
      ["http://[::1]/", "config.url is not a public address"],
      ["http://[::ffff:127.0.0.1]/", "config.url is not a public address"],
      ["http://[64:ff9b::a00:1]/", "config.url is not a public address"],
      ["http://[2002:a00:1::]/", "config.url is not a public address"],
      ["http://[fd00::1]/", "config.url is not a public address"],
      ["http://[fe80::1]/", "config.url is not a public address"],
      ["http://localhost/", "config.url must be a fully qualified name"],
      ["http://metadata/", "config.url must be a fully qualified name"],
      ["http://printer.local/", "config.url is not a public name"],
      ["http://db.internal/", "config.url is not a public name"],
      ["http://nas.home.arpa/", "config.url is not a public name"],
      [
        "https://x.example.com/" + "a".repeat(2048),
        "config.url is longer than 2048 characters",
      ],
    ];
    for (const [url, message] of refused) {
      const a = await createHook(stub, { url });
      expect([url, a.status, field(a.body, "message")]).toEqual([
        url,
        422,
        message,
      ]);
    }
    const id = await hookId(stub, { url: HOOK_URL });
    const a = await as(stub, OWNER, "PATCH", "/webhooks/" + String(id), {
      url: "http://169.254.169.254/",
    });
    expect(a.status).toBe(422);
    expect(list((await as(stub, OWNER, "GET", "/webhooks")).body)).toHaveLength(
      1,
    );
  });

  it("needs a URL, json or form, a secret of at most 1000, at most 100 well-formed events", async () => {
    const { stub } = await repository();
    expect((await createHook(stub, {})).status).toBe(422);
    expect(
      (
        await as(stub, OWNER, "POST", "/webhooks", {
          url: HOOK_URL,
          contentType: "xml",
        })
      ).status,
    ).toBe(400);
    expect(
      (await createHook(stub, { url: HOOK_URL, secret: "s".repeat(1001) }))
        .status,
    ).toBe(422);
    expect(
      (await createHook(stub, { url: HOOK_URL, events: ["Push"] })).status,
    ).toBe(422);
    expect(
      (await createHook(stub, { url: HOOK_URL, events: ["x".repeat(65)] }))
        .status,
    ).toBe(422);
    const many = Array.from(
      { length: 101 },
      (_, i) =>
        "e" + "a".repeat(i % 60) + "_" + String.fromCharCode(97 + (i % 26)),
    );
    expect(
      (await createHook(stub, { url: HOOK_URL, events: [...new Set(many)] }))
        .status,
    ).toBe(422);
    const made = await createHook(stub, {
      url: HOOK_URL,
      secret: "s".repeat(1000),
      events: ["push", "push", "issues"],
      contentType: "form",
    });
    expect(made.status).toBe(201);
    expect(field(made.body, "events")).toEqual(["push", "issues"]);
    expect(field(made.body, "config")).toEqual({
      url: HOOK_URL,
      contentType: "form",
      insecureSsl: false,
      hasSecret: true,
    });
  });

  it("never answers the secret, and keeps it sealed at rest (G-506)", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, secret: SECRET });
    for (const path of ["/webhooks", "/webhooks/" + String(id)]) {
      const text = JSON.stringify((await as(stub, OWNER, "GET", path)).body);
      expect(text).not.toContain(SECRET);
    }
    const stored = await inObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ secret: string }>("SELECT secret FROM webhooks")
          .one().secret,
    );
    expect(stored.startsWith("s1.c1.")).toBe(true);
    expect(stored).not.toContain(SECRET);
    // An empty secret removes it.
    const cleared = await as(stub, OWNER, "PATCH", "/webhooks/" + String(id), {
      secret: "",
    });
    expect(field(field(cleared.body, "config"), "hasSecret")).toBe(false);
  });

  it("adds and removes events, keeps what a PATCH leaves out, and deletes", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, {
      url: HOOK_URL,
      events: ["push"],
      secret: SECRET,
    });
    const path = "/webhooks/" + String(id);
    const a = await as(stub, OWNER, "PATCH", path, {
      addEvents: ["issues", "push"],
      removeEvents: ["push"],
      active: false,
    });
    expect(a.status).toBe(200);
    expect(field(a.body, "events")).toEqual(["issues"]);
    expect(field(a.body, "active")).toBe(false);
    expect(field(field(a.body, "config"), "hasSecret")).toBe(true);
    expect(field(a.body, "version")).toBe("2");
    expect((await as(stub, OWNER, "DELETE", path)).status).toBe(204);
    expect((await as(stub, OWNER, "GET", path)).status).toBe(404);
    expect((await as(stub, OWNER, "DELETE", path)).status).toBe(404);
  });

  it("writes who sent what where in the audit log, never a path or a secret", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    const path = "/webhooks/" + String(id);
    const url = "https://hooks.example.com/another-path";
    await as(stub, OWNER, "PATCH", path, { url, secret: SECRET });
    await as(stub, OWNER, "DELETE", path);
    const entries = await inObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 10)
          .map((r) => r.entry)
          .filter((e) => e.what === "webhook"),
    );
    const made = {
      webhookId: id,
      host: "hooks.example.com",
      events: ["push"],
      active: true,
      insecureSsl: false,
      hasSecret: false,
      version: "1",
    };
    const edited = { ...made, hasSecret: true, version: "2" };
    expect(entries.map((e) => [e.what, e.by?.id, e.before, e.after])).toEqual([
      ["webhook", OWNER, null, made],
      ["webhook", OWNER, made, edited],
      ["webhook", OWNER, edited, null],
    ]);
    const text = JSON.stringify(entries);
    expect(text).not.toContain("path");
    expect(text).not.toContain(SECRET);
  });

  it("says which hooks stood when the audit log began, by nobody", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    const entries = await inObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const { storage } = state;
        storage.sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'webhooks' AND version = 3",
        );
        applyAspectMigrations(storage, WebhooksSql.migrations);
        applyAspectMigrations(storage, WebhooksSql.migrations);
        // The repository's own making, then the hook's, then what stood.
        return AuditSql.selectAfter(storage.sql, 0, 10)
          .map((r) => r.entry)
          .filter((e) => e.what === "webhook")
          .slice(1);
      },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      by: null,
      from: { act: null, why: "already-there" },
      what: "webhook",
      before: null,
      after: { webhookId: id, host: "hooks.example.com" },
    });
  });

  it("holds at most MAX_HOOKS hooks (G-508)", async () => {
    const { stub } = await repository();
    for (let i = 0; i < MAX_HOOKS; i++)
      expect(
        (await createHook(stub, { url: HOOK_URL, active: false })).status,
      ).toBe(201);
    const a = await createHook(stub, { url: HOOK_URL });
    expect(a.status).toBe(422);
    expect(field(a.body, "message")).toBe(
      "a repository has at most 20 webhooks",
    );
  });
});

describe("routes' subrequests", () => {
  it("stay within each route's bound", async () => {
    const { stub, calls } = await repository();
    const check = async (
      who: number,
      method: string,
      path: string,
      pattern: string,
      body?: unknown,
    ): Promise<Answer> => {
      const a = await as(stub, who, method, path, body);
      expect(spent(calls)).toBeLessThanOrEqual(bound(method, pattern));
      return a;
    };
    const made = await check(ADMIN, "POST", "/webhooks", "/webhooks", {
      url: HOOK_URL,
    });
    const id = String(num(field(made.body, "webhookId")));
    const H = "/webhooks/:webhook_id(\\d+)";
    await check(ADMIN, "GET", "/webhooks", "/webhooks");
    await check(ADMIN, "GET", "/webhooks/" + id, H);
    await check(ADMIN, "PATCH", "/webhooks/" + id, H, { events: ["*"] });
    await check(ADMIN, "POST", "/webhooks/" + id + "/pings", H + "/pings");
    await check(
      ADMIN,
      "GET",
      "/webhooks/" + id + "/deliveries",
      H + "/deliveries",
    );
    await check(ADMIN, "DELETE", "/webhooks/" + id, H);
  });
});

describe("fan-out", () => {
  it("queues one send for an event, to the active hooks subscribed to it", async () => {
    const { stub, calls } = await repository();
    const push = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    const all = await hookId(stub, { url: HOOK_URL, events: ["*"] });
    await hookId(stub, { url: HOOK_URL, events: ["issues"] });
    await hookId(stub, { url: HOOK_URL, events: ["push"], active: false });
    calls.sent.length = 0;
    calls.log.length = 0;
    await recordAndDrain(stub, PUSH);
    expect(calls.log).toEqual(["send 2"]);
    expect(calls.sent.map((m) => [m.webhookId, m.event, m.action])).toEqual([
      [push, "push", null],
      [all, "push", null],
    ]);
    const guids = new Set(calls.sent.map((m) => m.guid));
    expect(guids.size).toBe(2);
  });

  it("queues nothing for a review ref, a hook's own change, or when no hook subscribes", async () => {
    const { stub, calls } = await repository();
    await hookId(stub, { url: HOOK_URL, events: ["issues"] });
    calls.sent.length = 0;
    calls.log.length = 0;
    await recordAndDrain(stub, PUSH);
    await recordAndDrain(stub, {
      ...PUSH,
      subject: { kind: "ref", id: "refs/reviews/1/head" },
      payload: {
        ref: "refs/reviews/1/head",
        old: "a".repeat(40),
        new: "b".repeat(40),
      },
    });
    expect(calls.log).toEqual([]);
    const queued = await inObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'webhooks/fanout'",
          )
          .one().n,
    );
    expect(queued).toBe(0);
  });
});

describe("delivery (G-512..G-515)", () => {
  it("signs the body with the hook's secret, sends it, and logs it; 3 subrequests a message", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, {
      url: HOOK_URL,
      events: ["push"],
      secret: SECRET,
    });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const [m] = calls.sent;
    if (m === undefined) throw new Error("nothing sent");
    const { ports, sends } = deliveryPorts(ok);
    calls.log.length = 0;
    const { batch, outcome } = batchOf([m]);
    await processBatch(env, batch, ports);
    expect(outcome).toEqual(["ack"]);
    // prepare's own name lookup is the object's, within its route's bound.
    expect(calls.log).toEqual([
      "engine compare",
      "engine commit",
      "names " + String(OWNER) + "," + String(ADMIN),
    ]);
    expect(calls.log.length).toBeLessThanOrEqual(
      bound("POST", "/webhooks/:webhook_id(\\d+)/prepare"),
    );
    expect(sends.domainCalls + sends.requests.length).toBe(
      DELIVERY_SUBREQUESTS,
    );
    const [req] = sends.requests;
    if (req === undefined) throw new Error("no request");
    expect(req.url).toBe(HOOK_URL);
    expect(req.init.redirect).toBe("manual");
    expect(req.init.signal).toBeInstanceOf(AbortSignal);
    const body = str(req.init.body);
    expect(header(req.init, "x-github-event")).toBe("push");
    expect(header(req.init, "x-github-delivery")).toBe(m.guid);
    expect(header(req.init, "x-hub-signature-256")).toBe(
      await hubSignature(body, SECRET),
    );
    expect(header(req.init, "x-hub-signature")).toBe(
      await hubSignature(body, SECRET, "SHA-1"),
    );
    const payload: unknown = JSON.parse(body);
    expect(field(payload, "ref")).toBe("refs/heads/main");
    expect(field(field(payload, "sender"), "login")).toBe("ada");
    expect(field(field(field(payload, "repository"), "owner"), "login")).toBe(
      "octo",
    );
    const log = await deliveries(stub, id);
    expect(log).toHaveLength(1);
    const d = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" +
        String(id) +
        "/deliveries/" +
        String(num(field(log[0], "deliveryId"))),
    );
    expect(field(d.body, "statusCode")).toBe(200);
    expect(field(field(d.body, "request"), "payload")).toBe(body);
    expect(field(field(d.body, "response"), "payload")).toBe("thanks");
    expect(JSON.stringify(d.body)).not.toContain(SECRET);
    const hook = await as(stub, OWNER, "GET", "/webhooks/" + String(id));
    expect(field(hook.body, "lastResponse")).toEqual({
      code: 200,
      status: "active",
      message: "OK",
    });
  });

  it("checks the URL again before each send: a stored private one is refused, logged, not retried (G-512)", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    await inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE webhooks SET url = 'http://169.254.169.254/latest/meta-data/'",
      );
    });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const { ports, sends } = deliveryPorts(ok);
    const { batch, outcome } = batchOf(calls.sent);
    await processBatch(env, batch, ports);
    expect(sends.requests).toEqual([]);
    expect(outcome).toEqual(["ack"]);
    const [d] = await deliveries(stub, id);
    expect(field(d, "statusCode")).toBe(0);
    expect(field(d, "status")).toBe("refused: the URL is not a public address");
  });

  it("withholds a failure's detail, and retries no response and 5xx with backoff, then gives up (G-513, G-515)", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const refused = deliveryPorts(() =>
      Promise.reject(new Error("connect ECONNREFUSED 10.0.0.7:22")),
    );
    const first = batchOf(calls.sent, 1);
    await processBatch(env, first.batch, refused.ports);
    expect(first.outcome).toEqual(["retry " + String(BACKOFF[0])]);
    const timeout = deliveryPorts(() =>
      Promise.reject(
        new DOMException("The operation timed out", "TimeoutError"),
      ),
    );
    const second = batchOf(calls.sent, 2);
    await processBatch(env, second.batch, timeout.ports);
    expect(second.outcome).toEqual(["retry " + String(BACKOFF[1])]);
    const busy = deliveryPorts(() =>
      Promise.resolve(new Response("down", { status: 503 })),
    );
    const last = batchOf(calls.sent, BACKOFF.length);
    await processBatch(env, last.batch, busy.ports);
    expect(last.outcome).toEqual(["retry " + String(BACKOFF.at(-1))]);
    const done = batchOf(calls.sent, BACKOFF.length + 1);
    await processBatch(env, done.batch, busy.ports);
    expect(done.outcome).toEqual(["ack"]);
    const fourOh = deliveryPorts(() =>
      Promise.resolve(new Response("no", { status: 404 })),
    );
    const notRetried = batchOf(calls.sent, 1);
    await processBatch(env, notRetried.batch, fourOh.ports);
    expect(notRetried.outcome).toEqual(["ack"]);
    const statuses = (await deliveries(stub, id)).map((d) =>
      field(d, "status"),
    );
    expect(statuses).toEqual([
      "HTTP 404",
      "HTTP 503",
      "HTTP 503",
      "timed out",
      "failed to connect",
    ]);
    expect(JSON.stringify(await deliveries(stub, id))).not.toContain(
      "10.0.0.7",
    );
  });

  it("keeps at most RESPONSE_EXCERPT characters of a response (G-514)", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const big = deliveryPorts(() =>
      Promise.resolve(new Response("x".repeat(1_000_000))),
    );
    await processBatch(env, batchOf(calls.sent).batch, big.ports);
    const [summary] = await deliveries(stub, id);
    const d = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" +
        String(id) +
        "/deliveries/" +
        String(num(field(summary, "deliveryId"))),
    );
    expect(str(field(field(d.body, "response"), "payload")).length).toBe(
      RESPONSE_EXCERPT + 1,
    );
  });

  it("runs at most DELIVERY_BATCH messages an invocation; the rest come back", async () => {
    const { stub, calls } = await repository();
    await hookId(stub, { url: HOOK_URL, events: ["push"] });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const [m] = calls.sent;
    if (m === undefined) throw new Error("nothing sent");
    const { ports, sends } = deliveryPorts(ok);
    const { batch, outcome } = batchOf(Array.from({ length: 6 }, () => m));
    await processBatch(env, batch, ports);
    expect(outcome).toEqual(["ack", "ack", "ack", "ack", "retry 0", "retry 0"]);
    expect(sends.domainCalls + sends.requests.length).toBe(
      4 * DELIVERY_SUBREQUESTS,
    );
  });

  it("sends nothing for a hook deleted or made inactive since; a ping still goes to an inactive one", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    await as(stub, OWNER, "PATCH", "/webhooks/" + String(id), {
      active: false,
    });
    const { ports, sends } = deliveryPorts(ok);
    await processBatch(env, batchOf(calls.sent).batch, ports);
    expect(sends.requests).toEqual([]);
    calls.sent.length = 0;
    expect(
      (await as(stub, OWNER, "POST", "/webhooks/" + String(id) + "/pings"))
        .status,
    ).toBe(204);
    await processBatch(env, batchOf(calls.sent).batch, ports);
    expect(sends.requests.map((r) => header(r.init, "x-github-event"))).toEqual(
      ["ping"],
    );
    const ping: unknown = JSON.parse(str(sends.requests[0]?.init.body));
    expect(field(ping, "hook_id")).toBe(id);
  });
});

describe("redelivery (G-511)", () => {
  it("sends the logged body again under its guid, and refuses one cut whose event has gone", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    calls.sent.length = 0;
    await recordAndDrain(stub, PUSH);
    const [m] = calls.sent;
    if (m === undefined) throw new Error("nothing sent");
    const { ports, sends } = deliveryPorts(ok);
    await processBatch(env, batchOf([m]).batch, ports);
    const [d] = await deliveries(stub, id);
    const deliveryId = num(field(d, "deliveryId"));
    calls.sent.length = 0;
    calls.log.length = 0;
    const path =
      "/webhooks/" + String(id) + "/deliveries/" + String(deliveryId);
    const again = await as(stub, OWNER, "POST", path + "/attempts");
    expect(again.status).toBe(202);
    expect(calls.log).toEqual(["send 1"]);
    expect(calls.sent.map((x) => [x.guid, x.redeliver])).toEqual([
      [m.guid, deliveryId],
    ]);
    await processBatch(env, batchOf(calls.sent).batch, ports);
    expect(sends.requests.map((r) => r.init.body)).toEqual([
      sends.requests[0]?.init.body,
      sends.requests[0]?.init.body,
    ]);
    const log = await deliveries(stub, id);
    expect(log.map((x) => field(x, "redelivery"))).toEqual([true, false]);
    // Cut short, its event still kept: redeliverable. With the event gone too: 422.
    await inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE webhook_deliveries SET request = json_set(request, '$.cut', 100000) WHERE delivery_id = ?",
        deliveryId,
      );
    });
    expect(
      field((await as(stub, OWNER, "GET", path)).body, "redeliverable"),
    ).toBe(true);
    await inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec("DELETE FROM repo_events");
    });
    expect(
      field((await as(stub, OWNER, "GET", path)).body, "redeliverable"),
    ).toBe(false);
    const refused = await as(stub, OWNER, "POST", path + "/attempts");
    expect(refused.status).toBe(422);
    expect(field(refused.body, "message")).toBe(
      "this delivery's payload was longer than the 65,536 characters stored, and its event is no longer kept",
    );
  });
});

describe("what keeps a hook from sending at will", () => {
  it("takes ASKS_PER_HOUR pings and redeliveries a hook an hour, its creation's ping among them, and refuses the next in words", async () => {
    const { stub, calls } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    await recordAndDrain(stub, PUSH);
    const [m] = calls.sent.filter((x) => x.event === "push");
    if (m === undefined) throw new Error("nothing sent");
    await processBatch(env, batchOf([m]).batch, deliveryPorts(ok).ports);
    const [d] = await deliveries(stub, id);
    const hook = "/webhooks/" + String(id);
    const redeliver =
      hook + "/deliveries/" + String(num(field(d, "deliveryId"))) + "/attempts";
    // The hook's creation pinged it once.
    for (let n = 1; n < ASKS_PER_HOUR - 1; n++)
      expect((await as(stub, OWNER, "POST", hook + "/pings")).status).toBe(204);
    expect((await as(stub, OWNER, "POST", redeliver)).status).toBe(202);
    calls.sent.length = 0;
    for (const path of [hook + "/pings", redeliver]) {
      const refused = await as(stub, OWNER, "POST", path);
      expect(refused.status).toBe(429);
      expect(field(refused.body, "message")).toBe(
        "a webhook takes at most " +
          String(ASKS_PER_HOUR) +
          " pings and redeliveries an hour; this one has had them, so try again within the hour",
      );
    }
    expect(calls.sent).toEqual([]);
    // Another hook has its own hour; this one's comes round again.
    const other = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    expect(
      (await as(stub, OWNER, "POST", "/webhooks/" + String(other) + "/pings"))
        .status,
    ).toBe(204);
    await inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE webhooks SET asks_from = asks_from - 3600000",
      );
    });
    expect((await as(stub, OWNER, "POST", hook + "/pings")).status).toBe(204);
  });

  it("turns off a hook whose attempts fail OFF_AFTER_FAILURES times in a row over a day, saying why, until its admin turns it on", async () => {
    const { stub } = await repository();
    const id = await hookId(stub, { url: HOOK_URL, events: ["push"] });
    const t0 = Date.now();
    const result = (statusCode: number): Webhooks.DeliveryResult => ({
      message: {
        repoId: 0,
        webhookId: id,
        event: "push",
        action: null,
        eventSeq: null,
        guid: "g",
        redeliver: null,
      },
      attempt: 1,
      statusCode,
      status:
        statusCode === 0 ? "failed to connect" : "HTTP " + String(statusCode),
      durationMs: 1,
      request: { headers: {}, payload: "{}" },
      response: { headers: {}, payload: null },
    });
    const sent = (statusCode: number, at: number) =>
      inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
        WebhooksSql.insertDelivery(state.storage.sql, result(statusCode), at);
      });
    const read = async () =>
      (await as(stub, OWNER, "GET", "/webhooks/" + String(id))).body;
    // Many failures within a day: an outage, not a dead receiver. One success starts the count over.
    for (let n = 0; n < OFF_AFTER_FAILURES + 10; n++) await sent(503, t0 + n);
    expect(field(await read(), "active")).toBe(true);
    await sent(200, t0 + FAILING_FOR_MS + 1);
    for (let n = 0; n < OFF_AFTER_FAILURES - 1; n++)
      await sent(0, t0 + FAILING_FOR_MS + 2);
    await sent(0, t0 + FAILING_FOR_MS + 3);
    // OFF_AFTER_FAILURES in a row, but not yet for a day.
    expect(field(await read(), "active")).toBe(true);
    // Still failing more than a day after the first of them: off.
    await sent(0, t0 + 3 * FAILING_FOR_MS);
    const off = await read();
    expect(field(off, "active")).toBe(false);
    expect(field(field(off, "lastResponse"), "message")).toBe(
      WebhooksSql.OFF_MESSAGE,
    );
    // Turned on again, it starts over: one more failure doesn't turn it off.
    await as(stub, OWNER, "PATCH", "/webhooks/" + String(id), { active: true });
    await sent(0, t0 + 4 * FAILING_FOR_MS);
    expect(field(await read(), "active")).toBe(true);
  });
});

describe("the delivery log's caps (G-510, G-514)", () => {
  it("keeps each hook's newest KEEP_DELIVERIES, none older than 30 days, and pages them", async () => {
    const { stub, repoId } = await repository();
    const a = await hookId(stub, { url: HOOK_URL, active: false });
    const b = await hookId(stub, { url: HOOK_URL, active: false });
    const result = (webhookId: number): Webhooks.DeliveryResult => ({
      message: {
        repoId,
        webhookId,
        event: "push",
        action: null,
        eventSeq: null,
        guid: "g",
        redeliver: null,
      },
      attempt: 1,
      statusCode: 200,
      status: "OK",
      durationMs: 1,
      request: { headers: {}, payload: "{}" },
      response: { headers: {}, payload: "x".repeat(70_000) },
    });
    const now = Date.now();
    await inObject(stub, (_i: RepoDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      WebhooksSql.insertDelivery(sql, result(b), now - DELIVERY_KEEP_MS - 1);
      WebhooksSql.insertDelivery(sql, result(b), now);
      for (let i = 0; i < KEEP_DELIVERIES + 5; i++)
        WebhooksSql.insertDelivery(sql, result(a), now);
    });
    const counts = await inObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ webhookId: number; n: number }>(
            "SELECT webhook_id AS webhookId, COUNT(*) AS n FROM webhook_deliveries GROUP BY webhook_id ORDER BY webhook_id",
          )
          .toArray()
          .map((r) => [r.webhookId, r.n]),
    );
    // b's month-old delivery is pruned by its own next one; a's 505 never touch b's.
    expect(counts).toEqual([
      [a, KEEP_DELIVERIES],
      [b, 1],
    ]);
    const page = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" + String(a) + "/deliveries?limit=100",
    );
    expect(list(field(page.body, "items"))).toHaveLength(100);
    const next = str(field(page.body, "next"));
    const second = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" + String(a) + "/deliveries?limit=100&cursor=" + next,
    );
    expect(num(field(list(field(second.body, "items"))[0], "deliveryId"))).toBe(
      Number(next) - 1,
    );
    expect(
      (
        await as(
          stub,
          OWNER,
          "GET",
          "/webhooks/" + String(a) + "/deliveries?limit=101",
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await as(
          stub,
          OWNER,
          "GET",
          "/webhooks/" + String(a) + "/deliveries?cursor=x",
        )
      ).status,
    ).toBe(400);
    // A stored response is cut at 64 KiB, its length kept.
    const one = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" + String(b) + "/deliveries",
    );
    const id = num(field(list(field(one.body, "items"))[0], "deliveryId"));
    const d = await as(
      stub,
      OWNER,
      "GET",
      "/webhooks/" + String(b) + "/deliveries/" + String(id),
    );
    expect(field(field(d.body, "response"), "cut")).toBe(70_000);
    expect(str(field(field(d.body, "response"), "payload")).length).toBe(
      65_536,
    );
  });
});

// Each event's body, as a receiver gets it: the write's own ops, the fan-out, and the consumer.

const OID = { old: "a".repeat(40), new: "b".repeat(40), tip: "c".repeat(40) };

const acting = (accountId: number): Issues.Acting =>
  recorded({
    actor: { accountId, ownerId: null },
    role: "admin",
    relation: "collaborator",
    act: actOf(accountId, null, { role: "admin" }),
  });

/** An engine commit. */
const commit = (oid: string, message: string) => ({
  oid,
  tree: "d".repeat(40),
  parents: [],
  author: { name: "Ada", email: "ada@example.com", at: 1_797_249_600_000 },
  committer: { name: "Ada", email: "ada@example.com", at: 1_797_249_600_000 },
  message: message + "\n",
});

interface Delivered {
  readonly event: string | null;
  readonly body: unknown;
  /** What prepare asked outside the object for it. */
  readonly asked: readonly string[];
}

/** Do `act` in the repository, then `then` before any delivery is prepared; what was delivered. */
async function delivered(
  { stub, calls }: { readonly stub: Stub; readonly calls: Calls },
  act: (access: Repo.ContextAccess) => void | Promise<void>,
  then: (access: Repo.ContextAccess) => void = () => undefined,
): Promise<Delivered[]> {
  const run = (
    fn: (access: Repo.ContextAccess) => void | Promise<void>,
    drain: boolean,
  ) =>
    inObject(stub, async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      await fn({ context, claims: undefined, iss: undefined });
      // An alarm runs a bounded part of the queue.
      const queued = () =>
        context.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'webhooks/fanout'",
          )
          .one().n;
      for (let i = 0; drain && queued() > 0 && i < 50; i++)
        await instance.alarm();
    });
  calls.sent.length = 0;
  await run(act, true);
  const messages = [...calls.sent];
  await run(then, false);
  const out: Delivered[] = [];
  for (const m of messages) {
    const { ports, sends } = deliveryPorts(ok);
    const { batch } = batchOf([m]);
    calls.log.length = 0;
    await processBatch(env, batch, ports);
    expect(calls.log.length).toBeLessThanOrEqual(
      bound("POST", "/webhooks/:webhook_id(\\d+)/prepare"),
    );
    const [req] = sends.requests;
    if (req === undefined) throw new Error("not sent: " + m.event);
    out.push({
      event: header(req.init, "x-github-event"),
      body: JSON.parse(str(req.init.body)) as unknown,
      asked: [...calls.log],
    });
  }
  return out;
}

/** The value at `path`, dotted. */
const at = (v: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((o, k) => field(o, k), v);

const named = (ds: readonly Delivered[]) =>
  ds.map((d) => [d.event, field(d.body, "action")]);

/** A repository whose one hook takes every event, with an issue (1) and a pull (2) from a fork. */
async function conversation() {
  const made = await repository();
  await hookId(made.stub, { url: HOOK_URL, events: ["*"] });
  await delivered(made, (access) => {
    IssuesOps.openIssue(
      access,
      acting(ADMIN),
      { create: { title: "It breaks", body: "Badly" }, mentions: [] },
      1000,
    );
    PullsOps.openPull(
      access,
      acting(WRITER),
      {
        create: {
          title: "Fix it",
          head: { ref: "fix", oid: OID.new, repoId: FORK },
          base: { ref: "main", oid: OID.old, repoId: made.repoId },
        },
        mentions: [],
      },
      2000,
    );
  });
  return made;
}

describe("delivery bodies are GitHub's", () => {
  it("issues: the issue with everyone named, a label's own, one edited for a title", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      IssuesOps.editIssue(
        access,
        acting(ADMIN),
        {
          number: 1,
          patch: {
            title: "It still breaks",
            labels: ["bug"],
            assignees: [WRITER],
            state: "closed",
          },
          mentions: [],
        },
        3000,
      );
    });
    expect(named(ds)).toEqual([
      ["issues", "edited"],
      ["issues", "closed"],
      // The repository had no such label: naming it on the issue made it.
      ["label", "created"],
      ["issues", "labeled"],
      ["issues", "assigned"],
    ]);
    const [edited, closed, , labeled, assigned] = ds;
    expect(at(edited?.body, "changes")).toEqual({
      title: { from: "It breaks" },
    });
    expect(at(edited?.body, "issue.title")).toBe("It still breaks");
    expect(at(edited?.body, "issue.user.login")).toBe("ada");
    expect(at(edited?.body, "repository.default_branch")).toBe("main");
    expect(at(edited?.body, "organization.login")).toBe("octo");
    expect(at(edited?.body, "sender.login")).toBe("ada");
    expect(at(closed?.body, "issue.state")).toBe("closed");
    expect(at(closed?.body, "issue.closed_by.login")).toBe("ada");
    expect(at(labeled?.body, "label.name")).toBe("bug");
    expect(at(assigned?.body, "assignee.login")).toBe("wren");
    // Named in the one read, the assignee included.
    expect(edited?.asked).toEqual(["names 11,33,44"]);
  });

  it("issue_dependencies on both ends, each with both issues and the other's repository", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      const by = IssuesOps.openIssue(
        access,
        acting(ADMIN),
        { create: { title: "First" }, mentions: [] },
        3000,
      ).number;
      for (const change of [
        { add: [by], remove: [] },
        { add: [], remove: [by] },
      ])
        IssuesDeps.changeBlockedBy(access, acting(ADMIN), 1, change, 3100);
    });
    expect(named(ds)).toEqual([
      ["issues", "opened"],
      ["issue_dependencies", "blocked_by_added"],
      ["issue_dependencies", "blocking_added"],
      ["issue_dependencies", "blocked_by_removed"],
      ["issue_dependencies", "blocking_removed"],
    ]);
    const [, onBlocked, onBlocking] = ds;
    for (const d of [onBlocked, onBlocking]) {
      expect(at(d?.body, "blocked_issue_id")).toBe(
        at(d?.body, "blocked_issue.id"),
      );
      expect(issueOf(Number(at(d?.body, "blocked_issue_id")))?.number).toBe(1);
      expect(at(d?.body, "blocking_issue.title")).toBe("First");
    }
    expect(at(onBlocked?.body, "blocking_issue_repo.default_branch")).toBe(
      "main",
    );
    expect(at(onBlocking?.body, "blocked_issue_repo.default_branch")).toBe(
      "main",
    );
  });

  it("sub_issues on both ends, and issues typed and untyped with the type", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      IssuesSql.holdTypes(
        access.context.sql,
        [
          {
            typeId: 2,
            name: "Bug",
            description: null,
            color: "red",
            isEnabled: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        3000,
      );
      const sub = IssuesOps.openIssue(
        access,
        acting(ADMIN),
        { create: { title: "A part" }, mentions: [] },
        3000,
      ).number;
      IssuesSubs.addSubIssue(
        access,
        acting(ADMIN),
        1,
        { subIssue: sub, replaceParent: false },
        3100,
      );
      for (const type of ["Bug", null])
        IssuesOps.editIssue(
          access,
          acting(ADMIN),
          { number: 1, patch: { type }, mentions: [] },
          3200,
        );
    });
    expect(named(ds)).toEqual([
      ["issues", "opened"],
      ["sub_issues", "sub_issue_added"],
      ["sub_issues", "parent_issue_added"],
      ["issues", "typed"],
      ["issues", "untyped"],
    ]);
    const [, added, parentAdded, typed, untyped] = ds;
    for (const d of [added, parentAdded]) {
      expect(at(d?.body, "parent_issue_id")).toBe(
        at(d?.body, "parent_issue.id"),
      );
      expect(issueOf(Number(at(d?.body, "parent_issue_id")))?.number).toBe(1);
      expect(at(d?.body, "parent_issue.sub_issues_summary.total")).toBe(1);
      expect(at(d?.body, "sub_issue.parent_issue_url")).toMatch(/\/issues\/1$/);
      expect(at(d?.body, "sub_issue_repo.default_branch")).toBe("main");
    }
    expect(at(typed?.body, "type.name")).toBe("Bug");
    expect(at(typed?.body, "issue.type.name")).toBe("Bug");
    expect(at(untyped?.body, "type.name")).toBe("Bug");
    expect(at(untyped?.body, "issue.type")).toBeNull();
  });

  it("is in the state its event left it in, however late it's sent", async () => {
    const made = await conversation();
    const close = (access: Repo.ContextAccess) => {
      IssuesOps.editIssue(
        access,
        acting(ADMIN),
        { number: 3, patch: { state: "closed" }, mentions: [] },
        5000,
      );
    };
    const [opened] = await delivered(
      made,
      (access) => {
        IssuesOps.openIssue(
          access,
          acting(ADMIN),
          { create: { title: "Quick" }, mentions: [] },
          4000,
        );
      },
      close,
    );
    expect(at(opened?.body, "action")).toBe("opened");
    expect(at(opened?.body, "issue.state")).toBe("open");
    expect(at(opened?.body, "issue.closed_at")).toBe(null);
    expect(at(opened?.body, "issue.closed_by")).toBe(null);
  });

  it("issue_comment: the comment and its issue, and a deleted one as it was", async () => {
    const made = await conversation();
    const [created, deleted] = await delivered(made, (access) => {
      const c = IssuesOps.commentOn(
        access,
        acting(WRITER),
        { number: 1, body: "Here too", mentions: [] },
        Date.now(),
      );
      // Deleted now: one deleted longer ago than it can be restored is purged.
      IssuesOps.deleteComment(access, acting(WRITER), c.commentId, Date.now());
    });
    for (const d of [created, deleted]) {
      expect(d?.event).toBe("issue_comment");
      expect(at(d?.body, "comment.body")).toBe("Here too");
      expect(at(d?.body, "comment.user.login")).toBe("wren");
      expect(at(d?.body, "issue.number")).toBe(1);
    }
    expect(at(deleted?.body, "action")).toBe("deleted");
  });

  it("an edit says what it replaced, whatever was edited", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      const c = IssuesOps.commentOn(
        access,
        acting(WRITER),
        { number: 1, body: "Here too", mentions: [] },
        3000,
      );
      const now = Date.now();
      IssuesOps.editComment(
        access,
        acting(WRITER),
        { commentId: c.commentId, body: "Here as well", mentions: [] },
        now,
      );
      IssuesOps.editIssue(
        access,
        acting(ADMIN),
        {
          number: 1,
          patch: { title: "It still breaks", body: "Very badly" },
          mentions: [],
        },
        now,
      );
      const review = PullsOps.submitReview(
        access,
        acting(ADMIN),
        2,
        { event: "COMMENT", body: "Looks close" },
        now,
      );
      PullsOps.editReview(
        access,
        acting(ADMIN),
        2,
        review.reviewId,
        "Looks done",
        now,
      );
    });
    expect(
      ds
        .filter((d) => at(d.body, "action") === "edited")
        .map((d) => [d.event, at(d.body, "changes")]),
    ).toEqual([
      ["issue_comment", { body: { from: "Here too" } }],
      ["issues", { title: { from: "It breaks" }, body: { from: "Badly" } }],
      ["pull_request_review", { body: { from: "Looks close" } }],
    ]);
  });

  it("pull_request: the pull, its fork named in the same read, one closed for a merge", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      access.context.storage.transactionSync(() => {
        PullsOps.recordMerged(
          access,
          acting(ADMIN),
          2,
          {
            at: 4000,
            by: acting(ADMIN).actor,
            oid: OID.tip,
            method: "squash",
          },
          null,
        );
      });
    });
    expect(named(ds)).toEqual([["pull_request", "closed"]]);
    const body = ds[0]?.body;
    expect(at(body, "number")).toBe(2);
    expect(at(body, "pull_request.merged")).toBe(true);
    expect(at(body, "pull_request.merge_commit_sha")).toBe(OID.tip);
    expect(at(body, "pull_request.merged_by.login")).toBe("ada");
    expect(at(body, "pull_request.head.label")).toBe("wren:fix");
    expect(at(body, "pull_request.head.repo.full_name")).toBe("wren/hooked");
    expect(at(body, "pull_request.head.repo.fork")).toBe(true);
    // The base's side has this repository whole, as `repository` does, and names its owner.
    expect(at(body, "pull_request.base.ref")).toBe("main");
    expect(at(body, "pull_request.base.label")).toMatch(/^[^:]+:main$/);
    expect(at(body, "pull_request.base.repo")).toEqual(at(body, "repository"));
    expect(ds[0]?.asked).toEqual(["names 11,33,44 fork 900"]);
  });

  it("pull_request: synchronize at the head it pushed, the reviewer asked, the base it left", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      PullsOps.requestReviewers(
        access,
        acting(WRITER),
        { number: 2, accounts: [ADMIN], teams: [], mode: "add" },
        3000,
      );
      PullsOps.moveHead(
        access,
        acting(WRITER),
        {
          number: 2,
          head: OID.tip,
          base: OID.old,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: false,
          act: acting(WRITER).act,
        },
        3001,
      );
    });
    expect(named(ds)).toEqual([
      ["pull_request", "review_requested"],
      ["pull_request", "synchronize"],
    ]);
    expect(at(ds[0]?.body, "requested_reviewer.login")).toBe("ada");
    expect(at(ds[1]?.body, "before")).toBe(OID.new);
    expect(at(ds[1]?.body, "after")).toBe(OID.tip);
    expect(at(ds[1]?.body, "pull_request.head.sha")).toBe(OID.tip);
  });

  it("pull_request_review: submitted and dismissed, its state in lower case", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      const r = PullsOps.submitReview(
        access,
        acting(ADMIN),
        2,
        { event: "APPROVE", body: "Good", commitOid: OID.new },
        3000,
      );
      PullsOps.dismissReview(
        access,
        acting(ADMIN),
        2,
        r.reviewId,
        "Too soon",
        3001,
      );
    });
    expect(named(ds)).toEqual([
      ["pull_request_review", "submitted"],
      ["pull_request_review", "dismissed"],
    ]);
    // Dismissed by the time it's sent, and approved when it was submitted.
    expect(ds.map((d) => at(d.body, "review.state"))).toEqual([
      "approved",
      "dismissed",
    ]);
    expect(at(ds[0]?.body, "review.user.login")).toBe("ada");
    expect(at(ds[0]?.body, "pull_request.number")).toBe(2);
  });

  it("pull_request_review_comment and _thread: the comment, and the thread resolved", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      const c = PullsOps.commentOnLine(
        access,
        acting(ADMIN),
        2,
        {
          body: "Why?",
          path: "src/a.ts",
          line: 3,
          side: "RIGHT",
          commitOid: OID.new,
          diffHunk: "@@ -1 +1 @@",
        },
        3000,
      );
      PullsOps.resolveThread(access, acting(ADMIN), c.commentId, true, 3001);
    });
    expect(named(ds)).toEqual([
      ["pull_request_review_comment", "created"],
      ["pull_request_review_thread", "resolved"],
    ]);
    expect(at(ds[0]?.body, "comment.path")).toBe("src/a.ts");
    expect(at(ds[0]?.body, "pull_request.number")).toBe(2);
    expect(at(ds[1]?.body, "thread.comments.0.body")).toBe("Why?");
  });

  it("status: the commit, read once, and the branches at it", async () => {
    const made = await conversation();
    made.calls.engine.set("commits", [commit(OID.new, "Fix it")]);
    const [d] = await delivered(made, (access) => {
      RefsSql.apply(
        access.context.sql,
        [{ name: "refs/heads/main", old: "0".repeat(40), new: OID.new }],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        3000,
        true,
      );
      CiOps.createStatus(
        access,
        acting(ADMIN),
        OID.new,
        { state: "success", context: "ci" },
        3000,
      );
    });
    expect(d?.event).toBe("status");
    expect(at(d?.body, "state")).toBe("success");
    expect(at(d?.body, "sha")).toBe(OID.new);
    expect(at(d?.body, "name")).toMatch(/^octo\//);
    expect(at(d?.body, "commit.commit.message")).toBe("Fix it");
    expect(at(d?.body, "branches.0.name")).toBe("main");
    expect(d?.asked.map((a) => a.split(" ")[0])).toEqual(["engine", "names"]);
  });

  it("check_run: the run with its suite", async () => {
    const made = await conversation();
    const [d] = await delivered(made, (access) => {
      CiOps.createCheck(
        access,
        acting(ADMIN),
        {
          headOid: OID.new,
          name: "lint",
          status: "completed",
          conclusion: "success",
        },
        3000,
      );
    });
    expect(named(d === undefined ? [] : [d])).toEqual([
      ["check_run", "completed"],
    ]);
    expect(at(d?.body, "check_run.name")).toBe("lint");
    expect(at(d?.body, "check_run.conclusion")).toBe("success");
    expect(at(d?.body, "check_run.check_suite.head_sha")).toBe(OID.new);
  });

  it("fork: the new repository, a fork, with the default branch it was given", async () => {
    const made = await conversation();
    const [d] = await delivered(made, (access) => {
      RecordEvent.event(
        access.context,
        {
          type: "repo.forked",
          actor: { accountId: WRITER, ownerId: null },
          subject: { kind: "repo", id: String(made.repoId) },
          payload: { forkId: FORK, ownerId: WRITER, name: "kiosk" },
        },
        3000,
        byOf(access.context.sql),
      );
    });
    expect(d?.event).toBe("fork");
    expect(at(d?.body, "forkee.id")).toBe(FORK);
    expect(at(d?.body, "forkee.full_name")).toBe("wren/kiosk");
    expect(at(d?.body, "forkee.fork")).toBe(true);
    expect(at(d?.body, "forkee.default_branch")).toBe("main");
  });
});

/** Now: what's deleted at a time long past is cleaned up before its delivery is prepared. */
const T = Date.now();

describe("a repository's own settings", () => {
  it("label: created, edited with what it replaced, and deleted, named as each left it", async () => {
    const made = await conversation();
    const save = (
      access: Repo.ContextAccess,
      label: Issues.LabelSave,
      now: number,
    ) => IssuesOps.saveLabel(access, acting(ADMIN), label, now);
    const ds = await delivered(
      made,
      (access) => {
        save(access, { name: "flaky", color: "ff0000" }, T + 3000);
        save(
          access,
          { name: "flaky", newName: "flake", color: "00ff00" },
          T + 4000,
        );
        // Nothing changed, so nothing's sent.
        save(access, { name: "flake", color: "00ff00" }, T + 5000);
      },
      (access) => {
        IssuesOps.deleteLabel(access, acting(ADMIN), "flake", T + 6000);
      },
    );
    expect(named(ds)).toEqual([
      ["label", "created"],
      ["label", "edited"],
    ]);
    const [created, edited] = ds;
    expect(at(created?.body, "label.name")).toBe("flaky");
    expect(field(created?.body, "changes")).toBeUndefined();
    expect(at(edited?.body, "label.name")).toBe("flake");
    expect(at(edited?.body, "label.color")).toBe("00ff00");
    expect(at(edited?.body, "changes")).toEqual({
      name: { from: "flaky" },
      color: { from: "ff0000" },
    });
    expect(at(edited?.body, "sender.login")).toBe("ada");
    const gone = await delivered(made, (access) => {
      save(access, { name: "stale" }, T + 7000);
      IssuesOps.deleteLabel(access, acting(ADMIN), "stale", T + 8000);
    });
    expect(
      gone.map((d) => [
        d.event,
        field(d.body, "action"),
        at(d.body, "label.name"),
      ]),
    ).toEqual([
      // The first deletion, whose delivery was still to come.
      ["label", "deleted", "flake"],
      ["label", "created", "stale"],
      ["label", "deleted", "stale"],
    ]);
  });

  it("milestone: open or closed as its event left it, an edit's old values, and one deleted", async () => {
    const made = await conversation();
    const ds = await delivered(made, (access) => {
      const save = (m: Issues.MilestoneSave, now: number) =>
        IssuesOps.saveMilestone(access, acting(ADMIN), m, now);
      const { number } = save({ title: "Beta" }, T + 3000);
      save({ number, title: "Launch", dueOn: 86_400_000 }, T + 4000);
      save({ number, state: "closed" }, T + 5000);
      save({ number, state: "open" }, T + 6000);
      IssuesOps.deleteMilestone(access, acting(ADMIN), number, T + 7000);
    });
    expect(
      ds.map((d) => [
        d.event,
        field(d.body, "action"),
        at(d.body, "milestone.title"),
      ]),
    ).toEqual([
      ["milestone", "created", "Beta"],
      ["milestone", "edited", "Launch"],
      ["milestone", "closed", "Launch"],
      ["milestone", "opened", "Launch"],
      ["milestone", "deleted", "Launch"],
    ]);
    expect(at(ds[1]?.body, "changes")).toEqual({
      title: { from: "Beta" },
      due_on: { from: null },
    });
    expect(at(ds[2]?.body, "milestone.state")).toBe("closed");
    expect(at(ds[2]?.body, "milestone.closed_at")).not.toBeNull();
    expect(at(ds[3]?.body, "milestone.state")).toBe("open");
    expect(at(ds[3]?.body, "milestone.closed_at")).toBeNull();
  });

  it("records a collaborator's change within its rows, past a hundred newer events", async () => {
    const made = await conversation();
    let rows = { read: 0, written: 0 };
    await delivered(made, (access) => {
      const { sql } = access.context;
      const tell = (accountId: number, at: number): void => {
        const change = Members.parse({
          accountId,
          from: null,
          to: "triage",
          by: { accountId: ADMIN, ownerId: null },
          at,
        });
        if (change === null) throw new Error("not a change");
        MembersOps.changed(access.context, change, at);
      };
      for (let i = 0; i < 120; i += 1) tell(1000 + i, 3000 + i);
      const cursors: {
        readonly rowsRead: number;
        readonly rowsWritten: number;
      }[] = [];
      const exec = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const c = exec(query, ...bindings);
        cursors.push(c);
        return c;
      }) as typeof sql.exec;
      try {
        tell(WRITER, 9000);
      } finally {
        sql.exec = exec;
      }
      rows = {
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
      };
      return Promise.resolve();
    });
    console.log(
      `POST /roles/changed: ${String(rows.read)} R / ${String(rows.written)} W`,
    );
    const route = REPO_ROUTES.find((r) => r.path === "/roles/changed");
    expect(rows.read).toBeLessThanOrEqual(route?.rows?.read ?? 0);
    expect(rows.written).toBeLessThanOrEqual(route?.rows?.written ?? 0);
  });

  it("member: a collaborator added, changed and removed, as the owner's Tenant tells it, once each", async () => {
    const made = await conversation();
    let feed = -1;
    const ds = await delivered(made, async (access) => {
      const tell = async (
        from: string | null,
        to: string | null,
        at: number,
      ): Promise<number> => {
        const change = Members.parse({
          accountId: WRITER,
          from,
          to,
          by: { accountId: ADMIN, ownerId: null },
          at,
        });
        if (change === null) throw new Error("not a change");
        MembersOps.changed(access.context, change, at);
        return at;
      };
      const before = ReplicationOps.pending(access.context).length;
      await tell(null, "triage", 3000);
      await tell("triage", "maintain", 4000);
      // Told again: its answer was lost.
      await tell("triage", "maintain", 4000);
      await tell("maintain", null, 5000);
      feed = ReplicationOps.pending(access.context).length - before;
    });
    expect(named(ds)).toEqual([
      ["member", "added"],
      ["member", "edited"],
      ["member", "removed"],
    ]);
    expect(ds.map((d) => at(d.body, "changes"))).toEqual([
      { permission: { to: "read" }, role_name: { to: "triage" } },
      {
        old_permission: { from: "read" },
        permission: { from: "read", to: "write" },
      },
      undefined,
    ]);
    for (const d of ds) {
      expect(at(d.body, "member.login")).toBe("wren");
      expect(at(d.body, "sender.login")).toBe("ada");
    }
    // Who collaborates here is said to no feed and no Inbox.
    expect(feed).toBe(0);
  });

  it("branch_protection_rule: the rule as each event left it, and never who may bypass it", async () => {
    const made = await conversation();
    const write: Protection.RuleWrite = {
      reviews: {
        count: 1,
        dismissStale: false,
        lastPush: false,
        codeOwners: true,
      },
      checks: null,
      enforceAdmins: false,
      linearHistory: false,
      forcePushes: false,
      deletions: false,
      lock: false,
      conversationResolution: false,
      bypass: [WRITER],
      bypassTeams: [],
      mergeQueue: null,
    };
    const ds = await delivered(made, async (access) => {
      const put = (rule: Protection.RuleWrite, now: number) =>
        ProtectionOps.putRule(access, acting(ADMIN), "main", rule, now);
      await put(write, 3000);
      await put({ ...write, enforceAdmins: true, reviews: null }, 4000);
      ProtectionOps.removeRule(access, acting(ADMIN), "main", 5000);
    });
    expect(named(ds)).toEqual([
      ["branch_protection_rule", "created"],
      ["branch_protection_rule", "edited"],
      ["branch_protection_rule", "deleted"],
    ]);
    const [created, edited, deleted] = ds;
    expect(at(created?.body, "rule.name")).toBe("main");
    expect(
      at(created?.body, "rule.pull_request_reviews_enforcement_level"),
    ).toBe("non_admins");
    expect(at(created?.body, "rule.require_code_owner_review")).toBe(true);
    expect(at(edited?.body, "rule.admin_enforced")).toBe(true);
    expect(at(edited?.body, "changes.admin_enforced")).toEqual({ from: false });
    expect(
      at(edited?.body, "changes.pull_request_reviews_enforcement_level"),
    ).toEqual({ from: "non_admins" });
    expect(at(deleted?.body, "rule.admin_enforced")).toBe(true);
    const id = at(created?.body, "rule.id");
    expect(typeof id).toBe("number");
    for (const d of ds) {
      expect(at(d.body, "rule.id")).toBe(id);
      expect(JSON.stringify(field(d.body, "rule"))).not.toContain("wren");
      expect(JSON.stringify(field(d.body, "rule"))).not.toContain("bypass");
      // The names read for the body is the only call.
      expect(d.asked).toHaveLength(1);
    }
  });
});

describe("provenance bodies", () => {
  it("sends a session attached by API as `provenance`'s session_attached, with its session and commits", async () => {
    const made = await conversation();
    const [d, ...more] = await delivered(made, (access) => {
      RecordEvent.event(
        access.context,
        {
          type: "provenance.session_attached",
          actor: { accountId: AGENT, ownerId: ADMIN },
          subject: { kind: "commit", id: OID.new },
          payload: {
            session: "https://claude.ai/code/session_01Attached",
            commits: [OID.new],
          },
        },
        3000,
        byOf(access.context.sql),
      );
    });
    expect(more).toEqual([]);
    expect(d?.event).toBe("provenance");
    expect(at(d?.body, "action")).toBe("session_attached");
    expect(at(d?.body, "session")).toBe(
      "https://claude.ai/code/session_01Attached",
    );
    expect(at(d?.body, "commits")).toEqual([OID.new]);
    expect(at(d?.body, "sender.login")).toBe("ada/fixer");
  });
});

describe("push bodies", () => {
  it("lists the commits it brought and what they changed, for one engine read", async () => {
    const made = await conversation();
    made.calls.engine.set("compare", {
      commits: [commit(OID.new, "Fix it")],
      files: [{ path: "a.ts", oldPath: null, status: "modified" }],
    });
    const [d] = await delivered(made, (access) => {
      RecordEvent.event(access.context, PUSH, 3000, byOf(access.context.sql));
    });
    expect(d?.event).toBe("push");
    expect(at(d?.body, "before")).toBe(OID.old);
    expect(at(d?.body, "after")).toBe(OID.new);
    expect(at(d?.body, "commits.0.modified")).toEqual(["a.ts"]);
    expect(at(d?.body, "head_commit.message")).toBe("Fix it");
    expect(at(d?.body, "pusher.name")).toBe("ada");
    // A person's own push, as one without provenance facts recorded it.
    expect(at(d?.body, "provenance")).toEqual({
      pushed_by: { login: "ada", id: ADMIN, type: "User", kind: "user" },
      on_behalf_of: null,
      chain: [],
      session: null,
      sessions: [],
      sessions_truncated: false,
    });
    expect(d?.asked.map((a) => a.split(" ").slice(0, 2).join(" "))).toEqual([
      "engine compare",
      "names 11,44",
    ]);
  });

  it("gives an agent's push its provenance: who pushed, for whom, the chain, the option and the trailers", async () => {
    const made = await conversation();
    made.calls.engine.set("compare", { commits: [], files: [] });
    const [d] = await delivered(made, (access) => {
      RecordEvent.event(
        access.context,
        {
          ...PUSH,
          actor: { accountId: AGENT, ownerId: ADMIN },
          payload: {
            ...PUSH.payload,
            session: "https://claude.ai/code/session_01Option",
            kind: "agent",
            chain: [ADMIN],
            sessions: ["https://claude.ai/code/session_01Trailer"],
            sessionsTruncated: true,
          },
        },
        3000,
        byOf(access.context.sql),
      );
    });
    expect(d?.event).toBe("push");
    expect(at(d?.body, "provenance")).toEqual({
      pushed_by: { login: "ada/fixer", id: AGENT, type: "Bot", kind: "agent" },
      on_behalf_of: { login: "ada", id: ADMIN },
      chain: [{ login: "ada", id: ADMIN, type: "User" }],
      session: "https://claude.ai/code/session_01Option",
      sessions: ["https://claude.ai/code/session_01Trailer"],
      sessions_truncated: true,
    });
  });

  it("sends an agent's budget used up at work on an issue: whose it is and which issue, and no amount", async () => {
    const made = await conversation();
    const [d] = await delivered(made, (access) => {
      RecordEvent.event(
        access.context,
        {
          type: "budget.spent",
          actor: { accountId: AGENT, ownerId: ADMIN },
          subject: { kind: "budget", id: String(AGENT) },
          payload: { issue: 1, path: null, title: "Fix it" },
        },
        3000,
        byOf(access.context.sql),
      );
    });
    expect(d?.event).toBe("budget");
    expect(at(d?.body, "action")).toBe("spent");
    expect(at(d?.body, "sender.login")).toBe("ada/fixer");
    expect(at(d?.body, "budget")).toEqual({
      login: "ada/fixer",
      id: AGENT,
      type: "Bot",
    });
    expect(at(d?.body, "issue")).toEqual({
      number: 1,
      path: null,
      title: "Fix it",
    });
  });

  it("compares a new branch with the default branch, and sends create with it", async () => {
    const made = await conversation();
    made.calls.engine.set("compare", {
      commits: [commit(OID.new, "Fix it")],
      files: [],
    });
    const ds = await delivered(made, (access) => {
      RefsSql.apply(
        access.context.sql,
        [{ name: "refs/heads/main", old: "0".repeat(40), new: OID.old }],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        3000,
        true,
      );
      RecordEvent.event(
        access.context,
        {
          ...PUSH,
          subject: { kind: "ref", id: "refs/heads/fix" },
          payload: {
            ref: "refs/heads/fix",
            old: "0".repeat(40),
            new: OID.new,
          },
        },
        3000,
        byOf(access.context.sql),
      );
    });
    expect(ds.map((d) => d.event)).toEqual(["push", "create"]);
    expect(made.calls.asked.at(-1)?.params).toMatchObject({
      base: OID.old,
      head: OID.new,
    });
    expect(at(ds[0]?.body, "created")).toBe(true);
    expect(at(ds[1]?.body, "ref")).toBe("fix");
    expect(at(ds[1]?.body, "ref_type")).toBe("branch");
    expect(at(ds[1]?.body, "master_branch")).toBe("main");
  });

  it("reads nothing for a deleted ref, and the tip alone for one moved back", async () => {
    const made = await conversation();
    made.calls.engine.set("compare", { commits: [], files: [] });
    made.calls.engine.set("commit", { ...commit(OID.new, "Older"), files: [] });
    const ds = await delivered(made, (access) => {
      RecordEvent.event(access.context, PUSH, 3000, byOf(access.context.sql));
      RecordEvent.event(
        access.context,
        {
          ...PUSH,
          payload: { ...PUSH.payload, old: OID.new, new: "0".repeat(40) },
        },
        3001,
        byOf(access.context.sql),
      );
    });
    expect(ds.map((d) => d.event)).toEqual(["push", "push", "delete"]);
    expect(at(ds[0]?.body, "commits")).toEqual([]);
    expect(at(ds[0]?.body, "head_commit.message")).toBe("Older");
    expect(at(ds[1]?.body, "deleted")).toBe(true);
    expect(at(ds[1]?.body, "head_commit")).toBe(null);
    expect(ds[1]?.asked).toEqual(["names 11,44"]);
  });
});
