// Repository webhooks in the Workers runtime: the Repo object's routes with a fake Tenant (roles
// from a map) and a fake webhooks port that records each send and name lookup, and the
// githost-hook-deliveries consumer with a fake send. Every call outside the object is counted
// against the route's or the consumer's bound. Covers main's checks (tests/parity/git.ts
// G-497..G-515): hooks:admin or 404, the hook's fields, the SSRF guard at create and before each
// send, the secret sealed and masked, MAX_HOOKS, the fan-out, signed delivery, retries and their
// backoff, the response excerpt, redelivery and its 422, and the log's caps.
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
import type { Principal, Sub } from "@githost/lib/claims";
import * as RecordEvent from "../src/events/record.ts";
import { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Webhooks from "../src/webhooks/webhooks.ts";
import {
  DELIVERY_KEEP_MS,
  KEEP_DELIVERIES,
  MAX_HOOKS,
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
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { recorded } from "../src/repo/acting.ts";

const OWNER = 11;
const STRANGER = 22;
const WRITER = 33;
const ADMIN = 44;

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
}

const ROLES: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map([
  [WRITER, "write"],
  [ADMIN, "admin"],
]);

const PEOPLE: ReadonlyMap<number, Account> = new Map([
  [OWNER, { id: OWNER, login: "octo", type: "Organization" }],
  [ADMIN, { id: ADMIN, login: "ada", type: "User" }],
]);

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
  const calls: Calls = { log: [], sent: [] };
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
            hooks: false,
            grantVersion: 0,
            grant: null,
            teams: [],
          };
        },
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
      webhooks: {
        send: async (messages) => {
          calls.log.push("send " + String(messages.length));
          calls.sent.push(...messages);
        },
        people: async (ids) => {
          calls.log.push("people " + ids.join(","));
          return new Map(
            ids.flatMap((id) => {
              const a = PEOPLE.get(id);
              return a === undefined ? [] : [[id, a] as const];
            }),
          );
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
    await instance.alarm();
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
      "people " + String(OWNER) + "," + String(ADMIN),
    ]);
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
