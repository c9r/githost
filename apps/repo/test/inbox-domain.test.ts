// The Inbox Domain itself: every contract fixture replayed against it (the callee's half of
// test/inbox-client.test.ts), and the invariants its writes keep: unread counts, read marks,
// settling (fold, priority, net nothing, any order), mutes, readability, the device cap and the
// push-service allowlist, quiet hours, the list's order, the agents' channel and the wake.
//
// Each test builds its world through the Domain's own routes. The ports are fakes on the instance
// (as RepoDomain's tests set theirs): the clock, which a test moves past a settle window; the push
// service; the wake queue; and the Tenant reads. The actor queue runs by calling the alarm.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  WebSocket,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Ctx from "../src/inbox/inbox-context.ts";
import type { InboxDomain } from "../src/inbox/inbox-domain.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as ChainSql from "../src/inbox/chain/chain-sql.ts";
import * as ThreadsSql from "../src/inbox/threads/threads-sql.ts";
import * as WatchesSql from "../src/inbox/watches/watches-sql.ts";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import type { Role } from "../src/repo/actions.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type * as Timeline from "../src/tenant/timeline/timeline.ts";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { isObject } from "../src/tenant/tenant-parse.ts";
import { deliveryOf } from "../src/inbox/inbox-json.ts";
import * as RetentionOps from "../src/inbox/retention/retention-ops.ts";
import {
  DEVICES_FULL_MESSAGE,
  MAX_DEVICES,
  PUSH_SERVICE_MESSAGE,
} from "../src/inbox/inbox.ts";
import type { IssuerName, Principal } from "@githost/lib/claims";
import {
  ACCOUNTS,
  REPOS,
  type Account,
  type Caller,
  type Fixture,
} from "./fixtures/fixture.ts";
import { INBOX_FIXTURES } from "./fixtures/inbox.ts";
import { acting, withCollab } from "./fixtures/collab-world.ts";
import { addAccount } from "./directory.ts";
import { answersFor, JOB_ID, reads } from "@githost/directory/read";
import { isWakeQueueMessage } from "@githost/lib/inbound";
import { noGrant } from "../src/tenant/reach/reach-grant.ts";
import * as HeldOps from "../src/inbox/held/held-ops.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const A = ACCOUNTS;

const LOGINS: Readonly<Record<Account, string>> = {
  person: "mona",
  stranger: "hubot",
  org: "octo-org",
  member: "lisa",
  newOrg: "new-org",
  agent: "mona-bot",
  orgAgent: "octo-bot",
};

const KEYS: Partial<Readonly<Record<IssuerName, string>>> = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
};

/** The grant version auth seals for person's agent, and its home holds (the fake's default). */
const AGENT_GRANT = 3;

function principal(as: Account): Principal {
  const owner = as === "agent" ? A.person : as === "orgAgent" ? A.org : null;
  return {
    kind: owner === null ? "user" : "agent",
    id: A[as],
    login: LOGINS[as],
    owner,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: owner === null ? null : AGENT_GRANT,
  };
}

async function sealFor(caller: Caller): Promise<string | null> {
  switch (caller.kind) {
    case "anonymous":
    case "runner":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: principal(caller.as),
      });
    case "service": {
      const key = KEYS[caller.iss];
      if (key === undefined) throw new Error("no test key for " + caller.iss);
      return testSeal({
        iss: caller.iss,
        key,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.for === null
            ? { anonymous: true as const }
            : { for: A[caller.for] }),
        },
      });
    }
  }
}

// ---- the fakes ----

interface Fake {
  /** Added to the real clock: a test moves time past a settle window by raising it. */
  skew: number;
  pushes: { readonly endpoint: string; readonly push: Ctx.Push }[];
  pushOutcome: Ctx.PushOutcome;
  wakes: Inbox.WakeMessage[];
  wakeThrows: boolean;
  /** Whether a budget covers the agent, as auth answers when the Inbox asks; and how often it asked. */
  covered: boolean;
  covers: number;
  coversOwed: number;
  /** A repository the Tenant says no one reads (every pair on it left out). */
  readable: Map<number, boolean>;
  /** A pair's role, as `<repoId>:<accountId>`; any other pair on a readable repository is read. */
  /** By "repo:account"; null for none, and "read" when it isn't said. */
  roles: Map<string, Role | null>;
  readableThrows: boolean;
  /** A Tenant that doesn't answer. */
  downTenant: number | null;
  readableCalls: number;
  /** A repository's Tenant, when it isn't mona's; null: the directory hasn't the repository. */
  homes: Map<number, number | null>;
  /** Each roles call's body. */
  asked: Reach.RolesBody[];
  /** Who stands in an organization, as `<orgId>:<accountId>`; anyone else is no one there. */
  grantVersion: number;
  /** The agent's grant at its home; null for one with no limits. */
  grant: Reach.AgentGrant | null;
  /** Who stands in for each retired agent. */
  heirs: Map<number, number>;
  /** Who sent a message, as the directory says. */
  senders: Map<number, Inbox.Sender>;
  /** The forwarded call that fails, once. */
  forwardFails: boolean;
  /** Outside calls made, by port. */
  calls: string[];
  /** The timeline copies each home was sent (tenant.recordMessages). */
  recorded: { homeId: number; body: Timeline.RecordBody }[];
  /** What the Inbox told repositories their comments' mentions were heard. */
  mentionsHeard: { repoId: number; heard: readonly unknown[] }[];
  /** recordMessages fails: as a home that's down (500) or refuses (404); null answers. */
  recordFails: number | null;
  /** The agent's home holds no grant for it (403 `no-grant`). */
  noGrant: boolean;
}

const freshFake = (): Fake => ({
  skew: 0,
  pushes: [],
  pushOutcome: { kind: "sent" },
  wakes: [],
  wakeThrows: false,
  covered: true,
  covers: 0,
  coversOwed: 0,
  readable: new Map(),
  roles: new Map(),
  readableThrows: false,
  downTenant: null,
  readableCalls: 0,
  homes: new Map(),
  asked: [],
  grantVersion: AGENT_GRANT,
  grant: null,
  heirs: new Map(),
  senders: new Map(),
  forwardFails: false,
  calls: [],
  recorded: [],
  mentionsHeard: [],
  recordFails: null,
  noGrant: false,
});

let fake: Fake = freshFake();

/**
 * The tests' clock: fixed at a day past the wall clock when the file loads, and moved only by
 * `fake.skew`. On the wall clock, every alarm the Inbox set was due at once, and workerd ran it
 * beside the drain a test was running itself: on a loaded machine the two raced, and a test saw a
 * queue half drained. A day ahead, every alarm falls after
 * the run, so only a test's own drains (runQueue) run, and what's due never depends on the machine.
 */
const CLOCK = Date.now() + 86_400_000;
const now = (): number => CLOCK + fake.skew;

const ports: Ctx.Ports = {
  now,
  push: {
    async send(address, push) {
      fake.calls.push("push");
      fake.pushes.push({ endpoint: address.endpoint, push });
      return fake.pushOutcome;
    },
  },
  wake: {
    async send(message) {
      fake.calls.push("wake");
      if (fake.wakeThrows) throw new Error("the wake queue is down");
      if (message.kind === "cover") {
        fake.covers++;
        fake.coversOwed++;
      } else fake.wakes.push(message);
    },
  },
  heir: {
    async of(accountId) {
      fake.calls.push("heir");
      const id = fake.heirs.get(accountId);
      return id === undefined ? null : { id, login: LOGINS.person };
    },
    async sender(accountId) {
      fake.calls.push("sender");
      return fake.senders.get(accountId) ?? null;
    },
    async deliver(accountId, body) {
      fake.calls.push("forward");
      if (fake.forwardFails) {
        fake.forwardFails = false;
        throw new Error("the heir's Inbox is down");
      }
      await InboxClient.forwardDeliveries(
        await forwardAccess("i" + String(accountId)),
        { accountId },
        body,
      );
    },
    async message(accountId, body) {
      fake.calls.push("forward");
      if (fake.forwardFails) {
        fake.forwardFails = false;
        throw new Error("the heir's Inbox is down");
      }
      return InboxClient.forwardMessage(
        await forwardAccess("i" + String(accountId)),
        { accountId },
        body,
      );
    },
  },
  held: {
    async answersFor(agent, recipient) {
      fake.calls.push("answersFor");
      return answersFor(reads(env.directory), agent, recipient);
    },
    async take(agent) {
      fake.calls.push("held");
      await InboxClient.held(await forwardAccess("i" + String(agent)), {
        accountId: agent,
      });
    },
  },
  repo: {
    async mentionsHeard(repoId, heard) {
      fake.mentionsHeard.push({ repoId, heard });
    },
  },
  tenant: {
    async ofRepos(repoIds) {
      fake.calls.push("ofRepos");
      return new Map(
        repoIds.flatMap((id): [number, number][] => {
          const home = fake.homes.get(id);
          return home === null ? [] : [[id, home ?? A.person]];
        }),
      );
    },
    async grant(_homeId, accountId) {
      fake.calls.push("grant");
      if (fake.noGrant) noGrant();
      return {
        accountId,
        version: fake.grantVersion,
        grant: fake.grant,
        stopped: null,
        stoppedBy: null,
        resumedAt: null,
        retiredAt: null,
      };
    },
    async recordMessages(homeId, body) {
      if (fake.recordFails !== null)
        throw new HttpError({
          status: fake.recordFails,
          type: "fake",
          message: "the home answered " + String(fake.recordFails),
        });
      fake.recorded.push({ homeId, body });
      return { recorded: body.messages.length };
    },
    async roles(tenantId, body) {
      fake.calls.push("roles");
      fake.readableCalls++;
      fake.asked.push(body);
      if (fake.readableThrows || tenantId === fake.downTenant)
        throw new Error("the Tenant is down");
      return {
        roles: body.repos
          .filter((repoId) => fake.readable.get(repoId) ?? true)
          .flatMap((repoId) =>
            body.accounts.flatMap((accountId) => {
              const role = fake.roles.get(
                String(repoId) + ":" + String(accountId),
              );
              return role === null
                ? []
                : [{ repoId, accountId, role: role ?? ("read" as const) }];
            }),
          ),
      };
    },
  },
};

/** repo's claim on another Inbox's forwarded routes, as the port signs it. */
async function forwardAccess(name: string): Promise<Inbox.DomainAccess> {
  return {
    InboxDomain: { getByName: () => stubOf(name) },
    token: (await sealFor(repoSvc("forward"))) ?? "",
  };
}

const inboxName = (as: Account): string => "i" + String(A[as]);
/**
 * An Inbox's stub whose every request first gives the object the test's ports. workerd evicts an
 * object that's been idle a while (one holding only a hibernating socket, for one), and the one it
 * starts in its place has the real ports: the wall clock, real pushes and wakes. Alone, a test rarely
 * waited that long; with four suites on one machine it did, and a delivery settled on the wall clock
 * while the test moved the fake one.
 */
const stubOf = (name: string): DurableObjectStub => {
  const stub = env.InboxDomain.getByName(name);
  return new Proxy(stub, {
    get(target, key, receiver): unknown {
      if (key !== "fetch") {
        const kept: unknown = Reflect.get(target, key, receiver);
        return kept;
      }
      return async (...args: Parameters<DurableObjectStub["fetch"]>) => {
        await withFakes(name);
        return target.fetch(...args);
      };
    },
  });
};

async function withFakes(name: string): Promise<void> {
  await runInDurableObject(
    env.InboxDomain.getByName(name),
    (d: InboxDomain) => {
      d.ports = ports;
    },
  );
}

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  const seal = await sealFor(caller);
  return stubOf(object).fetch("https://inbox.local" + path, {
    method,
    headers: {
      ...headers,
      ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

/** A call that must succeed; its JSON answer, or null for 204. */
async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(object, method, path, caller, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

const auth = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
const repoSvc = (purpose: string): Caller => ({
  kind: "service",
  iss: "repo",
  purpose,
  for: null,
});
const as = (who: Account): Caller => ({ kind: "seal", as: who });

/** The person's seal carrying a fine-grained token over these repositories. */
async function tokenSeal(
  repos: readonly number[] | "all",
  scopes: Readonly<Record<string, "read" | "write">> = { metadata: "read" },
): Promise<string> {
  return testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...principal("person"),
      token: {
        id: "t1",
        scopes,
        repos,
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    },
  });
}

/** `who`, an agent, looks in its own Inbox on a credential that says who's above it. */
async function chainOf(
  name: string,
  c: Inbox.Chain,
  who: "agent" | "orgAgent" = "agent",
): Promise<void> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...principal(who),
      owner: c.owner,
      chain: c.chain,
      grantVersion: AGENT_GRANT + c.version,
    },
  });
  // Its home holds the same grant while it calls.
  fake.grantVersion = AGENT_GRANT + c.version;
  const res = await stubOf(name).fetch("https://inbox.local/threads/count", {
    headers: { Authorization: "Bearer " + seal },
  });
  fake.grantVersion = AGENT_GRANT;
  expect(res.status).toBe(200);
  await res.text();
}

/** A GET on a fine-grained token narrowed to these repositories; its JSON answer. */
async function tokenGet(
  object: string,
  path: string,
  repos: readonly number[] | "all",
  scopes?: Readonly<Record<string, "read" | "write">>,
): Promise<unknown> {
  const res = await stubOf(object).fetch("https://inbox.local" + path, {
    headers: { Authorization: "Bearer " + (await tokenSeal(repos, scopes)) },
  });
  expect(res.status, path).toBe(200);
  return res.json();
}

/**
 * Drain the Inbox's queue as it stands at the fake clock: run its alarm until nothing is due, so a
 * test waits on the work, never on a count of runs. A message a run left to retry (a call that
 * failed, as one can under a full run's load) is brought due by moving the clock to it; one a drain
 * running beside this one holds is waited for. Never past MAX_RUNS.
 */
async function runQueue(name: string): Promise<void> {
  const MAX_RUNS = 60;
  for (let i = 0; i < MAX_RUNS; i++) {
    await runInDurableObject(stubOf(name), (d: InboxDomain) => {
      // Given again each run: an evicted Inbox comes back with the real ports (stubOf).
      d.ports = ports;
      return d.alarm();
    });
    const left = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        const at = now();
        const { sql } = state.storage;
        const next = QueueSql.nextDue(sql);
        const retry = sql
          .exec<{ at: number | null }>(
            "SELECT MIN(scheduled) AS at FROM actor_queue WHERE attempts > 0",
          )
          .one().at;
        const claimed = QueueSql.memory(sql).running !== undefined;
        return { due: next !== null && next <= at, retry, claimed, now: at };
      },
    );
    if (left.retry !== null && left.retry > left.now)
      fake.skew += left.retry - left.now;
    else if (left.claimed) await new Promise((r) => setTimeout(r, 10));
    else if (!left.due) {
      // The wake consumer's part: a budget that covers the agent lets the lines in.
      if (fake.coversOwed === 0) return;
      fake.coversOwed = 0;
      if (fake.covered) await ok(name, "POST", "/let-in", auth("let-in"));
    }
  }
}

/** The wakes said, without the word that nothing listens any more (its own test has that). */
const said = (): Inbox.WakeMessage[] =>
  fake.wakes.filter((m) => m.kind !== "gone");

/** Move the clock past every settle window, then run the queue. */
async function settle(name: string, ms = 10 * 60_000): Promise<void> {
  fake.skew += ms;
  await runQueue(name);
}

async function fresh(who: Account): Promise<string> {
  const name = inboxName(who);
  await withFakes(name);
  await ok(name, "DELETE", "/", auth("delete"));
  await ok(name, "POST", "/", auth("construct"), { accountId: A[who] });
  return name;
}

const personRepo: Inbox.RepoRef = {
  repoId: REPOS.personRepo,
  tenantId: A.person,
  visibility: "public",
};

/** A delivery on issue `n` of `repo`, its state in facets (or none). */
function delivery(
  n: number,
  over: Partial<Inbox.Delivery> & { readonly event: string },
): Inbox.Delivery {
  return {
    repo: personRepo,
    subject: {
      type: "Issue",
      number: n,
      title: "Issue " + String(n),
      url: "/repos/" + String(REPOS.personRepo) + "/issues/" + String(n),
    },
    reason: "mention",
    involved: null,
    actor: { accountId: A.stranger, kind: "User", ownerId: null },
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: 1_700_000_000_000 + n,
    ...over,
  };
}

const deliver = (name: string, d: Inbox.Delivery): Promise<unknown> =>
  ok(name, "POST", "/deliver", repoSvc("deliver"), d);

async function threadsOf(
  name: string,
  who: Account,
  query = "",
): Promise<Inbox.ThreadsAnswer> {
  const got = await ok(name, "GET", "/threads" + query, as(who));
  if (!isThreads(got)) throw new Error("not a threads answer");
  return got;
}

const isThreads = (v: unknown): v is Inbox.ThreadsAnswer =>
  typeof v === "object" && v !== null && "threads" in v && "next" in v;

const isStats = (v: unknown): v is Inbox.StatsAnswer =>
  typeof v === "object" && v !== null && "hours" in v;

type Counts = Omit<Inbox.StatsHour, "hour">;

/** The stats summed over the hours they span (a test's clock can cross an hour). */
async function statsOf(
  name: string,
  who: Account | Caller,
  path = "/stats",
): Promise<Counts> {
  const got = await ok(
    name,
    "GET",
    path,
    typeof who === "string" ? as(who) : who,
  );
  if (!isStats(got)) throw new Error("not a stats answer");
  const sum = {
    delivered: 0,
    pushed: 0,
    pushes: 0,
    taken: 0,
    takes: 0,
    nil: 0,
    fold: 0,
  };
  for (const h of got.hours) {
    sum.delivered += h.delivered;
    sum.pushed += h.pushed;
    sum.pushes += h.pushes;
    sum.taken += h.taken;
    sum.takes += h.takes;
    sum.nil += h.nil;
    sum.fold += h.fold;
  }
  return sum;
}

async function unread(name: string, who: Account): Promise<number> {
  const got = await ok(name, "GET", "/threads/count", as(who));
  return typeof got === "object" && got !== null && "unread" in got
    ? Number(got.unread)
    : -1;
}

const subscription = (endpoint: string): Inbox.Subscription => ({
  endpoint,
  keys: { p256dh: "BPk", auth: "aGk" },
});

// ---- the fixtures' world ----

/** test/fixtures/inbox.ts's world, through the routes: person's and agent's Inboxes, settled. */
async function buildWorld(): Promise<void> {
  fake = freshFake();
  for (const who of ["person", "stranger", "agent"] as const) {
    await withFakes(inboxName(who));
    await ok(inboxName(who), "DELETE", "/", auth("delete"));
  }
  const person = inboxName("person");
  await ok(person, "POST", "/", auth("construct"), { accountId: A.person });
  await ok(inboxName("agent"), "POST", "/", auth("construct"), {
    accountId: A.agent,
  });
  await deliver(
    person,
    INBOX_FIXTURES.theNotifydeliverConsumerDeliversAMention.body,
  );
  await ok(
    person,
    "POST",
    "/feed",
    repoSvc("feed"),
    INBOX_FIXTURES.repoFeedsAnOpenDecision.body,
  );
  await ok(person, "POST", "/marks/feed", as("person"), {
    at: 1_700_000_000_000,
  });
  // Settled before the devices register, so none has been used yet.
  await settle(person);
  for (let i = 1; i <= MAX_DEVICES; i++)
    await ok(person, "PUT", "/devices/dev-" + String(i), as("person"), {
      subscription: subscription("https://push.example.test/" + String(i)),
      name: "Device " + String(i),
      quiet: null,
      renews: null,
    });
}

/** Same keys, and each value the same kind of JSON value (null matching null only). */
function sameShape(got: unknown, want: unknown): boolean {
  if (want === null || got === null) return want === got;
  if (Array.isArray(want)) return Array.isArray(got);
  if (typeof want !== "object") return typeof got === typeof want;
  if (typeof got !== "object" || Array.isArray(got)) return false;
  const g = Object.keys(got).toSorted();
  const w = Object.keys(want).toSorted();
  return JSON.stringify(g) === JSON.stringify(w);
}

async function replayAgainstDomain(
  f: Fixture<unknown, unknown>,
): Promise<void> {
  if (f.object === null) throw new Error("an Inbox fixture names its object");
  const res = await call(f.object.name, f.method, f.path, f.caller, f.body);
  const text = await res.text();
  expect({ status: res.status, text }).toMatchObject({ status: f.status });
  const got: unknown = text === "" ? null : JSON.parse(text);
  if (f.answer === null) {
    expect(got).toBeNull();
    return;
  }
  expect(typeof got).toBe("object");
  if (got === null || typeof got !== "object" || typeof f.answer !== "object")
    return;
  for (const field of f.match)
    expect(Reflect.get(got, field), field).toEqual(
      Reflect.get(f.answer, field),
    );
  for (const [field, want] of Object.entries(f.answer))
    if (!f.match.includes(field))
      expect(sameShape(Reflect.get(got, field), want), field).toBe(true);
}

describe("an Inbox started without its name", () => {
  it("is constructed by its own body and no other, and runs its alarm", async () => {
    const name = "i" + String(A.person + 700_000);
    const id = env.InboxDomain.idFromName(name).toString();
    const stub = env.InboxDomain.get(env.InboxDomain.idFromString(id));
    await runInDurableObject(stub, (_d: InboxDomain, state) => {
      expect(state.id.name).toBeUndefined();
    });
    const other = await call(name, "POST", "/", auth("construct"), {
      accountId: A.person,
    });
    expect(other.status).toBe(400);
    await ok(name, "POST", "/", auth("construct"), {
      accountId: A.person + 700_000,
    });
    await runInDurableObject(stub, async (d: InboxDomain) => {
      await d.alarm();
    });
  });
});

describe("the Inbox against its contract fixtures", () => {
  beforeEach(buildWorld);
  for (const [key, f] of Object.entries(INBOX_FIXTURES))
    it(key + ": " + f.name, async () => {
      await replayAgainstDomain(f);
    });
});

// ---- the edge ----

describe("the Inbox's edge", () => {
  beforeEach(buildWorld);

  it("answers another principal's seal as if there were no Inbox", async () => {
    const res = await call(
      inboxName("person"),
      "GET",
      "/threads",
      as("stranger"),
    );
    expect(res.status).toBe(404);
    await res.text();
  });

  it("refuses an agent's older seal once its home holds a newer grant", async () => {
    fake.grantVersion = AGENT_GRANT + 1;
    const res = await call(inboxName("agent"), "GET", "/threads", as("agent"));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: "grant-stale" });
  });

  it("answers 404 to everything but construction before it's constructed", async () => {
    const name = inboxName("stranger");
    const res = await call(name, "GET", "/threads", as("stranger"));
    expect(res.status).toBe(404);
    await res.text();
  });

  it("makes no outside call on a delivery: settling runs on the queue", async () => {
    const name = inboxName("person");
    fake.calls = [];
    await deliver(
      name,
      delivery(9, {
        event: "e-9",
        repo: { ...personRepo, visibility: "private" },
      }),
    );
    expect(fake.calls).toEqual([]);
    await settle(name);
    expect(fake.calls).toContain("roles");
  });

  it("lists what's ready however many newer threads there are, with the account's notices and no messages", async () => {
    const name = await fresh("person");
    await deliver(
      name,
      delivery(501, { event: "ready-review", reason: "review_requested" }),
    );
    await settle(name);
    await deliver(
      name,
      delivery(502, {
        event: "ready-notice",
        reason: "account",
        repo: null,
        actor: null,
        subject: {
          type: "AccountNotice",
          title: "A budget is spent",
          url: "/settings/billing",
        },
      }),
    );
    await settle(name);
    for (const n of [503, 504, 505]) {
      await deliver(
        name,
        delivery(n, { event: "ready-" + String(n), reason: "subscribed" }),
      );
      await settle(name);
    }
    const titles = async (query: string) =>
      (await threadsOf(name, "person", query)).threads.map(
        (t) => t.subject.title,
      );
    // Newest first, two to a page: what's ready isn't on the first page of the whole list.
    expect(await titles("?limit=2")).toEqual(["Issue 505", "Issue 504"]);
    expect(await titles("?ready=true&limit=2")).toEqual([
      "A budget is spent",
      "Issue 501",
    ]);
  });

  it("takes a message from anyone, its own account and a stranger included, as a Message thread", async () => {
    const name = inboxName("person");
    // The directory names person a person: a message reaches them, from their own agents or anyone.
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const sent = await ok(name, "POST", "/messages", as("agent"), {
      text: "Can you look at the kiosk build?\nIt drops a frame.",
      repoId: null,
    });
    expect(
      typeof sent === "object" && sent !== null && "messageId" in sent
        ? typeof sent.messageId
        : null,
    ).toBe("string");
    await settle(name);
    const list = await threadsOf(name, "person");
    const m = list.threads.find((t) => t.subject.type === "Message");
    expect(m).toMatchObject({
      reason: "message",
      subject: { title: "Can you look at the kiosk build?" },
      text: "Can you look at the kiosk build?\nIt drops a frame.",
      actor: { accountId: A.agent, kind: "Bot" },
    });
    // GitHub's list takes a repository's threads; GET /user/notices the account's own.
    await deliver(name, delivery(41, { event: "place-1" }));
    await settle(name);
    const places = async (place: string) =>
      (await threadsOf(name, "person", "?all=true&place=" + place)).threads.map(
        (t) => (t.repo === null ? "account" : "repository"),
      );
    expect(new Set(await places("account"))).toEqual(new Set(["account"]));
    expect(new Set(await places("repository"))).toEqual(
      new Set(["repository"]),
    );
    const bad = await call(
      name,
      "GET",
      "/threads?place=elsewhere",
      as("person"),
    );
    expect(bad.status).toBe(400);
    await bad.text();
    // One reason's threads, whatever else is there.
    const all = (await threadsOf(name, "person", "?all=true")).threads;
    const messages = (
      await threadsOf(name, "person", "?all=true&reason=message")
    ).threads;
    expect(messages).toEqual(all.filter((t) => t.reason === "message"));
    expect(messages.length).toBeLessThan(all.length);
    const unknown = await call(
      name,
      "GET",
      "/threads?reason=messages",
      as("person"),
    );
    expect(unknown.status).toBe(400);
    await unknown.text();
    // To themself (a note to their own next session), and from someone under another root
    // (githost#105: anyone may message anyone).
    fake.calls = [];
    await ok(name, "POST", "/messages", as("person"), {
      text: "Note to self.",
      repoId: null,
    });
    await ok(name, "POST", "/messages", as("stranger"), {
      text: "Hello from elsewhere.",
      repoId: null,
    });
    // No Tenant is asked who may.
    expect(fake.calls).toEqual([]);
    await settle(name);
    const from = (await threadsOf(name, "person", "?all=true&reason=message"))
      .threads;
    expect(
      from
        .map((t) => [t.text, t.actor?.accountId])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["Can you look at the kiosk build?\nIt drops a frame.", A.agent],
      ["Hello from elsewhere.", A.stranger],
      ["Note to self.", A.person],
    ]);
  });

  it("tells a comment's repository when the agent it mentions heard it, and in which session", async () => {
    const name = await fresh("agent");
    // A comment's mention (its repository's event 42), and a line that isn't a comment's event.
    await deliver(
      name,
      delivery(5, { event: "r" + String(REPOS.personRepo) + ".42" }),
    );
    await deliver(name, delivery(6, { event: "n6" }));
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toEqual([]);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-9" },
    });
    const send = async (path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    const taken = (await send("/deliveries/take")) as {
      delivery: { deliveryId: string };
    };
    // Taken, not yet acknowledged: not heard.
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toEqual([]);
    await send("/deliveries/" + taken.delivery.deliveryId + "/ack");
    await settle(name, 2 * 60_000);
    expect(fake.mentionsHeard).toMatchObject([
      {
        repoId: REPOS.personRepo,
        heard: [{ seq: 42, accountId: A.agent, session: "s-9" }],
      },
    ]);
  });

  it("keeps a person's message as a note that steers the agent, and tells its home when its session heard it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    const sent = (await ok(name, "POST", "/messages", as("person"), {
      text: "Stop after the parser lands.",
      repoId: null,
    })) as Inbox.MessageAnswer;
    await settle(name, 2 * 60_000);
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages.map((m) => [r.homeId, m.direction, m.steering]),
      ),
    ).toEqual([[A.person, "received", true]]);
    // The agent's session takes it in: its home hears when, and in which session.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), session: "s-7" },
    });
    const send = async (path: string): Promise<unknown> => {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBeLessThan(300);
      const text = await res.text();
      return text === "" ? null : JSON.parse(text);
    };
    const taken = (await send("/deliveries/take")) as {
      delivery: { deliveryId: string };
    };
    fake.recorded = [];
    await send("/deliveries/" + taken.delivery.deliveryId + "/ack");
    await settle(name, 2 * 60_000);
    const heard = fake.recorded.flatMap((r) =>
      r.body.heard.map((h) => ({ ...h, homeId: r.homeId })),
    );
    expect(heard).toMatchObject([
      {
        homeId: A.person,
        id: sent.messageId,
        accountId: A.agent,
        session: "s-7",
      },
    ]);
  });

  it("says which of a person's messages a program sent through their token, at the line and the home (githost#112)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    const sendAs = async (
      credential: Principal["credential"],
      text: string,
    ): Promise<void> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { ...principal("person"), credential },
      });
      const res = await stubOf(name).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text, repoId: null }),
      });
      expect(res.status, await res.text()).toBe(201);
    };
    await sendAs(
      { kind: "token", id: "t-1", expiresAt: null, via: "agent-programs" },
      "Keep the sandbox.",
    );
    await sendAs({ kind: "signed-in" }, "Drop the sandbox.");
    await settle(name, 2 * 60_000);
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages.map((m) => [m.text, m.fromId, m.via]),
      ),
    ).toEqual([
      ["Keep the sandbox.", A.person, "agent-programs"],
      ["Drop the sandbox.", A.person, null],
    ]);
    const seal = await sealFor(as("agent"));
    const res = await stubOf(name).fetch(
      "https://inbox.local/deliveries/take",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (seal ?? "") },
      },
    );
    expect(res.status).toBe(200);
    const taken = await res.json<{
      delivery: { threads: readonly Inbox.Thread[] };
    }>();
    const byText = new Map(
      taken.delivery.threads.map((t) => [t.text, t.actor] as const),
    );
    expect(byText.get("Keep the sandbox.")).toMatchObject({
      accountId: A.person,
      via: "agent-programs",
    });
    expect(byText.get("Drop the sandbox.")).toMatchObject({
      accountId: A.person,
    });
    expect(byText.get("Drop the sandbox.")).not.toHaveProperty("via");
  });

  it("tells a message's sender when it was read, its session having taken it in, and tells no one else", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const sent = (await ok(name, "POST", "/messages", as("person"), {
      text: "Stop after the parser lands.",
      repoId: null,
    })) as Inbox.MessageAnswer;
    const path = "/messages/" + sent.messageId;
    // Sent, not yet read: before it settles, and once offered but not yet taken in.
    const before = (await ok(
      name,
      "GET",
      path,
      as("person"),
    )) as Inbox.MessageState;
    expect(before).toMatchObject({ messageId: sent.messageId, readAt: null });
    expect(typeof before.sentAt).toBe("number");
    await settle(name);
    expect(await ok(name, "GET", path, as("person"))).toMatchObject({
      readAt: null,
    });
    const taken = (await ok(name, "POST", "/deliveries/take", as("agent"))) as {
      delivery: { deliveryId: string };
    };
    expect(await ok(name, "GET", path, as("person"))).toMatchObject({
      readAt: null,
    });
    await ok(
      name,
      "POST",
      "/deliveries/" + taken.delivery.deliveryId + "/ack",
      as("agent"),
    );
    const read = (await ok(
      name,
      "GET",
      path,
      as("person"),
    )) as Inbox.MessageState;
    expect(read.readAt).not.toBe(null);
    expect(read.readAt ?? 0).toBeGreaterThanOrEqual(before.sentAt);
    // The recipient may ask too, and whoever answers for it, as its credential says.
    expect(await ok(name, "GET", path, as("agent"))).toEqual(read);
    await chainOf(name, { owner: A.person, chain: [A.member], version: 1 });
    expect(await ok(name, "GET", path, as("member"))).toEqual(read);
    // A stranger, and an id that isn't here, are told nothing.
    for (const [who, p] of [
      ["stranger", path],
      ["person", "/messages/0123456789abcdef"],
      ["person", "/messages/not-an-id"],
    ] as const) {
      const res = await call(name, "GET", p, as(who));
      expect(res.status).toBe(404);
      await res.text();
    }
  });

  it("says what waits without leasing it, until a take leases it (githost#287)", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const name = await fresh("agent");
    const waiting = async (): Promise<Inbox.TakeAnswer> =>
      (await ok(
        name,
        "GET",
        "/deliveries/waiting",
        as("agent"),
      )) as Inbox.TakeAnswer;
    expect((await waiting()).delivery).toBe(null);
    await ok(name, "POST", "/messages", as("person"), {
      text: "Which currency?",
      repoId: null,
    });
    await settle(name);
    // Read twice, the same: nothing leased.
    const first = await waiting();
    expect(first.delivery?.threads).toHaveLength(1);
    expect(await waiting()).toEqual(first);
    const taken = (await ok(
      name,
      "POST",
      "/deliveries/take",
      as("agent"),
    )) as Inbox.TakeAnswer;
    expect(taken.delivery?.threads).toHaveLength(1);
    expect(taken.delivery?.deliveryId).toBe(first.delivery?.deliveryId);
    // Leased to the take: no longer said to wait, here or in another session.
    expect((await waiting()).delivery).toBe(null);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken.delivery?.deliveryId ?? "") + "/ack",
      as("agent"),
    );
    expect((await waiting()).delivery).toBe(null);
  });

  it("lets who answered for an agent that sent a message ask, and keeps when a person read it to their own", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const inbox = await fresh("person");
    // An agent of person's that member answers for: [A.member, A.person] above it, as its seal says.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), chain: [A.member, A.person] },
    });
    const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "The parser landed.", repoId: null }),
    });
    expect(res.status).toBe(201);
    const { messageId } = await res.json<Inbox.MessageAnswer>();
    const path = "/messages/" + messageId;
    const ask = async (token: string): Promise<Inbox.MessageState> => {
      const r = await stubOf(inbox).fetch("https://inbox.local" + path, {
        headers: { Authorization: "Bearer " + token },
      });
      expect(r.status).toBe(200);
      return await r.json<Inbox.MessageState>();
    };
    await settle(inbox);
    const threadId = (await threadsOf(inbox, "person")).threads.find(
      (t) => t.subject.type === "Message",
    )?.threadId;
    await ok(
      inbox,
      "POST",
      "/threads/" + String(threadId) + "/read",
      as("person"),
    );
    // The person's own agent hears when they read it; so do they.
    expect((await ask(seal)).readAt).toEqual(expect.any(Number));
    expect(
      ((await ok(inbox, "GET", path, as("person"))) as Inbox.MessageState)
        .readAt,
    ).toEqual(expect.any(Number));
    // Another agent of the person's, which neither sent it nor answers for its sender, asks for them.
    const other = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), id: A.agent + 7, chain: [A.person] },
    });
    expect((await ask(other)).readAt).toEqual(expect.any(Number));
    // member answers for the sender, so it may ask; it isn't the person's, so it's told when it was
    // sent and nothing of when they read it.
    const above = (await ok(
      inbox,
      "GET",
      path,
      as("member"),
    )) as Inbox.MessageState;
    expect(Object.keys(above).toSorted()).toEqual(["messageId", "sentAt"]);
    expect(above.messageId).toBe(messageId);
    expect(typeof above.sentAt).toBe("number");
    const stranger = await call(inbox, "GET", path, as("stranger"));
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("leaves a person's message unread when their session takes and acknowledges it, until they open it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    const inbox = await fresh("person");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...principal("agent"), chain: [A.person] },
    });
    const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Which page first?", repoId: null }),
    });
    expect(res.status).toBe(201);
    await res.text();
    await settle(inbox);
    const taken = (await ok(
      inbox,
      "POST",
      "/deliveries/take",
      as("person"),
    )) as Inbox.TakeAnswer;
    const id = taken.delivery?.deliveryId ?? "";
    expect(id).not.toBe("");
    await ok(inbox, "POST", "/deliveries/" + id + "/ack", as("person"));
    await settle(inbox, 2 * 60_000);
    const unread = async () =>
      (await threadsOf(inbox, "person", "?all=true")).threads.find(
        (t) => t.subject.type === "Message",
      );
    // Shown in their session, or only counted there: still unread on githost (githost#287).
    const thread = await unread();
    expect(thread?.unread).toBe(true);
    await ok(
      inbox,
      "POST",
      "/threads/" + String(thread?.threadId) + "/read",
      as("person"),
    );
    expect((await unread())?.unread).toBe(false);
  });

  it("keeps a message in the timeline of each agent at either end, at its home, once the home answers", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    fake.recorded = [];
    fake.recordFails = 500;
    const sent = (await ok(bot, "POST", "/messages", as("agent"), {
      text: "Rebased on main.\nReady for you.",
      repoId: null,
    })) as Inbox.MessageAnswer;
    const waiting = async (): Promise<number> =>
      runInDurableObject(
        stubOf(bot),
        (_d: InboxDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT seq FROM timeline_out").toArray()
            .length,
      );
    // One copy for each end's home: the sender's (person) and this one's (the organization).
    expect(await waiting()).toBe(2);
    // A home that doesn't answer leaves them.
    await runQueue(bot);
    expect(fake.recorded).toEqual([]);
    expect(await waiting()).toBe(2);
    fake.recordFails = null;
    await settle(bot, 2 * 60_000);
    expect(await waiting()).toBe(0);
    const homes = fake.recorded.map((r) => r.homeId).sort((x, y) => x - y);
    expect(homes).toEqual([A.person, A.org].sort((x, y) => x - y));
    const base = {
      id: sent.messageId,
      fromId: A.agent,
      fromKind: "agent",
      toId: A.orgAgent,
      toKind: "agent",
      text: "Rebased on main.\nReady for you.",
      session: null,
    };
    expect(
      fake.recorded.find((r) => r.homeId === A.person)?.body.messages,
    ).toMatchObject([{ ...base, accountId: A.agent, direction: "sent" }]);
    expect(
      fake.recorded.find((r) => r.homeId === A.org)?.body.messages,
    ).toMatchObject([
      // Another owner's agent beside it isn't in its chain: not a note that steers it.
      {
        ...base,
        accountId: A.orgAgent,
        direction: "received",
        steering: false,
      },
    ]);
    // A seal refused (a key rotation) is asked again: the copies wait.
    fake.recorded = [];
    fake.recordFails = 403;
    await ok(bot, "POST", "/messages", as("agent"), {
      text: "Once more.",
      repoId: null,
    });
    await runQueue(bot);
    expect(await waiting()).toBe(2);
    fake.recordFails = null;
    await settle(bot, 2 * 60_000);
    expect(await waiting()).toBe(0);
    expect(
      fake.recorded.flatMap((r) => r.body.messages.map((m) => m.text)),
    ).toEqual(["Once more.", "Once more."]);
    // A home that refuses them (it's gone) has them dropped, and nothing else waits on it.
    fake.recorded = [];
    fake.recordFails = 404;
    await ok(bot, "POST", "/messages", as("agent"), {
      text: "And again.",
      repoId: null,
    });
    await runQueue(bot);
    expect(await waiting()).toBe(0);
    fake.recordFails = null;
  });

  it("keeps a message a person sent through their connector as theirs, and takes it from an organization's owner", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    fake.recorded = [];
    fake.recordFails = null;
    // The person's own id, through their Claude connector.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        kind: "connector",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      },
    });
    const res = await stubOf(bot).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Pick up #379.", repoId: null }),
    });
    expect(res.status, await res.text()).toBe(201);
    await settle(bot, 2 * 60_000);
    // Kept at the agent's home, from the person: in its stream like a note sent by hand.
    expect(
      fake.recorded.find((r) => r.homeId === A.org)?.body.messages,
    ).toMatchObject([
      {
        fromId: A.person,
        fromKind: "user",
        toId: A.orgAgent,
        accountId: A.orgAgent,
        direction: "received",
        text: "Pick up #379.",
      },
    ]);
  });

  it("takes a message to and from an organization's agent from anyone, member or not, and none to the organization", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.member, login: LOGINS.member });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, ?, ?, 'Organization', 1)",
      )
      .bind(A.org, LOGINS.org, LOGINS.org)
      .run();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'octo-bot', 'octo-bot')",
      )
      .bind(A.orgAgent, A.org)
      .run();
    const bot = await fresh("orgAgent");
    const send = async (name: string, from: Account): Promise<number> => {
      const res = await call(name, "POST", "/messages", as(from), {
        text: "hi",
        repoId: null,
      });
      await res.text();
      return res.status;
    };
    fake.calls = [];
    // Whoever made it, an owner, another owner's agent, a member, someone who left: the
    // organization stands nowhere in it (githost#105), and its Tenant is never asked.
    for (const from of ["person", "agent", "member", "stranger"] as const)
      expect([from, await send(bot, from)]).toEqual([from, 201]);
    const person = await fresh("person");
    expect(await send(person, "orgAgent")).toBe(201);
    expect(fake.calls.filter((c) => c !== "grant")).toEqual([]);
    // The organization itself hears no message: there's no one there.
    const org = await fresh("org");
    expect(await send(org, "person")).toBe(404);
    expect(await send(org, "orgAgent")).toBe(404);
    // Nor does an agent once it's revoked.
    await env.directory
      .prepare("UPDATE agents SET revoked = 1 WHERE id = ?")
      .bind(A.orgAgent)
      .run();
    expect(await send(bot, "person")).toBe(404);
    await env.directory
      .prepare("UPDATE agents SET revoked = 0 WHERE id = ?")
      .bind(A.orgAgent)
      .run();
    // It wakes the agent.
    const first = await stubOf(bot).fetch(
      "https://inbox.local/deliveries/take",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + (await sealFor(as("orgAgent"))) },
      },
    );
    expect(first.status).toBe(200);
    await first.text();
    expect(await send(bot, "stranger")).toBe(201);
    await settle(bot);
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w?.kind === "wake" ? w.authors : null).toContain(A.stranger);
  });

  it("takes a message across owners from another owner's agent that shares no repository, and wakes the agent for it", async () => {
    // The person's agent, and one that a stranger owns.
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.stranger, login: LOGINS.stranger });
    const theirs = A.agent + 7;
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const inbox = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent"),
        id: theirs,
        login: LOGINS.stranger + "/scout",
        owner: A.stranger,
        chain: [A.stranger],
      },
    });
    const send = async (text: string): Promise<number> => {
      fake.calls = [];
      const res = await stubOf(inbox).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text, repoId: null }),
      });
      await res.text();
      return res.status;
    };
    // Nothing in common, in no repository and no organization: taken, and no Tenant is asked.
    await ok(inbox, "POST", "/deliveries/take", as("agent"));
    expect(await send("Are you on the kiosk too?")).toBe(201);
    expect(fake.calls.filter((c) => c !== "grant")).toEqual([]);
    await settle(inbox);
    // It wakes the agent, and names its sender.
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w).toMatchObject({ authors: [theirs] });
    // And the agent is told it's someone else's agent.
    const taken = await ok(inbox, "POST", "/deliveries/take", as("agent"));
    expect(taken).toMatchObject({
      delivery: {
        threads: [{ text: "Are you on the kiosk too?", relation: "reader" }],
      },
    });
  });

  it("takes an agent's message to itself as a handover to its next session, which steers and wakes it", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
    const inbox = await fresh("agent");
    fake.recorded = [];
    fake.recordFails = null;
    await ok(inbox, "POST", "/deliveries/take", as("agent"));
    fake.calls = [];
    await ok(inbox, "POST", "/messages", as("agent"), {
      text: "Next session: the parser's half done; pick up at its tests.",
      repoId: null,
    });
    expect(fake.calls.filter((c) => c !== "grant")).toEqual([]);
    await settle(inbox, 2 * 60_000);
    // Kept at its home as a note that steers it, as its person's would.
    expect(
      fake.recorded.flatMap((r) =>
        r.body.messages
          .filter((m) => m.direction === "received")
          .map((m) => [r.homeId, m.fromId, m.steering]),
      ),
    ).toEqual([[A.person, A.agent, true]]);
    // And it wakes the agent, though the act is its own.
    const w = fake.wakes.find((m) => m.kind === "wake");
    expect(w?.kind === "wake" ? w.authors : null).toEqual([A.agent]);
  });

  it("names a read marker as main did: slashes and up to 300 characters, never a control character", async () => {
    const name = await fresh("stranger");
    const mark = (thing: string, at: number) =>
      call(
        name,
        "POST",
        "/marks/" + encodeURIComponent(thing),
        as("stranger"),
        {
          at,
        },
      );
    // A project's record, as web's overview names it, and the record's root.
    for (const thing of ["record:12/plans", "record:12/", "x".repeat(300)]) {
      expect(await (await mark(thing, 5)).json()).toEqual({ previous: null });
      expect(await (await mark(thing, 0)).json()).toEqual({ previous: 5 });
    }
    for (const thing of ["x".repeat(301), "a\nb"]) {
      const res = await mark(thing, 1);
      expect([thing.length, res.status]).toEqual([thing.length, 404]);
      await res.text();
    }
    // A time ahead of now is taken as now, and a marker never moves back.
    const ahead = Date.now() + 86_400_000;
    await (await mark("record:12/later", ahead)).text();
    const stood = await (
      await mark("record:12/later", 0)
    ).json<{
      previous: number;
    }>();
    expect(stood.previous).toBeLessThan(ahead);
    expect(stood.previous).toBeGreaterThan(ahead - 2 * 86_400_000);
    await (await mark("record:12/later", 1)).text();
    expect(await (await mark("record:12/later", 0)).json()).toEqual(stood);
  });

  it("takes the account's own writes only on its full credential, never a fine-grained token", async () => {
    const name = inboxName("person");
    const seal = await tokenSeal("all");
    const writes: [string, string, unknown][] = [
      ["PUT", "/mutes/repo/" + String(REPOS.personRepo), {}],
      ["DELETE", "/mutes/repo/" + String(REPOS.personRepo), null],
      ["DELETE", "/devices/d1", null],
      ["POST", "/marks/thing-1", { at: 1 }],
    ];
    for (const [method, path, body] of writes) {
      const res = await env.InboxDomain.getByName(name).fetch(
        "https://inbox.local" + path,
        {
          method,
          headers: {
            Authorization: "Bearer " + seal,
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
      );
      expect([method, path, res.status]).toEqual([method, path, 403]);
      await res.text();
    }
    // A token narrowed to other repositories lists none of this one's mutes.
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("person"),
      { label: "mona/kiosk", until: null },
    );
    const listed = async (repos: readonly number[]): Promise<unknown> =>
      Reflect.get(Object(await tokenGet(name, "/mutes", repos)), "mutes");
    expect(await listed([REPOS.personRepo])).toHaveLength(1);
    expect(await listed([REPOS.personRepo + 1])).toEqual([]);
    // One mute (a repository's subscription) likewise: in scope it's read, out of scope it's not there.
    const one = "/mutes/repo/" + String(REPOS.personRepo);
    expect(await tokenGet(name, one, [REPOS.personRepo])).toMatchObject({
      kind: "repo",
      key: String(REPOS.personRepo),
    });
    const outside = await stubOf(name).fetch("https://inbox.local" + one, {
      headers: {
        Authorization: "Bearer " + (await tokenSeal([REPOS.personRepo + 1])),
      },
    });
    expect(outside.status).toBe(404);
    await outside.text();
  });
});

// ---- a Repo's stream (notify at ingest) ----

describe("a Repo's stream of notifications", () => {
  beforeEach(buildWorld);

  const stream = { kind: "repo", id: REPOS.personRepo, epoch: 0 } as const;
  const item = (
    seq: number,
    d: unknown = delivery(20 + seq, { event: "r.0." + String(seq) }),
  ) => ({
    seq,
    at: 1_700_000_000_000,
    type: "inbox/delivery",
    delivery: d,
  });
  const send = (
    name: string,
    events: readonly unknown[],
    s: unknown = stream,
  ) =>
    ok(name, "POST", "/replication/deliver", repoSvc("replication"), {
      stream: s,
      events,
    });

  it("applies in order, acks a resend again without applying it twice, and applies past a gap", async () => {
    const name = await fresh("person");
    expect(await send(name, [item(1), item(2)])).toEqual({
      acked: 2,
      refused: [],
    });
    expect(await send(name, [item(2), item(3)])).toEqual({
      acked: 3,
      refused: [],
    });
    // A Repo numbers its items by its log, so a stream's seqs increase with gaps.
    expect(await send(name, [item(6)])).toEqual({ acked: 6, refused: [] });
    expect(await send(name, [item(5)])).toEqual({ acked: 6, refused: [] });
    await settle(name);
    const list = await threadsOf(name, "person");
    expect(
      list.threads
        .map((t) => t.subject.number)
        .sort((x, y) => (x ?? 0) - (y ?? 0)),
    ).toEqual([21, 22, 23, 26]);
  });

  it("refuses an event that isn't a delivery and acks past it", async () => {
    const name = await fresh("person");
    expect(await send(name, [item(1), item(2, { event: "" })])).toEqual({
      acked: 2,
      refused: [2],
    });
  });

  it("applies a decision the record feeds by its version, and refuses one that doesn't read", async () => {
    const name = await fresh("person");
    const decision = (seq: number, v: number, open: boolean) => ({
      seq,
      at: 1_700_000_000_000,
      type: "inbox/decision",
      decision: {
        repoId: REPOS.personRepo,
        path: "record/decisions/width.md",
        v,
        open,
        askedAt: 1_700_000_000_000,
        card: { kind: "file", title: "Width" },
      },
    });
    expect(
      await send(name, [
        decision(1, 5, true),
        // An older version, late: changes nothing.
        decision(2, 4, false),
        { seq: 3, at: 1, type: "inbox/decision", decision: { path: 1 } },
      ]),
    ).toEqual({ acked: 3, refused: [3] });
    const open = (await ok(name, "GET", "/decisions", as("person"))) as {
      decisions: { path: string; card: { title: string } }[];
      total: number;
    };
    expect(open.total).toBe(1);
    expect(open.decisions[0]?.card.title).toBe("Width");
    // A token narrowed to other repositories sees none of this one's decisions, asked or not.
    for (const path of [
      "/decisions",
      "/decisions?repoIds=" + String(REPOS.personRepo),
    ])
      expect(
        await tokenGet(name, path, [REPOS.personRepo + 1], { issues: "read" }),
        path,
      ).toMatchObject({ decisions: [], total: 0 });
    expect(
      await tokenGet(name, "/decisions", [REPOS.personRepo], {
        issues: "read",
      }),
    ).toMatchObject({ total: 1 });
    // Nor does one without `issues`, which says so.
    const without = await tokenGet(name, "/decisions", [REPOS.personRepo]);
    expect(without).toMatchObject({ decisions: [], total: 0 });
    expect(Reflect.get(Object(without), "withheld")).toContain("issues");
    await send(name, [decision(4, 6, false)]);
    expect(
      ((await ok(name, "GET", "/decisions", as("person"))) as { total: number })
        .total,
    ).toBe(0);
  });

  it("restarts at a transfer's newer epoch, and answers an older epoch 410", async () => {
    const name = await fresh("person");
    await send(name, [item(1), item(2)]);
    expect(await send(name, [item(1)], { ...stream, epoch: 1 })).toEqual({
      acked: 1,
      refused: [],
    });
    const old = await call(
      name,
      "POST",
      "/replication/deliver",
      repoSvc("replication"),
      {
        stream,
        events: [item(3)],
      },
    );
    expect(old.status).toBe(410);
    expect(await old.json()).toMatchObject({ type: "stream-superseded" });
  });

  it("takes a stream without an epoch as epoch 0", async () => {
    const name = await fresh("person");
    expect(
      await send(name, [item(1)], { kind: "repo", id: REPOS.personRepo }),
    ).toEqual({ acked: 1, refused: [] });
    expect(await send(name, [item(1), item(2)])).toEqual({
      acked: 2,
      refused: [],
    });
  });

  it("keeps the repositories the person watches, as each Repo's stream puts and removes its own", async () => {
    const name = await fresh("person");
    const at = 1_700_000_000_000;
    const listed = async () =>
      (
        (await ok(
          name,
          "GET",
          "/subscriptions",
          as("person"),
        )) as Inbox.SubscriptionsAnswer
      ).subscriptions;
    const repoId = REPOS.personRepo;
    expect(
      await send(name, [
        {
          seq: 1,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId,
          since: at,
        },
        // Another repository's: this stream can't speak for it.
        {
          seq: 2,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId: repoId + 1,
          since: at,
        },
      ]),
    ).toEqual({ acked: 2, refused: [2] });
    expect(await listed()).toEqual([{ repoId, at }]);
    // Listed only while they read it; the copy stays.
    const role = String(repoId) + ":" + String(A.person);
    fake.roles.set(role, null);
    expect(await listed()).toEqual([]);
    fake.roles.delete(role);
    expect(await listed()).toEqual([{ repoId, at }]);
    // A delete older than the watch leaves it, and a late put doesn't move it back.
    expect(
      await send(name, [
        {
          seq: 3,
          at: at + 9,
          type: "inbox/subscription-delete",
          repoId,
          since: at - 1,
        },
        {
          seq: 4,
          at: at + 9,
          type: "inbox/subscription-put",
          repoId,
          since: at - 1,
        },
      ]),
    ).toEqual({ acked: 4, refused: [] });
    expect(await listed()).toEqual([{ repoId, at }]);
    expect(
      await send(name, [
        {
          seq: 5,
          at: at + 9,
          type: "inbox/subscription-delete",
          repoId,
          since: at,
        },
      ]),
    ).toEqual({ acked: 5, refused: [] });
    expect(await listed()).toEqual([]);
  });

  it("keeps the person's watch copies by (repository, id), refusing odd ids and other repositories'", async () => {
    const name = await fresh("person");
    const at = 1_700_000_000_000;
    const put = (seq: number, watch: unknown) => ({
      seq,
      at,
      type: "inbox/watch-put",
      watch,
    });
    const w = (watchId: string, repoId: number = REPOS.personRepo) => ({
      repoId,
      watchId,
      ref: null,
      paths: ["AGENTS.md"],
    });
    expect(
      await send(name, [
        put(1, w("agents")),
        put(2, w("../odd")),
        put(3, w("agents", REPOS.personRepo + 1)),
        put(4, w("plans")),
        {
          seq: 5,
          at,
          type: "inbox/watch-delete",
          watch: { repoId: REPOS.personRepo, watchId: "plans" },
        },
      ]),
    ).toEqual({ acked: 5, refused: [2, 3] });
    const list = (await ok(
      name,
      "GET",
      "/watches?limit=1",
      as("person"),
    )) as Inbox.WatchesAnswer;
    expect(list.watches.map((x) => [x.repoId, x.watchId])).toEqual([
      [REPOS.personRepo, "agents"],
    ]);
    expect(list.next).toBe(String(REPOS.personRepo) + ":agents");
    const next = (await ok(
      name,
      "GET",
      "/watches?limit=1&cursor=" + String(list.next),
      as("person"),
    )) as Inbox.WatchesAnswer;
    expect(next.watches).toEqual([]);
    // A token narrowed to other repositories lists none of this one's watches.
    const narrowed = async (repos: readonly number[]): Promise<unknown> =>
      Reflect.get(Object(await tokenGet(name, "/watches", repos)), "watches");
    expect(await narrowed([REPOS.personRepo])).toHaveLength(1);
    expect(await narrowed([REPOS.personRepo + 1])).toEqual([]);
    for (const bad of ["abc", "x:y", "12:"]) {
      const res = await call(
        name,
        "GET",
        "/watches?cursor=" + bad,
        as("person"),
      );
      expect(res.status, bad).toBe(400);
      await res.text();
    }
  });

  describe("a list of what the owner keeps, when they read less than they did", () => {
    const at = 1_700_000_000_000;
    const watched = async (name: string, repoIds: readonly number[]) => {
      // Each repository's watches come on its own stream: kept here as the stream keeps them.
      await runInDurableObject(stubOf(name), (_d, state) => {
        for (const repoId of repoIds)
          WatchesSql.put(
            state.storage.sql,
            { repoId, watchId: "w", ref: null, paths: ["**"] },
            at,
          );
      });
    };
    const watches = async (name: string, q = "", who: Account = "person") =>
      (await ok(name, "GET", "/watches" + q, as(who))) as Inbox.WatchesAnswer;
    const mutes = async (name: string, q = "") =>
      (await ok(name, "GET", "/mutes" + q, as("person"))) as Inbox.MutesAnswer;

    it("leaves out a watch, and doesn't say a mute's repository, once they have no role there", async () => {
      const name = await fresh("person");
      const [kept, lost, gone] = [7001, 7002, 7003];
      await watched(name, [kept, lost, gone]);
      for (const id of [kept, lost, gone])
        await ok(name, "PUT", "/mutes/repo/" + String(id), as("person"), {
          label: "r" + String(id),
          until: null,
        });
      fake.homes.set(gone, null);
      expect((await watches(name)).watches.map((w) => w.repoId)).toEqual([
        kept,
        lost,
      ]);
      fake.roles.set(String(lost) + ":" + String(A.person), null);
      expect((await watches(name)).watches.map((w) => w.repoId)).toEqual([
        kept,
      ]);
      const listed = await mutes(name);
      expect(
        listed.mutes
          .map((m) => [m.key, m.repoId] as const)
          .toSorted(([a], [b]) => a.localeCompare(b)),
      ).toEqual([
        [String(kept), kept],
        [String(lost), null],
        [String(gone), null],
      ]);
      // A public repository counts as read: the owner's own role alone isn't what's asked.
      expect(fake.asked.every((b) => b.granted !== true)).toBe(true);
      // The mute can still be lifted.
      await ok(name, "DELETE", "/mutes/repo/" + String(lost), as("person"));
      expect((await mutes(name)).mutes).toHaveLength(2);
    });

    it("asks at most ten times a page, and the next page starts where it stopped", async () => {
      const name = await fresh("person");
      // 25 of one Tenant's (two calls), then one each of eleven others'.
      const many = Array.from({ length: 25 }, (_, i) => 7100 + i);
      const others = Array.from({ length: 11 }, (_, i) => 7200 + i);
      for (const id of others) fake.homes.set(id, id + 1000);
      await watched(name, [...many, ...others]);
      fake.asked = [];
      const first = await watches(name);
      expect(fake.asked).toHaveLength(10);
      expect(fake.asked.every((b) => b.repos.length <= 20)).toBe(true);
      expect(first.watches).toHaveLength(33);
      expect(first.next).toBe("7207:w");
      const rest = await watches(name, "?cursor=" + String(first.next));
      expect(rest.watches.map((w) => w.repoId)).toEqual([7208, 7209, 7210]);
      expect(rest.next).toBe(null);

      for (const id of [...many, ...others])
        await ok(name, "PUT", "/mutes/repo/" + String(id), as("person"), {
          label: "r" + String(id),
          until: null,
        });
      const seen: string[] = [];
      let next: string | null = "0";
      let pages = 0;
      while (next !== null) {
        fake.asked = [];
        const page: Inbox.MutesAnswer = await mutes(name, "?cursor=" + next);
        expect(fake.asked.length).toBeLessThanOrEqual(10);
        seen.push(...page.mutes.map((m) => m.key));
        next = page.next;
        pages++;
      }
      expect(pages).toBe(2);
      expect(new Set(seen).size).toBe(36);
      expect(seen).toHaveLength(36);
    });

    it("fails the page when a Tenant doesn't answer", async () => {
      const name = await fresh("person");
      await watched(name, [7001]);
      await ok(name, "PUT", "/mutes/repo/7001", as("person"), {
        label: "r",
        until: null,
      });
      fake.readableThrows = true;
      for (const path of ["/watches", "/mutes"]) {
        const res = await call(name, "GET", path, as("person"));
        expect([path, res.status]).toEqual([path, 503]);
        await res.text();
      }
    });

    it("asks for an agent with everyone above it", async () => {
      const name = await fresh("agent");
      await chainOf(name, { owner: A.person, chain: [A.person], version: 0 });
      await watched(name, [7001]);
      fake.asked = [];
      expect((await watches(name, "", "agent")).watches).toHaveLength(1);
      expect(fake.asked[0]).toMatchObject({
        accounts: [A.agent],
        chains: [{ accountId: A.agent, chain: [A.person] }],
      });
    });
  });

  it("refuses the stream route to anyone but repo's replication seal", async () => {
    const name = await fresh("person");
    const res = await call(
      name,
      "POST",
      "/replication/deliver",
      repoSvc("deliver"),
      {
        stream,
        events: [item(1)],
      },
    );
    expect(res.status).toBe(401);
    await res.text();
  });
});

// ---- settling and reading ----

describe("threads: settling, counts and reads", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  describe("a delivery asks who reads what waited", () => {
    const inRepo = (
      repoId: number,
      visibility: "public" | "private",
    ): Pick<Inbox.Delivery, "repo" | "subject"> => ({
      repo: { repoId, tenantId: A.person, visibility },
      subject: {
        type: "Issue",
        number: 1,
        title: "Issue in " + String(repoId),
        url: "/repos/" + String(repoId) + "/issues/1",
      },
    });
    /** An agent told of an issue in each repository, settled within `ms` of it. */
    const told = async (
      repos: readonly (readonly [number, "public" | "private"])[],
      ms?: number,
    ): Promise<string> => {
      const name = await fresh("agent");
      for (const [id, visibility] of repos)
        await deliver(
          name,
          delivery(1, {
            event: "e" + String(id),
            at: now(),
            ...inRepo(id, visibility),
          }),
        );
      await settle(name, ms);
      fake.asked = [];
      return name;
    };
    const titles = async (name: string): Promise<readonly string[]> => {
      const got = (await ok(
        name,
        "POST",
        "/deliveries/take",
        as("agent"),
      )) as Inbox.TakeAnswer;
      return (got.delivery?.threads ?? []).map((t) => t.subject.title);
    };
    const lose = (repoId: number): void => {
      fake.roles.set(String(repoId) + ":" + String(A.agent), null);
    };

    it("asks nothing for a line that just settled, and once for one that waited", async () => {
      const just = await told([[7401, "private"]], 10_000);
      expect(await titles(just)).toEqual(["Issue in 7401"]);
      expect(fake.asked).toEqual([]);
      const waited = await told([[7401, "private"]]);
      expect(await titles(waited)).toEqual(["Issue in 7401"]);
      expect(fake.asked).toHaveLength(1);
    });

    it("carries only what the agent reads now, one public when it settled too, and forgets the rest", async () => {
      const name = await told([
        [7411, "private"],
        [7412, "private"],
        [7413, "public"],
      ]);
      lose(7412);
      lose(7413);
      expect(await titles(name)).toEqual(["Issue in 7411"]);
      fake.roles.clear();
      const { threads } = await threadsOf(name, "agent", "?all=true");
      expect(threads.map((t) => t.subject.title)).toEqual(["Issue in 7411"]);
    });

    it("keeps back one whose Tenant doesn't answer, sends the rest, and asks again", async () => {
      const name = await told([
        [7421, "private"],
        [7422, "private"],
      ]);
      fake.homes.set(7422, A.person + 1);
      fake.downTenant = A.person + 1;
      expect(await titles(name)).toEqual(["Issue in 7421"]);
      fake.downTenant = null;
      expect(await titles(name)).toEqual([]);
      fake.skew += 31_000;
      expect(await titles(name)).toEqual(["Issue in 7422"]);
    });

    it("always carries an invitation", async () => {
      const name = await fresh("agent");
      lose(7431);
      await deliver(
        name,
        delivery(1, {
          event: "i1",
          repo: { repoId: 7431, tenantId: A.person, visibility: "private" },
          reason: "invitation",
          subject: {
            type: "RepositoryInvitation",
            title: "Invitation to join mona/den",
            url: "https://githost.test/api/v3/user/repository_invitations/1",
          },
        }),
      );
      await settle(name);
      expect(await titles(name)).toEqual(["Invitation to join mona/den"]);
    });
  });

  describe("in repositories the reader may no longer read", () => {
    const inRepo = (
      repoId: number,
    ): Pick<Inbox.Delivery, "repo" | "subject"> => ({
      repo: { repoId, tenantId: A.person, visibility: "private" },
      subject: {
        type: "Issue",
        number: 1,
        title: "Issue in " + String(repoId),
        url: "/repos/" + String(repoId) + "/issues/1",
      },
    });
    const tell = async (name: string, repoIds: readonly number[]) => {
      for (const id of repoIds)
        await deliver(
          name,
          delivery(1, { event: "e" + String(id), ...inRepo(id) }),
        );
      await settle(name);
    };
    const lose = (repoId: number): void => {
      fake.roles.set(String(repoId) + ":" + String(A.person), null);
    };

    it("leaves out a thread whose repository its reader can't read now, in the list and alone, and stops counting it", async () => {
      const name = await fresh("person");
      await tell(name, [7301, 7302]);
      const before = (await threadsOf(name, "person")).threads;
      const lost = before.find((t) => t.subject.title === "Issue in 7302");
      const kept = before.find((t) => t.subject.title === "Issue in 7301");
      if (lost === undefined || kept === undefined) throw new Error("threads");
      expect(await unread(name, "person")).toBe(2);
      lose(7302);
      const after = await threadsOf(name, "person", "?all=true");
      expect(after.threads.map((t) => t.threadId)).toEqual([kept.threadId]);
      expect(JSON.stringify(after)).not.toContain("7302");
      const alone = await call(
        name,
        "GET",
        "/threads/" + String(lost.threadId),
        as("person"),
      );
      expect(alone.status).toBe(404);
      await alone.text();
      // Done with, as a delivery would be: the count follows, and it doesn't come back.
      expect(await unread(name, "person")).toBe(1);
      fake.roles.set("7302:" + String(A.person), "read");
      expect(
        (await threadsOf(name, "person", "?all=true")).threads.map(
          (t) => t.threadId,
        ),
      ).toEqual([kept.threadId]);
    });

    it("shows a thread it couldn't check by its type alone, and asks again on the next read", async () => {
      const name = await fresh("person");
      await tell(name, [7311]);
      fake.readableThrows = true;
      const page = await threadsOf(name, "person");
      expect(page.threads).toMatchObject([
        {
          repo: null,
          hidden: "unchecked",
          subject: { type: "Issue", title: "", url: "/notifications" },
          actor: null,
          change: null,
        },
      ]);
      expect(JSON.stringify(page)).not.toContain("Issue in 7311");
      const at = "/threads/" + String(page.threads[0]?.threadId);
      expect(await ok(name, "GET", at, as("person"))).toEqual(page.threads[0]);
      fake.readableThrows = false;
      expect((await threadsOf(name, "person")).threads).toMatchObject([
        { repo: { repoId: 7311 }, subject: { title: "Issue in 7311" } },
      ]);
    });

    it("doesn't say what another repository it can't read wrote", async () => {
      const name = await fresh("person");
      await deliver(
        name,
        delivery(1, {
          event: "r1",
          ...inRepo(7321),
          reason: "author",
          state: {
            v: 1,
            now: {
              referenced: JSON.stringify({
                from: "public",
                number: 9,
                title: "Their plan",
                words: "see #1",
                repoId: 7322,
              }),
            },
            was: { referenced: "" },
          },
        }),
      );
      await settle(name);
      expect(JSON.stringify(await threadsOf(name, "person"))).toContain(
        "Their plan",
      );
      lose(7322);
      const [t] = (await threadsOf(name, "person")).threads;
      expect(t?.repo?.repoId).toBe(7321);
      expect(t?.change?.items).toEqual([
        { kind: "referenced", from: "private" },
      ]);
      expect(JSON.stringify(t)).not.toContain("Their plan");
    });

    it("always names the repository of an invitation to it", async () => {
      const name = await fresh("person");
      lose(7331);
      await deliver(
        name,
        delivery(1, {
          event: "i1",
          repo: { repoId: 7331, tenantId: A.person, visibility: "private" },
          reason: "invitation",
          subject: {
            type: "RepositoryInvitation",
            title: "Invitation to join mona/den",
            url: "https://githost.test/api/v3/user/repository_invitations/1",
          },
        }),
      );
      await settle(name);
      expect((await threadsOf(name, "person")).threads).toMatchObject([
        { repo: { repoId: 7331 } },
      ]);
    });

    it("asks at most ten Tenants a page, and the next page starts where it stopped", async () => {
      const name = await fresh("person");
      const ids = Array.from({ length: 12 }, (_, i) => 7340 + i);
      await tell(name, ids);
      for (const id of ids) fake.homes.set(id, id + 1000);
      fake.asked = [];
      const first = await threadsOf(name, "person");
      expect(fake.asked).toHaveLength(10);
      expect(first.threads).toHaveLength(10);
      const last = first.threads.at(-1);
      expect(first.next).toBe(
        String(last?.updatedAt) + "." + String(last?.threadId),
      );
      const rest = await threadsOf(
        name,
        "person",
        "?cursor=" + String(first.next),
      );
      expect(rest.next).toBe(null);
      expect(
        [...first.threads, ...rest.threads]
          .map((t) => t.repo?.repoId ?? 0)
          .toSorted((a, b) => a - b),
      ).toEqual(ids);
    });
  });

  it("counts unread threads, and reads and done take them out", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "a" }));
    await deliver(name, delivery(2, { event: "b" }));
    await deliver(name, delivery(3, { event: "c" }));
    expect(await unread(name, "stranger")).toBe(0);
    await settle(name);
    expect(await unread(name, "stranger")).toBe(3);
    const list = await threadsOf(name, "stranger");
    const [first, second] = list.threads;
    if (first === undefined || second === undefined) throw new Error("threads");
    await ok(
      name,
      "POST",
      "/threads/" + String(first.threadId) + "/read",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(2);
    await ok(
      name,
      "POST",
      "/threads/" + String(second.threadId) + "/done",
      as("stranger"),
    );
    expect(await unread(name, "stranger")).toBe(1);
    // Every signed-in page's header asks for this count: it reads the unread open threads alone
    // (threads_unread), never every open thread the Inbox has kept.
    const plan = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM threads INDEXED BY threads_unread WHERE unread = 1 AND done = 0 AND 1",
          )
          .toArray()
          .map((r) => r.detail)
          .join(" "),
    );
    expect(plan).toMatch(/threads_unread/);
    // Counted to at most UNREAD_MOST, whatever the Inbox holds: the header needs "99+", no more.
    await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state: DurableObjectState) => {
        for (let i = 0; i < ThreadsSql.UNREAD_MOST + 20; i++)
          state.storage.sql.exec(
            "INSERT INTO threads (key, subject, reason, updated_at) VALUES (?, '{}', 'mention', ?)",
            "0|Issue|many-" + String(i),
            i,
          );
      },
    );
    expect(await unread(name, "stranger")).toBe(ThreadsSql.UNREAD_MOST);
    const all = await threadsOf(name, "stranger", "?all=true");
    expect(all.threads.map((t) => t.threadId)).not.toContain(second.threadId);
    expect(
      all.threads.find((t) => t.threadId === first.threadId),
    ).toMatchObject({
      unread: false,
      change: null,
    });
    const gone = await call(
      name,
      "GET",
      "/threads/" + String(second.threadId),
      as("stranger"),
    );
    expect(gone.status).toBe(404);
    await gone.text();
  });

  it("forgets a thread 152 days after its last update, and keeps a newer one", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "old-1" }));
    await deliver(name, delivery(2, { event: "old-2" }));
    await settle(name);
    expect(
      (await threadsOf(name, "stranger", "?all=true")).threads,
    ).toHaveLength(2);
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await deliver(name, delivery(3, { event: "new-3", at: now() }));
    await settle(name);
    const left = (await threadsOf(name, "stranger", "?all=true")).threads;
    expect(left.map((t) => t.subject.title)).toEqual(["Issue 3"]);
  });

  it("marks read up to a time, in one repository only when it names one", async () => {
    const name = await fresh("stranger");
    const other: Inbox.RepoRef = { ...personRepo, repoId: 601 };
    await deliver(name, delivery(1, { event: "a", at: 1000 }));
    await deliver(name, delivery(2, { event: "b", at: 2000, repo: other }));
    await deliver(name, delivery(3, { event: "c", at: 3000 }));
    await settle(name);
    await ok(name, "POST", "/threads/read", as("stranger"), {
      lastReadAt: 2500,
      repoId: REPOS.personRepo,
    });
    const left = await threadsOf(name, "stranger");
    expect(
      left.threads.map((t) => t.updatedAt).toSorted((a, b) => a - b),
    ).toEqual([2000, 3000]);
    await ok(name, "POST", "/threads/read", as("stranger"), {
      lastReadAt: 2500,
      repoId: null,
    });
    expect(
      (await threadsOf(name, "stranger")).threads.map((t) => t.updatedAt),
    ).toEqual([3000]);
  });

  it("pages past a thread it can't show: a short page still says where the next begins", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "a", at: 1000 }));
    await deliver(name, delivery(2, { event: "b", at: 2000 }));
    await deliver(name, delivery(3, { event: "c", at: 3000 }));
    await settle(name);
    // The middle thread's subject is one this version no longer understands: it's left out.
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      state.storage.sql.exec(
        "UPDATE threads SET subject = '{}' WHERE updated_at = 2000",
      );
    });
    const first = await threadsOf(name, "stranger", "?limit=2");
    expect(first.threads.map((t) => t.updatedAt)).toEqual([3000]);
    if (first.next === null) throw new Error("the list ended early");
    const rest = await threadsOf(
      name,
      "stranger",
      "?limit=2&cursor=" + encodeURIComponent(first.next),
    );
    expect(rest.threads.map((t) => t.updatedAt)).toEqual([1000]);
    expect(rest.next).toBeNull();
    const many = await call(name, "GET", "/threads?limit=101", as("stranger"));
    expect(many.status).toBe(400);
    await many.text();
  });

  it("reading a subject moves what was seen: the next change says only what's new", async () => {
    const name = await fresh("stranger");
    const comments = (v: number, n: number): Inbox.Delivery =>
      delivery(4, {
        event: "c" + String(v),
        reason: "comment",
        state: {
          v,
          now: { comments: String(n) },
          was: { comments: String(n - 1) },
        },
      });
    await deliver(name, comments(1, 1));
    await deliver(name, comments(2, 2));
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1?.change?.items).toEqual([{ kind: "comments", count: 2 }]);
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 4, path: null },
      ],
    });
    expect(await unread(name, "stranger")).toBe(0);
    await deliver(name, comments(3, 3));
    await settle(name);
    const [t2] = (await threadsOf(name, "stranger")).threads;
    expect(t2?.change?.items).toEqual([{ kind: "comments", count: 1 }]);
  });

  it("quotes each comment by its author, takes back one deleted unheard, and forgets words once heard", async () => {
    const name = await fresh("stranger");
    const said = (id: number, by: number, words: string): string =>
      JSON.stringify({ by, at: id * 1000, words, more: false, passages: [] });
    const post = (v: number, id: number, by: number, words: string) =>
      delivery(6, {
        event: "w" + String(v),
        reason: "comment",
        state: {
          v,
          now: {
            comments: String(v),
            ["wrote:comment:" + String(id)]: said(id, by, words),
          },
          was: { comments: String(v - 1), ["wrote:comment:" + String(id)]: "" },
        },
      });
    await deliver(name, post(1, 11, ACCOUNTS.person, "First."));
    await deliver(name, post(2, 12, ACCOUNTS.agent, "Second."));
    // The first is deleted before anyone heard it.
    await deliver(
      name,
      delivery(6, {
        event: "d3",
        reason: "comment",
        state: {
          v: 3,
          now: { comments: "1", "wrote:comment:11": "" },
          was: { comments: "2", "wrote:comment:11": "" },
        },
      }),
    );
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1?.change?.items).toEqual([
      { kind: "comments", count: 1 },
      {
        kind: "wrote",
        what: "comment",
        id: 12,
        by: ACCOUNTS.agent,
        at: 12_000,
        words: "Second.",
        more: false,
        passages: [],
      },
    ]);
    // Its plain line leaves the words to the front, which names their authors.
    expect(t1?.change?.text).toBe("1 comment");
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 6, path: null },
      ],
    });
    await deliver(name, post(4, 13, ACCOUNTS.person, "Third."));
    await settle(name);
    const [t2] = (await threadsOf(name, "stranger")).threads;
    expect(
      t2?.change?.items.flatMap((c) => (c.kind === "wrote" ? [c.words] : [])),
    ).toEqual(["Third."]);
    // Heard words aren't kept: the slot holds only the one still unheard.
    const held = await runInDurableObject(
      stubOf(name),
      (_: InboxDomain, state) =>
        state.storage.sql
          .exec<{ now: string }>("SELECT now_facets AS now FROM slots")
          .toArray()
          .map((r) => {
            const v: unknown = JSON.parse(r.now);
            return typeof v === "object" && v !== null ? Object.keys(v) : [];
          }),
    );
    expect(held.flat().filter((k) => k.startsWith("wrote:"))).toEqual([
      "wrote:comment:13",
    ]);
  });

  it("rings for a run that waits for approval, once for all its workflows, and stops once it's approved, read or not", async () => {
    const name = await fresh("stranger");
    const runs = (v: number, facets: Record<string, [string, string]>) =>
      delivery(8, {
        event: "a" + String(v),
        reason: "approval_requested",
        at: v * 1000,
        state: {
          v,
          was: Object.fromEntries(
            Object.entries(facets).map(([k, [was]]) => ["approval:" + k, was]),
          ),
          now: Object.fromEntries(
            Object.entries(facets).map(([k, [, now]]) => [
              "approval:" + k,
              now,
            ]),
          ),
        },
      });
    await deliver(name, runs(1, { ci: ["", "h1"] }));
    await deliver(name, runs(2, { lint: ["", "h1"] }));
    await settle(name);
    const [t1] = (await threadsOf(name, "stranger")).threads;
    expect(t1).toMatchObject({ reason: "approval_requested" });
    expect(t1?.change?.items).toEqual([{ kind: "approval_requested" }]);
    expect(await unread(name, "stranger")).toBe(1);
    // One approved, the other still waits; both, and it waits for no one.
    await deliver(name, runs(3, { ci: ["h1", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    await deliver(name, runs(4, { lint: ["h1", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    // A newer push asks again; read, its approval by someone else is no news.
    await deliver(name, runs(5, { ci: ["", "h2"] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    await ok(name, "POST", "/subjects/read", as("stranger"), {
      subjects: [
        { repoId: REPOS.personRepo, type: "Issue", number: 8, path: null },
      ],
    });
    await deliver(name, runs(6, { ci: ["h2", ""] }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
  });

  describe("words edited or deleted after they were told", () => {
    const KEY = "wrote:comment:11";
    const said = (words: string): string =>
      JSON.stringify({
        by: ACCOUNTS.person,
        at: 11_000,
        words,
        more: false,
        passages: [],
      });
    const posted = (words: string) =>
      delivery(6, {
        event: "p1",
        reason: "comment",
        state: {
          v: 1,
          now: { comments: "1", [KEY]: said(words) },
          was: { comments: "0", [KEY]: "" },
        },
      });
    const rewritten = (v: number, words: string | null) =>
      delivery(6, {
        event: "e" + String(v) + ".words",
        reason: null,
        rewrite: true,
        state: {
          v,
          now: { [KEY]: words === null ? "" : said(words) },
          was: { [KEY]: "" },
        },
      });
    const wordsOf = (t: Inbox.Thread | undefined): string[] =>
      (t?.change?.items ?? []).flatMap((c) =>
        c.kind === "wrote" ? [c.words] : [],
      );
    /** Everything the Inbox stores of its slots and pushes, as text. */
    const stored = (name: string): Promise<string> =>
      runInDurableObject(stubOf(name), (_: InboxDomain, state) =>
        JSON.stringify([
          state.storage.sql.exec("SELECT * FROM slots").toArray(),
          state.storage.sql.exec("SELECT * FROM push_queue").toArray(),
        ]),
      );

    it("replaces them in a line still waiting and in an unread one, and rings nobody", async () => {
      const name = await fresh("stranger");
      await deliver(name, posted("The old secret."));
      await deliver(name, rewritten(2, "First new."));
      await settle(name);
      const [waited] = (await threadsOf(name, "stranger")).threads;
      expect(wordsOf(waited)).toEqual(["First new."]);
      await deliver(name, rewritten(3, "Second new."));
      // The old words go at once; the new ones settle, which asks who may read them.
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual(
        [],
      );
      await settle(name);
      const [edited] = (await threadsOf(name, "stranger")).threads;
      expect(wordsOf(edited)).toEqual(["Second new."]);
      expect(edited?.change?.text).toBe("1 comment");
      expect(edited?.updatedAt).toBe(waited?.updatedAt);
      // An older edit arriving late changes nothing.
      await deliver(name, {
        ...rewritten(2, "First new."),
        event: "late.words",
      });
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "Second new.",
      ]);
      // Deleted: the line stays, with nothing quoted, and nothing stored says any of it.
      await deliver(name, rewritten(4, null));
      const [gone] = (await threadsOf(name, "stranger")).threads;
      expect(gone?.unread).toBe(true);
      expect(wordsOf(gone)).toEqual([]);
      expect(await stored(name)).not.toMatch(/old secret|First new|Second new/);
      expect(await statsOf(name, "stranger")).toMatchObject({ delivered: 1 });
    });

    it("follows the sentence that named an issue: edited, edited again with nothing between, then deleted", async () => {
      const REF = "referenced:7.2.11";
      const ref = (words: string): string =>
        JSON.stringify({ from: "here", number: 2, title: "Billing", words });
      const named = (v: number, words: string | null, event: string) =>
        delivery(6, {
          event,
          reason: v === 1 ? "subscribed" : null,
          ...(v === 1 ? {} : { rewrite: true }),
          state: {
            v,
            now: { [REF]: words === null ? "" : ref(words) },
            was: { [REF]: "" },
          },
        });
      const refWords = (t: Inbox.Thread | undefined): string[] =>
        (t?.change?.items ?? []).flatMap((c) =>
          c.kind === "referenced" && c.from === "here" ? [c.words] : [],
        );
      const name = await fresh("stranger");
      await deliver(name, named(1, "#6 leaks the old secret.", "x1"));
      await settle(name);
      expect(refWords((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "#6 leaks the old secret.",
      ]);
      await deliver(name, named(4, "#6 is fine.", "n4a"));
      // Another repository's text edited twice with no event of its own between: the same version,
      // and the later words stand.
      await deliver(name, named(4, "#6 is fine now.", "n4b"));
      await settle(name);
      const [edited] = (await threadsOf(name, "stranger")).threads;
      expect(refWords(edited)).toEqual(["#6 is fine now."]);
      expect(edited?.change?.text).toBe(
        'mentioned in #2 "Billing": "#6 is fine now."',
      );
      // Deleted, or edited to name it no more: the line it made is taken back.
      await deliver(name, named(5, null, "n5"));
      await settle(name);
      expect((await threadsOf(name, "stranger")).threads).toEqual([]);
      expect(await stored(name)).not.toMatch(/old secret|is fine/);
    });

    it("writes nothing but the stream's place where none of them is held", async () => {
      const name = await fresh("stranger");
      await deliver(name, rewritten(2, "New."));
      const rows = await runInDurableObject(
        stubOf(name),
        (_: InboxDomain, state) =>
          ["slots", "threads", "seen", "push_queue"].map(
            (t) =>
              state.storage.sql
                .exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + t)
                .one().n,
          ),
      );
      expect(rows).toEqual([0, 0, 0, 0]);
    });

    it("says nothing to whoever holds none of them, or has read them, muted or not", async () => {
      const name = await fresh("stranger");
      await deliver(name, rewritten(2, "New."));
      await settle(name);
      expect((await threadsOf(name, "stranger")).threads).toEqual([]);
      await deliver(name, {
        ...posted("Old."),
        event: "p3",
        state: {
          v: 3,
          now: { comments: "1", [KEY]: said("Old.") },
          was: { comments: "0", [KEY]: "" },
        },
      });
      await settle(name);
      await ok(name, "POST", "/subjects/read", as("stranger"), {
        subjects: [
          { repoId: REPOS.personRepo, type: "Issue", number: 6, path: null },
        ],
      });
      await deliver(name, rewritten(4, "New again."));
      await settle(name);
      expect(await unread(name, "stranger")).toBe(0);
      expect(await stored(name)).not.toMatch(/Old\.|New/);
    });

    it("gives none of the new words to someone who lost the repository, and takes the old ones back", async () => {
      fake = freshFake();
      const name = await fresh("stranger");
      const on = String(REPOS.personRepo) + ":" + String(A.stranger);
      const hidden = {
        repo: { ...personRepo, visibility: "private" as const },
      };
      fake.roles.set(on, "read");
      // Public when they were told, private since: the edit says which.
      await deliver(name, posted("The old secret."));
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "The old secret.",
      ]);
      await deliver(name, { ...rewritten(2, "Still yours."), ...hidden });
      await settle(name);
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual([
        "Still yours.",
      ]);
      fake.roles.set(on, null);
      await deliver(name, { ...rewritten(3, "Not yours."), ...hidden });
      expect(wordsOf((await threadsOf(name, "stranger")).threads[0])).toEqual(
        [],
      );
      await settle(name);
      expect(JSON.stringify(await threadsOf(name, "stranger"))).not.toMatch(
        /old secret|Still yours|Not yours/,
      );
      expect(await stored(name)).not.toMatch(
        /old secret|Still yours|Not yours/,
      );
    });

    it("replaces them in a push held for quiet hours, which goes when it was going to", async () => {
      fake = freshFake();
      const name = await fresh("stranger");
      const minute = Math.floor(((now() + 10 * 60_000) % 86_400_000) / 60_000);
      await ok(name, "PUT", "/devices/quiet", as("stranger"), {
        subscription: subscription("https://push.example.test/quiet"),
        name: "Phone",
        quiet: {
          start: (minute + 1435) % 1440,
          end: (minute + 120) % 1440,
          zone: "UTC",
        },
        renews: null,
      });
      await deliver(name, posted("The old secret."));
      await settle(name);
      expect(fake.pushes).toEqual([]);
      await deliver(name, rewritten(2, "Corrected."));
      expect(await stored(name)).not.toContain("old secret");
      await settle(name, 3 * 60 * 60_000);
      expect(fake.pushes.map((p) => p.push.body)).toEqual([
        "You commented \u00b7 1 new comment \u00b7 \u201cCorrected.\u201d",
      ]);
    });

    it("gives an agent whose lease ran out the new words, and one that took the old ones nothing more", async () => {
      const name = await fresh("agent");
      const take = async (): Promise<Inbox.Taken | null> => {
        const got = await ok(name, "POST", "/deliveries/take", as("agent"));
        return (got as Inbox.TakeAnswer).delivery;
      };
      await deliver(name, { ...posted("Old."), reason: "mention" });
      await settle(name);
      expect(wordsOf((await take())?.threads[0])).toEqual(["Old."]);
      await deliver(name, rewritten(2, "New."));
      await settle(name, 5 * 60_000);
      const again = await take();
      expect(wordsOf(again?.threads[0])).toEqual(["New."]);
      // Edited once more while the session holds it: what it took in is heard, and nothing rings.
      await deliver(name, rewritten(3, "Newer."));
      await ok(
        name,
        "POST",
        "/deliveries/" + String(again?.deliveryId) + "/ack",
        as("agent"),
      );
      await settle(name);
      expect(await take()).toBeNull();
    });
  });

  it("folds into an unread thread silently, and rings again only when the reason rises", async () => {
    const name = await fresh("stranger");
    await deliver(
      name,
      delivery(5, {
        event: "c1",
        reason: "comment",
        at: 1000,
        state: { v: 1, now: { comments: "1" }, was: { comments: "0" } },
      }),
    );
    await settle(name);
    await deliver(
      name,
      delivery(5, {
        event: "c2",
        reason: "comment",
        at: 2000,
        state: { v: 2, now: { comments: "2" }, was: { comments: "1" } },
      }),
    );
    await settle(name);
    const [folded] = (await threadsOf(name, "stranger")).threads;
    expect(folded).toMatchObject({ updatedAt: 1000, reason: "comment" });
    expect(folded?.change?.items).toEqual([{ kind: "comments", count: 2 }]);
    await deliver(
      name,
      delivery(5, {
        event: "r3",
        reason: "review_requested",
        at: 3000,
        state: { v: 3, now: { review: "1" }, was: { review: "0" } },
      }),
    );
    await settle(name);
    const [rang] = (await threadsOf(name, "stranger")).threads;
    expect(rang).toMatchObject({ updatedAt: 3000, reason: "review_requested" });
    expect(await statsOf(name, "stranger")).toMatchObject({
      delivered: 2,
      fold: 1,
    });
  });

  it("settles a change undone within its window to nothing, in either order", async () => {
    for (const order of [
      [1, 2],
      [2, 1],
    ] as const) {
      const name = await fresh("stranger");
      for (const v of order)
        await deliver(
          name,
          delivery(6, {
            event: "as" + String(v),
            reason: "assign",
            state: {
              v,
              now: { assigned: v === 1 ? "1" : "0" },
              was: { assigned: v === 1 ? "0" : "1" },
            },
          }),
        );
      await settle(name);
      expect(await unread(name, "stranger")).toBe(0);
      expect(await statsOf(name, "stranger")).toMatchObject({
        delivered: 0,
        nil: 1,
      });
    }
  });

  it("rings a request in two seconds, whatever slower change its subject also has", async () => {
    const ask = (v: number, reason: Inbox.Reason): Inbox.Delivery =>
      delivery(7, {
        event: "q" + String(v),
        reason,
        state:
          reason === "state_change"
            ? { v, now: { state: "closed" }, was: { state: "open" } }
            : { v, now: { assigned: "1" }, was: { assigned: "0" } },
      });
    for (const order of [
      ["assign"],
      ["state_change", "assign"],
      ["assign", "state_change"],
    ] as const) {
      const name = await fresh("stranger");
      for (const [i, reason] of order.entries())
        await deliver(name, ask(i + 1, reason));
      await settle(name, 1_000);
      expect(await unread(name, "stranger"), order.join()).toBe(0);
      await settle(name, 1_500);
      expect(await unread(name, "stranger"), order.join()).toBe(1);
    }
    // A slower change alone still waits for more.
    const name = await fresh("stranger");
    await deliver(name, ask(1, "state_change"));
    await settle(name, 5_000);
    expect(await unread(name, "stranger")).toBe(0);
    await settle(name, 26_000);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("settles a line whose deadline moved while another waits longer, at its own time", async () => {
    const name = await fresh("stranger");
    const at0 = 1_700_000_000_000;
    const on = (n: number, v: number, reason: Inbox.Reason): Promise<unknown> =>
      deliver(
        name,
        delivery(n, { event: "w" + String(v), reason, at: at0 + v }),
      );
    // One that waits 30 s, so the turn that fires the next line leaves a successor for it.
    await on(1, 1, "state_change");
    await on(2, 2, "comment");
    await settle(name, 5_500);
    expect(await unread(name, "stranger")).toBe(1);
    // A second comment moves the third line's deadline past the turn queued for its first.
    await on(3, 3, "comment");
    await settle(name, 3_000);
    await on(3, 4, "comment");
    await settle(name, 2_500);
    expect(await unread(name, "stranger")).toBe(1);
    await settle(name, 3_000);
    expect(await unread(name, "stranger")).toBe(2);
  });

  it("ignores an event it has seen; a late older version moves what was seen, not what is", async () => {
    const name = await fresh("stranger");
    const d = delivery(7, {
      event: "same",
      reason: "assign",
      state: { v: 5, now: { assigned: "1" }, was: { assigned: "0" } },
    });
    await deliver(name, d);
    await deliver(name, d);
    await settle(name);
    const list = await threadsOf(name, "stranger");
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.change?.items).toEqual([
      { kind: "assigned", on: true },
    ]);
    // Another subject: assigned at 5, and late, unassigned at 3. Before 3 it was assigned, as it is.
    await deliver(name, {
      ...d,
      subject: { ...d.subject, number: 8 },
      event: "eight",
    });
    await deliver(name, {
      ...d,
      subject: { ...d.subject, number: 8 },
      event: "older",
      state: { v: 3, now: { assigned: "0" }, was: { assigned: "1" } },
    });
    await settle(name);
    const after = await threadsOf(name, "stranger");
    expect(after.threads.map((t) => t.subject.number)).toEqual([7]);
  });

  it("lists newest first, a page at a time", async () => {
    const name = await fresh("stranger");
    for (const n of [1, 2, 3])
      await deliver(
        name,
        delivery(n, { event: "p" + String(n), at: n * 1000 }),
      );
    await settle(name);
    const page1 = await threadsOf(name, "stranger", "?limit=2");
    expect(page1.threads.map((t) => t.updatedAt)).toEqual([3000, 2000]);
    expect(page1.next).not.toBeNull();
    const page2 = await threadsOf(
      name,
      "stranger",
      "?limit=2&cursor=" + encodeURIComponent(page1.next ?? ""),
    );
    expect(page2.threads.map((t) => t.updatedAt)).toEqual([1000]);
    expect(page2.next).toBeNull();
  });

  it("fires a private repository's slot only once the principal reads it", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 777,
      visibility: "private",
    };
    fake.readable.set(777, false);
    await deliver(name, delivery(1, { event: "x", repo: secret }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    expect(fake.readableCalls).toBe(1);
    // The Tenant failing: the slot waits and settles once it answers, with no new delivery.
    fake.readable.set(777, true);
    fake.readableThrows = true;
    await deliver(name, delivery(2, { event: "y", repo: secret }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    fake.readableThrows = false;
    await settle(name);
    // The one it was mentioned in before it could read it, too.
    expect(await unread(name, "stranger")).toBe(2);
  });

  it("tells a team's member nothing of a private repository they can't read", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    await deliver(
      name,
      delivery(1, { event: "t", repo: secret, reason: "team_mention" }),
    );
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
  });

  it("tells an invitation to a private repository its invitee can't read yet: it's what lets them in", async () => {
    const name = await fresh("stranger");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 780,
      visibility: "private",
    };
    fake.readable.set(780, false);
    await deliver(
      name,
      delivery(1, {
        event: "invitation-1",
        repo: secret,
        reason: "invitation",
        subject: {
          type: "RepositoryInvitation",
          title: "Invitation to join mona/secret",
          url: "/api/v3/user/repository_invitations/1",
        },
      }),
    );
    // An ask: it rings in two seconds.
    await settle(name, 2_000);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("keeps a line addressed to someone who can't read it yet, and tells them once they can", async () => {
    const name = await fresh("agent");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    const said = (n: number, over: Partial<Inbox.Delivery>) =>
      deliver(
        name,
        delivery(n, { event: "late" + String(n), repo: secret, ...over }),
      );
    await said(1, {
      reason: "assign",
      state: { v: 1, now: { assigned: "1" }, was: { assigned: "0" } },
    });
    await said(2, { reason: "comment" });
    await settle(name);
    // Nothing is listed, counted, offered or waking, and what it only followed is gone.
    expect(await unread(name, "agent")).toBe(0);
    expect((await threadsOf(name, "agent")).threads).toEqual([]);
    expect(
      await ok(name, "POST", "/deliveries/take", as("agent")),
    ).toMatchObject({ delivery: null });
    expect(fake.wakes).toEqual([]);
    const held = (): Promise<string[]> =>
      runInDurableObject(
        env.InboxDomain.getByName(name),
        (_: InboxDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ key: string }>("SELECT key FROM slots")
            .toArray()
            .map((r) => r.key),
      );
    expect(await held()).toHaveLength(1);
    // An hour on, it's given the repository; it hears within as long again.
    await settle(name, 3_600_000);
    expect(await unread(name, "agent")).toBe(0);
    fake.readable.set(778, true);
    await settle(name, 4_500_000);
    expect((await threadsOf(name, "agent")).threads).toMatchObject([
      { reason: "assign" },
    ]);
  });

  it("gives up after a week on what someone never comes to read, and keeps only so many from one repository", async () => {
    const name = await fresh("agent");
    const secret: Inbox.RepoRef = {
      ...personRepo,
      repoId: 778,
      visibility: "private",
    };
    fake.readable.set(778, false);
    const count = (): Promise<number> =>
      runInDurableObject(
        env.InboxDomain.getByName(name),
        (_: InboxDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots")
            .one().n,
      );
    await deliver(
      name,
      delivery(1, { event: "w1", repo: secret, reason: "assign" }),
    );
    let asked = 0;
    for (let day = 0; day < 8; day++) {
      fake.calls = [];
      await settle(name, 86_400_000);
      asked += fake.calls.filter((c) => c.startsWith("roles")).length;
    }
    expect(await count()).toBe(0);
    expect(asked).toBeLessThan(10);
    // A stranger's own repository fills its places and no one else's.
    const other: Inbox.RepoRef = { ...secret, repoId: 779 };
    fake.readable.set(779, false);
    for (let n = 0; n < 30; n++)
      await deliver(
        name,
        delivery(100 + n, {
          event: "m" + String(n),
          repo: other,
          reason: "mention",
        }),
      );
    await settle(name);
    expect(await count()).toBe(20);
    await deliver(
      name,
      delivery(1, { event: "w2", repo: secret, reason: "assign" }),
    );
    await settle(name);
    expect(await count()).toBe(21);
    fake.readable.set(778, true);
    await settle(name);
    expect((await threadsOf(name, "agent")).threads).toMatchObject([
      { reason: "assign" },
    ]);
  });

  it("delivers an account notice at once, as its own thread", async () => {
    const name = await fresh("stranger");
    await ok(name, "POST", "/deliver", auth("deliver"), {
      ...delivery(0, { event: "notice-1" }),
      repo: null,
      subject: {
        type: "AccountNotice",
        title: "80% used",
        url: "/settings/billing",
      },
      reason: "account",
      actor: null,
    });
    expect(await unread(name, "stranger")).toBe(1);
    expect((await threadsOf(name, "stranger")).threads[0]).toMatchObject({
      repo: null,
      reason: "account",
    });
  });

  it("folds account notices that share a cause into one line, counting the agents (program#393 journey 6)", async () => {
    const name = await fresh("stranger");
    const ended = (n: number, agent: number) =>
      ok(name, "POST", "/deliver", auth("deliver"), {
        ...delivery(0, { event: "ended:" + String(agent) + ":" + String(n) }),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "runner:r1:1000",
          title: "agent-" + String(agent) + " stopped without being asked",
          url: "/agents/stranger/agent-" + String(agent),
          many: {
            title: "{n} of your agents stopped at once, without being asked",
            url: "/agents",
          },
        },
        reason: "account",
        actor: { accountId: agent, kind: "Bot", ownerId: null },
      });
    await ended(1, 2 ** 40 + 1);
    expect((await threadsOf(name, "stranger")).threads).toMatchObject([
      {
        subject: {
          title: "agent-1099511627777 stopped without being asked",
          url: "/agents/stranger/agent-1099511627777",
        },
      },
    ]);
    await ended(2, 2 ** 40 + 2);
    await ended(3, 2 ** 40 + 3);
    // The same agent again counts once.
    await ended(4, 2 ** 40 + 3);
    const { threads } = await threadsOf(name, "stranger");
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({
      unread: true,
      subject: {
        title: "3 of your agents stopped at once, without being asked",
        url: "/agents",
      },
    });
    // Another cause is a line of its own.
    await ok(name, "POST", "/deliver", auth("deliver"), {
      ...delivery(0, { event: "ended:9:9" }),
      repo: null,
      subject: {
        type: "AccountNotice",
        id: "runner:r2:2000",
        title: "agent-9 stopped without being asked",
        url: "/agents/stranger/agent-9",
        many: { title: "{n} of your agents stopped at once", url: "/agents" },
      },
      reason: "account",
      actor: { accountId: 2 ** 40 + 9, kind: "Bot", ownerId: null },
    });
    expect((await threadsOf(name, "stranger")).threads).toHaveLength(2);
  });

  it("refuses a delivery sealed for another account, and takes one sealed for its own (repo's key asks)", async () => {
    const name = await fresh("stranger");
    const forPerson = await call(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "repo", purpose: "deliver", for: "person" },
      delivery(0, { event: "key-ask:1:1" }),
    );
    expect(forPerson.status).toBe(403);
    await ok(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "repo", purpose: "deliver", for: "stranger" },
      delivery(0, { event: "key-ask:1:2" }),
    );
  });
});

// ---- mutes ----

describe("involved: what a delivery's item makes searchable", () => {
  beforeEach(buildWorld);

  const involved = (title: string, updatedAt: number): Inbox.Involved => ({
    kind: "issue",
    key: "7",
    title,
    authorId: A.stranger,
    updatedAt,
  });

  const search = async (q: string): Promise<string[]> => {
    const a = await ok(
      inboxName("person"),
      "GET",
      "/involved?q=" + q,
      as("person"),
    );
    expect(a).toMatchObject({ next: null });
    const items: unknown = Reflect.get(Object(a), "items");
    return Array.isArray(items)
      ? items.map((i: unknown) => String(Reflect.get(Object(i), "title")))
      : [];
  };

  it("indexes an item, replaces it when it changes, and keeps the newer one", async () => {
    const name = inboxName("person");
    await deliver(
      name,
      delivery(7, { event: "inv-1", involved: involved("Rounding bug", 10) }),
    );
    expect(await search("rounding")).toEqual(["Rounding bug"]);
    // The same item again, newer: one row, the new title searchable and the old one gone.
    await deliver(
      name,
      delivery(7, { event: "inv-2", involved: involved("Penny drift", 20) }),
    );
    expect(await search("penny")).toEqual(["Penny drift"]);
    expect(await search("rounding")).toEqual([]);
    // An older snapshot arriving late changes nothing.
    await deliver(
      name,
      delivery(7, { event: "inv-3", involved: involved("Stale", 15) }),
    );
    expect(await search("stale")).toEqual([]);
  });

  it("keeps what an item is called and not its text, and forgets it after 152 days", async () => {
    const name = inboxName("person");
    const start = CLOCK;
    // A sender from before this sends the text too: it isn't kept.
    const long = {
      ...involved("Long report", start),
      key: "8",
      body: "the zeppelin's password",
    };
    await deliver(name, delivery(8, { event: "inv-long", involved: long }));
    expect(await search("report")).toEqual(["Long report"]);
    expect(await search("zeppelin")).toEqual([]);
    const found = await ok(name, "GET", "/involved?q=report", as("person"));
    expect(JSON.stringify(found)).not.toContain("zeppelin");
    // Past retention, a newer delivery's prune takes the old item, index and all.
    fake.skew += RetentionOps.KEEP_MS + 3_600_000;
    await deliver(
      name,
      delivery(7, {
        event: "inv-new",
        at: start + fake.skew,
        involved: involved("Fresh", start + fake.skew),
      }),
    );
    await settle(name);
    expect(await search("report")).toEqual([]);
    expect(await search("fresh")).toEqual(["Fresh"]);
    const far = await call(name, "GET", "/involved?cursor=1000", as("person"));
    expect(far.status).toBe(400);
    await far.text();
  });
});

describe("mutes", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  it("holds at most 1,000 mutes in force (watches are written in the Repo Domain)", async () => {
    const name = await fresh("stranger");
    await runInDurableObject(stubOf(name), (_: InboxDomain, state) => {
      for (let i = 0; i < 1_000; i++) {
        state.storage.sql.exec(
          "INSERT INTO mutes (kind, key, target, repo_id, label, until, created_at) VALUES ('thread', ?, ?, NULL, 'm', NULL, 0)",
          String(i + 1),
          String(i + 1),
        );
      }
    });
    const mute = await call(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
      { label: "mona/kiosk", until: null },
    );
    expect(mute.status).toBe(422);
    expect(await mute.json()).toMatchObject({ type: "too-many-mutes" });
  });

  it("a repository mute drops what waits and what comes, until it's lifted", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "m1" }));
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
      {
        label: "mona/kiosk",
        until: null,
      },
    );
    await deliver(name, delivery(2, { event: "m2" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(0);
    const listed = await ok(name, "GET", "/mutes", as("stranger"));
    expect(listed).toMatchObject({
      mutes: [{ kind: "repo", key: "501" }],
      next: null,
    });
    expect(
      await ok(name, "GET", "/mutes/repo/501", as("stranger")),
    ).toMatchObject({ kind: "repo", key: "501", repoId: 501 });
    await ok(
      name,
      "DELETE",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("stranger"),
    );
    const gone = await call(name, "GET", "/mutes/repo/501", as("stranger"));
    expect(gone.status).toBe(404);
    await gone.text();
    await deliver(name, delivery(3, { event: "m3" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
  });

  it("a thread mute holds only that subject, and a mute until a time ends then", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "t1" }));
    await settle(name);
    const [t] = (await threadsOf(name, "stranger")).threads;
    if (t === undefined) throw new Error("no thread");
    await ok(
      name,
      "POST",
      "/threads/" + String(t.threadId) + "/read",
      as("stranger"),
    );
    const muted = await ok(
      name,
      "PUT",
      "/mutes/thread/" + String(t.threadId),
      as("stranger"),
      {
        label: "Issue 1",
        until: now() + 60 * 60_000,
      },
    );
    // The thread's subject, so a list names it ("Issue #1") without reading the thread.
    expect(muted).toMatchObject({
      key: String(t.threadId),
      target: String(REPOS.personRepo) + "|Issue|1",
    });
    await deliver(name, delivery(1, { event: "t2", at: 2000 }));
    await deliver(name, delivery(2, { event: "t3" }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(1);
    fake.skew += 2 * 60 * 60_000;
    await deliver(name, delivery(1, { event: "t4", at: 3000 }));
    await settle(name);
    expect(await unread(name, "stranger")).toBe(2);
    const missing = await call(
      name,
      "PUT",
      "/mutes/thread/999",
      as("stranger"),
      { label: "x", until: null },
    );
    expect(missing.status).toBe(404);
    await missing.text();
  });
});

// ---- devices and pushes ----

describe("push: devices, the allowlist, quiet hours", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const put = (
    name: string,
    id: string,
    endpoint: string,
    extra: Partial<Inbox.DevicePut> = {},
  ) =>
    call(name, "PUT", "/devices/" + id, as("stranger"), {
      subscription: subscription(endpoint),
      name: "Phone",
      quiet: null,
      renews: null,
      ...extra,
    });

  it("refuses a device past the cap, readably, and a renewal isn't one more", async () => {
    const name = await fresh("stranger");
    for (let i = 1; i <= MAX_DEVICES; i++) {
      const res = await put(
        name,
        "d" + String(i),
        "https://fcm.googleapis.com/fcm/send/" + String(i),
      );
      expect(res.status).toBe(200);
      await res.text();
    }
    const full = await put(
      name,
      "d11",
      "https://fcm.googleapis.com/fcm/send/11",
    );
    expect(full.status).toBe(422);
    expect(await full.json()).toEqual({
      type: "full",
      message: DEVICES_FULL_MESSAGE,
    });
    const renewed = await put(
      name,
      "d11",
      "https://fcm.googleapis.com/fcm/send/11b",
      {
        name: null,
        renews: "d1",
      },
    );
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({
      deviceId: "d11",
      name: "Phone",
      pushService: "fcm.googleapis.com",
    });
    const listed = await ok(name, "GET", "/devices", as("stranger"));
    expect(
      typeof listed === "object" && listed !== null && "devices" in listed
        ? Array.isArray(listed.devices)
        : false,
    ).toBe(true);
    const ids =
      typeof listed === "object" &&
      listed !== null &&
      "devices" in listed &&
      Array.isArray(listed.devices)
        ? listed.devices.map((d: unknown) =>
            typeof d === "object" && d !== null && "deviceId" in d
              ? d.deviceId
              : null,
          )
        : [];
    expect(ids).toHaveLength(MAX_DEVICES);
    expect(ids).not.toContain("d1");
    expect(JSON.stringify(listed)).not.toContain("send/");
  });

  it("allows only a known push service's endpoint", async () => {
    const name = await fresh("stranger");
    for (const endpoint of [
      "https://169.254.169.254/latest",
      "http://fcm.googleapis.com/fcm/send/1",
      "https://user:pw@fcm.googleapis.com/fcm/send/1",
      "https://evil.example/push.apple.com",
      "not a url",
    ]) {
      const res = await put(name, "x", endpoint);
      expect(res.status, endpoint).toBe(422);
      expect(await res.json()).toEqual({
        type: "push-service",
        message: PUSH_SERVICE_MESSAGE,
      });
    }
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/1",
      "https://updates.push.services.mozilla.com/wpush/v2/1",
      "https://web.push.apple.com/1",
      "https://wns2-par02p.notify.windows.com/w/?token=1",
      "https://push.example.test/operator",
    ]) {
      const res = await put(name, "y", endpoint);
      expect(res.status, endpoint).toBe(200);
      await res.text();
    }
  });

  it("holds a push in quiet hours, and sends it when they end", async () => {
    const name = await fresh("stranger");
    const start = now() + 10 * 60_000;
    const minute = Math.floor((start % 86_400_000) / 60_000);
    await (await put(name, "loud", "https://push.example.test/loud")).text();
    await (
      await put(name, "quiet", "https://push.example.test/quiet", {
        quiet: {
          start: (minute + 1435) % 1440,
          end: (minute + 120) % 1440,
          zone: "UTC",
        },
      })
    ).text();
    await deliver(name, delivery(1, { event: "q1" }));
    await settle(name);
    expect(fake.pushes.map((p) => p.endpoint)).toEqual([
      "https://push.example.test/loud",
    ]);
    expect(fake.pushes[0]?.push).toMatchObject({
      title: "#1 Issue 1",
      body: "You were mentioned",
    });
    await settle(name, 3 * 60 * 60_000);
    expect(fake.pushes.map((p) => p.endpoint)).toEqual([
      "https://push.example.test/loud",
      "https://push.example.test/quiet",
    ]);
  });

  it("sends no push for what was read before the drain, and removes a device that's gone", async () => {
    const name = await fresh("stranger");
    await (await put(name, "p", "https://push.example.test/p")).text();
    fake.pushOutcome = { kind: "gone" };
    await deliver(name, delivery(1, { event: "g1" }));
    await settle(name);
    expect(fake.pushes).toHaveLength(1);
    expect(await ok(name, "GET", "/devices", as("stranger"))).toEqual({
      devices: [],
    });
    const test = await call(name, "POST", "/devices/p/test", as("stranger"));
    expect(test.status).toBe(404);
    await test.text();
  });

  it("answers a test push with what the service said, and counts by the hour", async () => {
    const name = await fresh("stranger");
    await (await put(name, "t", "https://push.example.test/t")).text();
    fake.pushOutcome = { kind: "retry", after: 0 };
    expect(await ok(name, "POST", "/devices/t/test", as("stranger"))).toEqual({
      result: "retry",
    });
    fake.pushOutcome = { kind: "sent" };
    await deliver(name, delivery(1, { event: "s1" }));
    await settle(name);
    expect(await statsOf(name, "stranger")).toEqual({
      delivered: 1,
      pushed: 1,
      pushes: 1,
      taken: 0,
      takes: 0,
      nil: 0,
      fold: 0,
    });
    // A site administrator reads them on api's seal for them, and for nothing else; `hours` from
    // 1 to a week.
    const admin: Caller = {
      kind: "service",
      iss: "api",
      purpose: "notification-stats",
      for: "person",
    };
    expect(await statsOf(name, admin, "/stats?hours=1")).toMatchObject({
      delivered: 1,
      pushes: 1,
    });
    for (const [path, caller, status] of [
      ["/stats?hours=0", admin, 400],
      ["/stats?hours=169", admin, 400],
      ["/stats", { ...admin, purpose: "inbox" }, 401],
      ["/threads", admin, 401],
    ] as const) {
      const res = await call(name, "GET", path, caller);
      expect([path, res.status]).toEqual([path, status]);
      await res.text();
    }
  });
});

// ---- the agents' channel and the wake ----

/** Open the agent's channel; its frames as they come. */
async function openChannel(
  name: string,
): Promise<{ ws: WebSocket; frames: Inbox.ChannelFrame[] }> {
  const res = await call(name, "GET", "/channel", as("agent"), null, {
    Upgrade: "websocket",
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("no WebSocket");
  const frames: Inbox.ChannelFrame[] = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    const v: unknown = JSON.parse(e.data);
    if (
      typeof v === "object" &&
      v !== null &&
      "kind" in v &&
      (v.kind === "hello" || v.kind === "ready")
    )
      frames.push(
        v.kind === "hello"
          ? { kind: "hello", pending: "pending" in v ? Number(v.pending) : 0 }
          : readyOf(v),
      );
  });
  ws.accept();
  return { ws, frames };
}

function readyOf(v: object): Inbox.ChannelFrame {
  const delivery = "delivery" in v ? takenOf(v.delivery) : null;
  if (delivery === null) throw new Error("not a ready frame");
  return { kind: "ready", delivery };
}

/** A delivery as it came over the wire; null for null. */
function takenOf(d: unknown): Inbox.Taken | null {
  if (d === null) return null;
  if (
    typeof d === "object" &&
    "deliveryId" in d &&
    typeof d.deliveryId === "string" &&
    "leaseUntil" in d &&
    typeof d.leaseUntil === "number" &&
    "more" in d &&
    typeof d.more === "number" &&
    "threads" in d &&
    Array.isArray(d.threads)
  )
    return {
      deliveryId: d.deliveryId,
      leaseUntil: d.leaseUntil,
      more: d.more,
      threads: d.threads.filter(isThread),
    };
  throw new Error("not a delivery");
}

const isThread = (v: unknown): v is Inbox.Thread =>
  typeof v === "object" && v !== null && "threadId" in v && "subject" in v;

/**
 * Wait for what a socket carries: a frame arrives on its own, after the drain that sent it. It
 * waits only as long as that takes, up to UNTIL_MS: a second was enough alone and not with four
 * suites at once on one machine, so the bound is for a machine that's busy.
 */
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const by = Date.now() + UNTIL_MS;
  while (Date.now() < by) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  if (await check()) return;
  throw new Error("timed out");
}

const UNTIL_MS = 15_000;

const openSockets = (name: string): Promise<number> =>
  runInDurableObject(
    stubOf(name),
    (_d: InboxDomain, state: DurableObjectState) =>
      state.getWebSockets().length,
  );

describe("the agents' channel and the wake", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  it("refuses a plain GET: the channel is a WebSocket", async () => {
    const name = await fresh("agent");
    const res = await call(name, "GET", "/channel", as("agent"));
    expect(res.status).toBe(426);
    await res.text();
  });

  it("says hello, sends what settles as a ready frame, and stops offering it once acked", async () => {
    // From someone who writes there: nothing is asked about its budget first.
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    const name = await fresh("agent");
    const { ws, frames } = await openChannel(name);
    await until(() => frames.length >= 1);
    expect(frames[0]).toEqual({ kind: "hello", pending: 0 });
    await deliver(name, delivery(1, { event: "w1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    const ready = frames[1];
    if (ready?.kind !== "ready") throw new Error("not ready");
    const d = ready.delivery;
    expect(d.threads).toHaveLength(1);
    expect(d.threads[0]).toMatchObject({ reason: "mention", unread: true });
    // Unacked past its lease, it's offered again, with the same id.
    await settle(name, 5 * 60_000);
    await until(() => frames.length >= 3);
    const again = frames[2];
    expect(again?.kind === "ready" ? again.delivery.deliveryId : null).toBe(
      d.deliveryId,
    );
    await ok(name, "POST", "/deliveries/" + d.deliveryId + "/ack", as("agent"));
    await ok(name, "POST", "/deliveries/" + d.deliveryId + "/ack", as("agent"));
    await settle(name, 5 * 60_000);
    expect(frames).toHaveLength(3);
    expect(await statsOf(name, "agent")).toMatchObject({
      delivered: 1,
      taken: 1,
      takes: 1,
    });
    ws.close(1000, "done");
  });

  it("wakes an agent that stopped listening while work waits, and says when it took", async () => {
    // From someone who writes there: nothing is asked about its budget first.
    fake.roles.set(
      String(REPOS.personRepo) + ":" + String(A.stranger),
      "write",
    );
    fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), "write");
    const name = await fresh("agent");
    // Never listened: nothing to wake.
    await deliver(name, delivery(1, { event: "n1" }));
    await settle(name);
    expect(said()).toEqual([]);
    const first = await openChannel(name);
    await until(() => first.frames.length >= 2);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(
      name,
      delivery(2, {
        event: "n2",
        actor: { accountId: A.member, kind: "User", ownerId: null },
      }),
    );
    // The wake queue refusing: nothing is marked said, and the successor sends it.
    fake.wakeThrows = true;
    await settle(name);
    expect(said()).toEqual([]);
    fake.wakeThrows = false;
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatchObject({
      kind: "wake",
      agentId: A.agent,
      reasons: ["mention"],
    });
    const w = said()[0];
    expect(
      w?.kind === "wake" ? [...w.authors].toSorted((a, b) => a - b) : [],
    ).toEqual([A.stranger, A.member].toSorted((a, b) => a - b));
    // Listening again after a wake was said: a "took" goes on the queue.
    const second = await openChannel(name);
    await runQueue(name);
    expect(fake.wakes.at(-1)).toMatchObject({ kind: "took", agentId: A.agent });
    second.ws.close(1000, "bye");
  });

  it("wakes again, without waiting out its backoff, for a later message from the same person", async () => {
    const name = await fresh("agent");
    await deliver(name, delivery(1, { event: "m1" }));
    await settle(name);
    const first = await openChannel(name);
    await until(() => first.frames.length >= 2);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(2, { event: "m2" }));
    await settle(name);
    expect(said()).toHaveLength(1);
    // Nothing listened (its runner refused, say): said again after its backoff, then later each time.
    await settle(name, 60_000);
    expect(said()).toHaveLength(2);
    await settle(name, 60_000);
    expect(said()).toHaveLength(2);
    // The same person, the same reason, a new message: woken a minute after the last, not at the backoff.
    await deliver(name, delivery(3, { event: "m3" }));
    await settle(name, 35_000);
    expect(said()).toHaveLength(3);
    // And nothing new since: the backoff again.
    await settle(name, 60_000);
    expect(said()).toHaveLength(3);
  });

  it("offers again what a session that went asleep held, and closes its channels", async () => {
    const name = await fresh("agent");
    const { frames } = await openChannel(name);
    await deliver(name, delivery(1, { event: "s1" }));
    await settle(name);
    await until(() => frames.length >= 2);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await until(async () => (await openSockets(name)) === 0);
    const next = await openChannel(name);
    await until(() => next.frames.length >= 2);
    expect(next.frames[0]).toEqual({ kind: "hello", pending: 1 });
    expect(next.frames[1]?.kind).toBe("ready");
    next.ws.close(1000, "bye");
  });

  it("says once that nothing listens any more, with nothing waiting, and that it's back when it listens again", async () => {
    const name = await fresh("agent");
    const { ws } = await openChannel(name);
    ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toEqual([]);
    // The queue refusing: it isn't marked told, and goes a minute later.
    fake.wakeThrows = true;
    await settle(name, 6 * 60_000);
    expect(fake.wakes).toEqual([]);
    fake.wakeThrows = false;
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "gone", agentId: A.agent }]);
    await settle(name, 60 * 60_000);
    expect(fake.wakes).toHaveLength(1);
    const back = await openChannel(name);
    await runQueue(name);
    expect(fake.wakes.at(-1)).toMatchObject({ kind: "took", agentId: A.agent });
    expect(fake.wakes).toHaveLength(2);
    back.ws.close(1000, "bye");
  });

  it("wakes an agent for what comes just after it went asleep, with its channel still open", async () => {
    const name = await fresh("agent");
    const { ws } = await openChannel(name);
    const closed = new Promise<void>((r) => {
      ws.addEventListener("close", () => {
        ws.close();
        r();
      });
    });
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await closed;
    await until(async () => (await openSockets(name)) === 0);
    // Closing that channel isn't the agent having listened until now, so there's no quiet minute.
    await deliver(name, delivery(1, { event: "z1" }));
    await settle(name, 35_000);
    expect(fake.wakes).toMatchObject([{ kind: "wake", agentId: A.agent }]);
  });

  it("wakes a session that sleeps again without listening on the backoff, never at once", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(1, { event: "u1" }));
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    const sleeps = async (n: number, everyMs: number): Promise<void> => {
      for (let i = 0; i < n; i++) {
        // Woken, it took a turn without taking what waits, and went to sleep again.
        await ok(name, "POST", "/asleep", auth("asleep"), {
          sessionId: "s-" + String(i),
          at: 0,
        });
        await settle(name, everyMs);
      }
    };
    // Asleep every 2 s for 50 s: before, each sleep woke it again at once.
    await sleeps(25, 2_000);
    expect(said()).toHaveLength(1);
    // Then, for two hours: spaced by the backoff, at most WAKE_TRIES (6) in all.
    await sleeps(120, 60_000);
    const woke = fake.wakes.filter((m) => m.kind === "wake");
    expect(woke.length).toBeGreaterThan(1);
    expect(woke.length).toBeLessThanOrEqual(6);
    const at = woke.map((m) => m.at);
    for (let i = 1; i < at.length; i++)
      expect((at[i] ?? 0) - (at[i - 1] ?? 0)).toBeGreaterThanOrEqual(60_000);
  });

  it("wakes one its runner put to sleep before it ever listened, for what was already waiting", async () => {
    const name = await fresh("agent");
    // Never listened: there's no session to wake.
    await deliver(name, delivery(1, { event: "n1" }));
    await settle(name, 2 * 60_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(0);
    // A session started and slept without taking anything (its first take failed).
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-1",
      at: 0,
    });
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(1);
  });

  it("wakes at once one that listened, then slept with something new waiting", async () => {
    const name = await fresh("agent");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    first.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await deliver(name, delivery(1, { event: "l1" }));
    await settle(name, 2 * 60_000);
    expect(said()).toHaveLength(1);
    // It listened and took it.
    const second = await openChannel(name);
    await until(() => second.frames.length >= 2);
    second.ws.close(1000, "bye");
    await until(async () => (await openSockets(name)) === 0);
    await ok(name, "POST", "/asleep", auth("asleep"), {
      sessionId: "s-2",
      at: 0,
    });
    const before = fake.wakes.filter((m) => m.kind === "wake").length;
    await deliver(name, delivery(2, { event: "l2" }));
    await settle(name, 35_000);
    expect(fake.wakes.filter((m) => m.kind === "wake")).toHaveLength(
      before + 1,
    );
  });
});

describe("taking without the channel, and a narrowed token", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const otherRepo: Inbox.RepoRef = { ...personRepo, repoId: 777 };

  /** A call with person's seal on a token limited to `repos`. */
  async function narrowed(
    name: string,
    method: string,
    path: string,
    repos: readonly number[],
  ): Promise<Response> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("person"),
        token: {
          id: "tok-1",
          scopes: {},
          repos,
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    return stubOf(name).fetch("https://inbox.local" + path, {
      method,
      headers: { Authorization: "Bearer " + seal },
    });
  }

  async function takeAs(
    name: string,
    repos: readonly number[] | null,
  ): Promise<Inbox.TakeAnswer> {
    const res =
      repos === null
        ? await call(name, "POST", "/deliveries/take", as("person"))
        : await narrowed(name, "POST", "/deliveries/take", repos);
    expect(res.status).toBe(200);
    const v: unknown = await res.json();
    if (typeof v !== "object" || v === null || !("delivery" in v))
      throw new Error("not a take");
    return { delivery: takenOf(v.delivery) };
  }

  it("takes what's ready at once, leased, and nothing more until the lease ends", async () => {
    const name = await fresh("person");
    expect(await takeAs(name, null)).toEqual({ delivery: null });
    await deliver(name, delivery(1, { event: "t1" }));
    await settle(name);
    const first = await takeAs(name, null);
    expect(first.delivery?.deliveryId).toMatch(/^[0-9a-f]{16}$/);
    expect(first.delivery?.threads).toMatchObject([{ reason: "mention" }]);
    expect(await takeAs(name, null)).toEqual({ delivery: null });
    await ok(
      name,
      "POST",
      "/deliveries/" + (first.delivery?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
  });

  it("takes what's ready as one delivery, at most 20 threads, acked together by its id", async () => {
    const name = await fresh("person");
    for (let n = 1; n <= 22; n++)
      await deliver(name, delivery(n, { event: "g" + String(n) }));
    // A settle's turn has a bound: turns until every one has rung.
    for (let i = 0; i < 4; i++) await settle(name);
    const first = (await takeAs(name, null)).delivery;
    expect(first?.threads).toHaveLength(20);
    expect(first?.more).toBe(2);
    // Offered again once the lease ends, the same content carries the same id.
    await settle(name, 5 * 60_000);
    const again = (await takeAs(name, null)).delivery;
    expect(again?.deliveryId).toBe(first?.deliveryId);
    await ok(
      name,
      "POST",
      "/deliveries/" + (first?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    const rest = (await takeAs(name, null)).delivery;
    expect(rest?.threads).toHaveLength(2);
    expect(rest?.more).toBe(0);
    expect(rest?.deliveryId).not.toBe(first?.deliveryId);
    expect(await statsOf(name, "person")).toMatchObject({
      taken: 20,
      takes: 1,
    });
  });

  it("waits on the channel for what settles, with the client's one call, and stops when told", async () => {
    const name = await fresh("agent");
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: principal("agent"),
    });
    const access = {
      InboxDomain: { getByName: () => stubOf(name) },
      token: seal,
    };
    const ref = { accountId: A.agent };
    // Nothing within the wait.
    expect(await InboxClient.waitForDelivery(access, ref, 20)).toEqual({
      delivery: null,
    });
    await until(async () => (await openSockets(name)) === 0);
    // What settles while it waits.
    const waiting = InboxClient.waitForDelivery(access, ref, 20_000);
    await until(async () => (await openSockets(name)) === 1);
    await deliver(name, delivery(1, { event: "c1" }));
    await settle(name);
    const got = await waiting;
    expect(got.delivery?.threads).toMatchObject([{ reason: "mention" }]);
    await until(async () => (await openSockets(name)) === 0);
    // What's ready already, at once: the lease ended unacked.
    await settle(name, 5 * 60_000);
    const again = await InboxClient.waitForDelivery(access, ref, 20_000);
    expect(again.delivery?.deliveryId).toBe(got.delivery?.deliveryId);
  });

  it("wakes an agent that took without the channel, then stopped, while work waits", async () => {
    const name = await fresh("agent");
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    expect(await res.json()).toEqual({ delivery: null });
    await deliver(name, delivery(1, { event: "k1" }));
    // Settled, within the quiet minute: it may be between takes.
    await settle(name, 10_000);
    expect(fake.wakes).toEqual([]);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([{ kind: "wake", agentId: A.agent }]);
  });

  it("wakes an agent with the answer to a watch of its own, whole and by itself, muted or not", async () => {
    const name = await fresh("agent");
    await (await call(name, "POST", "/deliveries/take", as("agent"))).text();
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("agent"),
      { label: "mona/kiosk", until: null },
    );
    const done = { what: "closed", how: "", askedAt: 0, why: "then merge #3" };
    await deliver(name, delivery(1, { event: "o1" }));
    await deliver(
      name,
      delivery(1, {
        event: "o2",
        reason: "watch_done",
        state: { v: 5, now: { done: JSON.stringify(done) }, was: { done: "" } },
      }),
    );
    await settle(name, 10_000);
    await settle(name, 2 * 60_000);
    expect(fake.wakes).toMatchObject([
      { kind: "wake", agentId: A.agent, reasons: ["watch_done"] },
    ]);
    const { threads } = await threadsOf(name, "agent");
    expect(threads).toMatchObject([
      { reason: "watch_done", change: { items: [{ kind: "done", ...done }] } },
    ]);
  });

  it("keeps a waiting answer when its repository is muted, and lets nothing else named like one through", async () => {
    const name = await fresh("agent");
    const done = { what: "closed", how: "", askedAt: 0, why: "then merge #3" };
    await deliver(
      name,
      delivery(1, {
        event: "n1",
        reason: "watch_done",
        state: { v: 5, now: { done: JSON.stringify(done) }, was: { done: "" } },
      }),
    );
    await ok(
      name,
      "PUT",
      "/mutes/repo/" + String(REPOS.personRepo),
      as("agent"),
      { label: "mona/kiosk", until: null },
    );
    await deliver(
      name,
      delivery(1, {
        event: "n2",
        subject: {
          type: "File",
          id: "answer:notes.md",
          title: "answer:notes.md",
          url: "/mona/kiosk/blob?path=answer%3Anotes.md",
        },
      }),
    );
    await settle(name, 10_000);
    const { threads } = await threadsOf(name, "agent");
    expect(threads.map((t) => t.reason)).toEqual(["watch_done"]);
  });

  it("shows a token narrowed to some repositories only their notifications", async () => {
    const name = await fresh("person");
    await deliver(name, delivery(1, { event: "s1" }));
    await deliver(name, delivery(2, { event: "s2", repo: otherRepo }));
    await settle(name);
    const mine = [REPOS.personRepo];
    const list = await narrowed(name, "GET", "/threads", mine);
    const listed: unknown = await list.json();
    expect(listed).toMatchObject({
      threads: [{ repo: { repoId: REPOS.personRepo } }],
    });
    expect(Reflect.get(Object(listed), "threads")).toHaveLength(1);
    const count = await narrowed(name, "GET", "/threads/count", mine);
    expect(await count.json()).toMatchObject({ unread: 1 });
    expect(await unread(name, "person")).toBe(2);
    // The other repository's thread is as if it weren't there, and the ack of a delivery that
    // holds it acks only what's in scope.
    const all = (await takeAs(name, null)).delivery;
    const other = all?.threads.find((t) => t.repo?.repoId === otherRepo.repoId);
    if (all === null || other === undefined)
      throw new Error("no other delivery");
    const hidden = await narrowed(
      name,
      "GET",
      "/threads/" + String(other.threadId),
      mine,
    );
    expect(hidden.status).toBe(404);
    await hidden.text();
    const acked = await narrowed(
      name,
      "POST",
      "/deliveries/" + all.deliveryId + "/ack",
      mine,
    );
    expect(acked.status).toBe(204);
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
    // After the leases end, a narrowed take leases only what's in scope.
    await deliver(name, delivery(3, { event: "s3" }));
    await settle(name, 5 * 60_000);
    const scoped = await takeAs(name, mine);
    expect(scoped.delivery?.threads.map((t) => t.repo?.repoId)).toEqual([
      REPOS.personRepo,
    ]);
    expect(
      (await takeAs(name, null)).delivery?.threads.map((t) => t.repo?.repoId),
    ).toEqual([otherRepo.repoId]);
    expect(await takeAs(name, [])).toEqual({ delivery: null });
  });
});

describe("what a credential's permissions show", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const closed: Inbox.RepoRef = {
    ...personRepo,
    repoId: 778,
    visibility: "private",
  };
  const PULL: Inbox.Delivery["subject"] = {
    type: "PullRequest",
    number: 2,
    title: "A private pull request",
    url: "/repos/778/pull/2",
  };
  const ALL: Readonly<Record<string, "read" | "write">> = {
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
  };

  /** A private issue and pull request, a public issue and a goal, all settled. */
  async function seeded(who: "person" | "agent"): Promise<string> {
    const name = await fresh(who);
    await deliver(name, delivery(1, { event: "p1", repo: closed }));
    await deliver(
      name,
      delivery(2, { event: "p2", repo: closed, subject: PULL }),
    );
    await deliver(name, delivery(3, { event: "p3" }));
    await deliver(
      name,
      delivery(4, {
        event: "p4",
        repo: null,
        reason: "goal",
        subject: { type: "Session", title: "Goal: ship", url: "/agents/x" },
      }),
    );
    await settle(name);
    return name;
  }

  const titles = (answer: unknown): string[] =>
    isThreads(answer)
      ? answer.threads.map((t) => t.subject.title).toSorted()
      : ["not threads"];

  const post = async (
    name: string,
    path: string,
    seal: string,
  ): Promise<unknown> => {
    const res = await stubOf(name).fetch("https://inbox.local" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + seal },
    });
    expect(res.status, path).toBeLessThan(300);
    const text = await res.text();
    return text === "" ? null : JSON.parse(text);
  };

  const takenTitles = (answer: unknown): string[] =>
    (takenOf(Reflect.get(Object(answer), "delivery"))?.threads ?? [])
      .map((t) => t.subject.title)
      .toSorted();

  it("holds a person's token to its permissions in a list, a count, one thread, a take and an ack", async () => {
    const name = await seeded("person");
    const whole = await threadsOf(name, "person");
    expect(whole.threads).toHaveLength(4);
    expect(whole.withheld).toBeUndefined();

    const metadata = await tokenGet(name, "/threads", "all");
    expect(titles(metadata)).toEqual(["Issue 3"]);
    expect(Reflect.get(Object(metadata), "withheld")).toEqual([
      "checks",
      "contents",
      "issues",
      "pull_requests",
      "account",
    ]);
    expect(await tokenGet(name, "/threads/count", "all")).toMatchObject({
      unread: 1,
    });
    const some: typeof ALL = { metadata: "read", issues: "read" };
    expect(titles(await tokenGet(name, "/threads", "all", some))).toEqual([
      "Issue 1",
      "Issue 3",
    ]);
    // Every permission, and still not the account's own lines.
    const all = await tokenGet(name, "/threads", "all", ALL);
    expect(titles(all)).toEqual([
      "A private pull request",
      "Issue 1",
      "Issue 3",
    ]);
    expect(Reflect.get(Object(all), "withheld")).toEqual(["account"]);

    const hidden = whole.threads.find((t) => t.subject.title === "Issue 1");
    const one = await stubOf(name).fetch(
      "https://inbox.local/threads/" + String(hidden?.threadId),
      { headers: { Authorization: "Bearer " + (await tokenSeal("all")) } },
    );
    expect(one.status).toBe(404);
    await one.text();

    // An ack of everything, by a token that may see one line, acknowledges that one.
    const taken = takenOf(
      Reflect.get(
        Object(await ok(name, "POST", "/deliveries/take", as("person"))),
        "delivery",
      ),
    );
    expect(taken?.threads).toHaveLength(4);
    await post(
      name,
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      await tokenSeal("all"),
    );
    expect(await statsOf(name, "person")).toMatchObject({ taken: 1 });
    await settle(name, 5 * 60_000);
    expect(
      takenTitles(
        await post(name, "/deliveries/take", await tokenSeal("all", some)),
      ),
    ).toEqual(["Issue 1"]);

    for (const path of ["/involved", "/open-work", "/decisions/repos"]) {
      const res = await stubOf(name).fetch("https://inbox.local" + path, {
        headers: { Authorization: "Bearer " + (await tokenSeal("all", ALL)) },
      });
      expect([path, res.status]).toEqual([path, 403]);
      await res.text();
    }
  });

  it("holds an agent to its grant, and always gives it its own goals", async () => {
    const name = await seeded("agent");
    expect((await threadsOf(name, "agent")).threads).toHaveLength(4);
    const limited = (
      scopes: Reach.AgentGrant["scopes"],
      repos: Reach.AgentGrant["repos"] = "all",
    ): Reach.AgentGrant => ({
      scopes,
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    });

    fake.grant = limited({ metadata: "read", contents: "write" });
    const narrow = await threadsOf(name, "agent");
    expect(titles(narrow)).toEqual(["Goal: ship", "Issue 3"]);
    expect(narrow.withheld).toEqual(["checks", "issues", "pull_requests"]);
    expect(await unread(name, "agent")).toBe(2);
    expect(
      takenTitles(await ok(name, "POST", "/deliveries/take", as("agent"))),
    ).toEqual(["Goal: ship", "Issue 3"]);

    // Every permission, on another repository: a public one still shows.
    fake.grant = limited(ALL, [1]);
    expect(titles(await threadsOf(name, "agent"))).toEqual([
      "Goal: ship",
      "Issue 3",
    ]);
    fake.grant = limited(ALL, [closed.repoId]);
    expect((await threadsOf(name, "agent")).threads).toHaveLength(4);
    // A narrow token of its own, made for a helper, isn't the agent: its goals stay out.
    const helper = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent"),
        token: {
          id: "t2",
          scopes: ALL,
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const helped = await stubOf(name).fetch("https://inbox.local/threads", {
      headers: { Authorization: "Bearer " + helper },
    });
    const seen: unknown = await helped.json();
    expect(titles(seen)).toEqual([
      "A private pull request",
      "Issue 1",
      "Issue 3",
    ]);
    expect(Reflect.get(Object(seen), "withheld")).toEqual(["account"]);
    // An expired grant reaches nothing of its own.
    fake.grant = { ...limited(ALL), expiresAt: 1 };
    expect(titles(await threadsOf(name, "agent"))).toEqual([
      "Goal: ship",
      "Issue 3",
    ]);
  });

  it("says on the channel what it withholds, and holds an open one to a grant narrowed since", async () => {
    const name = await fresh("agent");
    const access = {
      InboxDomain: { getByName: () => stubOf(name) },
      token: (await sealFor(as("agent"))) ?? "",
    };
    const waiting = InboxClient.waitForDelivery(
      access,
      { accountId: A.agent },
      1500,
    );
    await until(async () => (await openSockets(name)) === 1);
    fake.grant = {
      scopes: { contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    expect(await unread(name, "agent")).toBe(0);
    await deliver(name, delivery(1, { event: "n1", repo: closed }));
    await settle(name);
    expect(await waiting).toEqual({ delivery: null });
    expect(
      await InboxClient.waitForDelivery(access, { accountId: A.agent }, 20),
    ).toEqual({
      delivery: null,
      withheld: ["checks", "issues", "pull_requests"],
    });
  });

  it("doesn't wake an agent for what its grant hides", async () => {
    const name = await fresh("agent");
    fake.grant = {
      scopes: { contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    await ok(name, "POST", "/deliveries/take", as("agent"));
    await deliver(name, delivery(1, { event: "w1", repo: closed }));
    await settle(name, 5 * 60_000);
    expect(said()).toEqual([]);
    await deliver(name, delivery(2, { event: "w2" }));
    await settle(name, 5 * 60_000);
    expect(said()).toMatchObject([{ kind: "wake", agentId: A.agent }]);
  });
});

describe("a retired agent", () => {
  beforeEach(async () => {
    fake = freshFake();
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
      )
      .bind(A.agent, A.person)
      .run();
  });

  /** The agent's Inbox, retired, and its person's, who stands in for it. */
  async function retired(): Promise<{
    readonly gone: string;
    readonly heir: string;
  }> {
    const heir = await fresh("person");
    const gone = await fresh("agent");
    fake.heirs.set(A.agent, A.person);
    await ok(gone, "PUT", "/retired", auth("retire"), { at: 5 });
    return { gone, heir };
  }

  it("has what's addressed to it passed on, saying whom it was meant for, and nothing else", async () => {
    const { gone, heir } = await retired();
    await deliver(gone, delivery(1, { event: "r1" }));
    await deliver(
      gone,
      delivery(2, { event: "r2", reason: "assign", admin: true }),
    );
    // What it followed, its own look, and what its heir did themselves stay behind.
    await deliver(gone, delivery(3, { event: "r3", reason: "comment" }));
    await deliver(gone, delivery(4, { event: "r4", look: true }));
    await deliver(
      gone,
      delivery(5, {
        event: "r5",
        actor: { accountId: A.person, kind: "User", ownerId: null },
      }),
    );
    // A run of its that failed since, as its schedules' may, has nobody else to hear of it.
    await deliver(
      gone,
      delivery(6, {
        event: "r6",
        reason: "ci_activity",
        actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
      }),
    );
    // Sent again: heard once.
    await deliver(gone, delivery(1, { event: "r1" }));
    await settle(heir);
    const got = await threadsOf(heir, "person");
    expect(
      got.threads
        .map((t) => [t.subject.title, t.reason, t.retiredMentionId].join(" "))
        .toSorted(),
    ).toEqual([
      "Issue 1 mention " + String(A.agent),
      "Issue 2 assign " + String(A.agent),
      "Issue 6 ci_activity " + String(A.agent),
    ]);
    const kept = await runInDurableObject(
      stubOf(gone),
      (_d: InboxDomain, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots")
          .one().n,
    );
    expect(kept).toBe(0);
  });

  it("tells who stands in of a failed run only in a repository they read themselves", async () => {
    const { gone, heir } = await retired();
    const unread = { ...personRepo, repoId: 781, visibility: "private" };
    const read = { ...personRepo, repoId: 782, visibility: "private" };
    fake.readable.set(unread.repoId, false);
    fake.readable.set(read.repoId, true);
    for (const [n, repo] of [unread, read].entries())
      await deliver(
        gone,
        delivery(n + 1, {
          event: "f" + String(n + 1),
          repo: repo as Inbox.RepoRef,
          reason: "ci_activity",
          // The agent administered both: that isn't passed on.
          admin: true,
          actor: { accountId: A.agent, kind: "Bot", ownerId: A.person },
        }),
      );
    await settle(heir);
    expect(
      (await threadsOf(heir, "person")).threads.map((t) => t.subject.title),
    ).toEqual(["Issue 2"]);
  });

  /** The agent's Inbox before it's retired, and its person's. */
  async function working(): Promise<{
    readonly agent: string;
    readonly heir: string;
  }> {
    const heir = await fresh("person");
    const agent = await fresh("agent");
    fake.heirs.set(A.agent, A.person);
    return { agent, heir };
  }
  const retire = (name: string): Promise<unknown> =>
    ok(name, "PUT", "/retired", auth("retire"), { at: 5 });
  const issue = (
    n: number,
    v: number,
    now: Readonly<Record<string, string>>,
    was: Readonly<Record<string, string>>,
    over: Partial<Inbox.Delivery> = {},
  ): Inbox.Delivery =>
    delivery(n, {
      event: "h" + String(n) + "." + String(v),
      state: { v, now, was },
      ...over,
    });

  it("passes on an edit to who stands in for it, the editor and one who heard of the edit first", async () => {
    const { agent, heir } = await working();
    await retire(agent);
    await runQueue(agent);
    // The heir follows the issue too, and its own copy of the edit came before the line did.
    await deliver(heir, issue(3, 4, {}, {}, { reason: null, rewrite: true }));
    const KEY = "wrote:comment:3";
    const said = (words: string): string =>
      JSON.stringify({ by: 1, at: 1, words, more: false, passages: [] });
    await deliver(
      agent,
      issue(
        3,
        3,
        { mention: "a", [KEY]: said("Old.") },
        { mention: "", [KEY]: "" },
      ),
    );
    await settle(heir);
    const edit = (over: Partial<Inbox.Delivery>): Inbox.Delivery =>
      issue(
        3,
        4,
        { [KEY]: said("New.") },
        { [KEY]: "" },
        { reason: null, rewrite: true, ...over },
      );
    const words = async (): Promise<string> =>
      JSON.stringify((await threadsOf(heir, "person")).threads[0]?.change);
    expect(await words()).toContain("Old.");
    await deliver(
      agent,
      edit({ actor: { accountId: A.person, kind: "User", ownerId: null } }),
    );
    await settle(heir);
    expect(await words()).toContain("New.");
    expect(await words()).not.toContain("Old.");
  });

  it("hands on what it hadn't heard, whether or not it had settled, and nothing it had", async () => {
    const { agent, heir } = await working();
    // Heard: taken and acknowledged.
    await deliver(agent, issue(1, 1, { mention: "a" }, { mention: "" }));
    await settle(agent);
    const taken = await ok(agent, "POST", "/deliveries/take", as("agent"));
    const deliveryId = /"deliveryId":"([0-9a-f]+)"/.exec(
      JSON.stringify(taken),
    )?.[1];
    expect(deliveryId).toBeDefined();
    await ok(
      agent,
      "POST",
      "/deliveries/" + String(deliveryId) + "/ack",
      as("agent"),
    );
    // Settled, and never taken; then two still settling, one of them followed rather than asked.
    await deliver(
      agent,
      issue(2, 2, { assigned: "1" }, { assigned: "0" }, { reason: "assign" }),
    );
    await settle(agent);
    await deliver(agent, issue(3, 3, { mention: "b" }, { mention: "" }));
    await deliver(
      agent,
      issue(4, 4, { comments: "1" }, { comments: "0" }, { reason: "comment" }),
    );
    // Its heir's own doing.
    await deliver(
      agent,
      issue(
        5,
        5,
        { mention: "c" },
        { mention: "" },
        {
          actor: { accountId: A.person, kind: "User", ownerId: null },
        },
      ),
    );
    await retire(agent);
    fake.calls = [];
    await runQueue(agent);
    expect(fake.calls.filter((c) => c === "heir" || c === "forward")).toEqual([
      "heir",
      "forward",
    ]);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(
      got
        .map((t) =>
          [t.subject.title, t.change?.text, t.retiredMentionId].join(" "),
        )
        .toSorted(),
    ).toEqual([
      "Issue 2 assigned to you " + String(A.agent),
      "Issue 3 mentioned you " + String(A.agent),
    ]);
    expect(await ok(agent, "GET", "/threads/count", as("agent"))).toMatchObject(
      {
        unread: 0,
      },
    );
  });

  it("hands on more than a page, and each once when a call fails", async () => {
    const { agent, heir } = await working();
    for (let n = 1; n <= 45; n++)
      await deliver(agent, issue(n, n, { mention: "m" }, { mention: "" }));
    await retire(agent);
    fake.forwardFails = true;
    await runQueue(agent);
    await settle(agent);
    await settle(heir);
    const got = await threadsOf(heir, "person", "?limit=100");
    expect(got.threads).toHaveLength(45);
    expect(new Set(got.threads.map((t) => t.subject.number)).size).toBe(45);
  });

  it("hands on a message as it was sent, whoever sent it, but the heir's own", async () => {
    const { agent, heir } = await working();
    const other = A.agent + 1;
    const message = (id: string, from: number, ownerId: number | null) =>
      delivery(0, {
        event: "message:" + id,
        repo: null,
        subject: { type: "Message", id, title: "Done.", url: "/x" },
        reason: "message",
        actor: {
          accountId: from,
          kind: ownerId === null ? "User" : "Bot",
          ownerId,
        },
        state: { v: 1, now: { message: "Done.\n" + id }, was: { message: "" } },
      });
    fake.senders.set(other, {
      kind: "agent",
      id: other,
      login: LOGINS.person + "/other",
      owner: A.person,
      chain: [A.person],
      session: null,
    });
    // A stranger: anyone may message the heir too (githost#105).
    fake.senders.set(A.stranger, {
      kind: "user",
      id: A.stranger,
      login: LOGINS.stranger,
      owner: null,
      chain: [],
      session: null,
    });
    await deliver(agent, message("a1", other, A.person));
    await deliver(agent, message("a2", A.stranger, null));
    // The heir's own: they know.
    await deliver(agent, message("a3", A.person, null));
    await deliver(agent, message("a4", other, A.person));
    await retire(agent);
    fake.forwardFails = true;
    await runQueue(agent);
    await settle(agent);
    await settle(heir);
    const got = (await threadsOf(heir, "person")).threads;
    expect(
      got
        .map((t) => [t.text, t.actor?.accountId, t.retiredMentionId])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["Done.\na1", other, A.agent],
      ["Done.\na2", A.stranger, A.agent],
      ["Done.\na4", other, A.agent],
    ]);
  });

  it("passes nothing on where its heir can't read", async () => {
    const { gone, heir } = await retired();
    fake.readable.set(778, false);
    await deliver(
      gone,
      delivery(1, {
        event: "x1",
        repo: { ...personRepo, repoId: 778, visibility: "private" },
      }),
    );
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toEqual([]);
  });

  it("acks a repository's batch only once it's passed on, in two calls", async () => {
    const { gone, heir } = await retired();
    const batch = {
      stream: { kind: "repo", id: REPOS.personRepo, epoch: 0 },
      events: [1, 2].map((seq) => ({
        seq,
        at: seq,
        type: "inbox/delivery",
        delivery: delivery(seq, { event: "b" + String(seq) }),
      })),
    };
    const send = () =>
      call(gone, "POST", "/replication/deliver", repoSvc("replication"), batch);
    fake.forwardFails = true;
    const failed = await send();
    expect(failed.status).toBe(500);
    await failed.text();
    fake.calls = [];
    const sent = await send();
    expect(await sent.json()).toEqual({ acked: 2, refused: [] });
    expect(fake.calls).toEqual(["heir", "forward"]);
    // Acked: a resend asks nothing.
    const again = await send();
    expect(await again.json()).toEqual({ acked: 2, refused: [] });
    expect(fake.calls).toEqual(["heir", "forward"]);
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toHaveLength(2);
  });

  it("has anyone's message passed on, and its sender told to whom", async () => {
    const { gone, heir } = await retired();
    const other = A.agent + 1;
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...principal("agent"),
        id: other,
        login: LOGINS.person + "/other",
        chain: [A.person],
      },
    });
    const send = async (name: string, token: string): Promise<Response> =>
      stubOf(name).fetch("https://inbox.local/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "The build is green.", repoId: null }),
      });
    const sent = await send(gone, seal);
    expect(sent.status).toBe(201);
    expect(await sent.json()).toMatchObject({
      to: { id: A.person, login: LOGINS.person },
    });
    await settle(heir);
    expect((await threadsOf(heir, "person")).threads).toMatchObject([
      {
        reason: "message",
        text: "The build is green.",
        actor: { accountId: other },
        retiredMentionId: A.agent,
      },
    ]);
    // Whoever stands in for it is told so; a stranger's goes on too (anyone may message anyone),
    // and anyone is told there's no one once no one stands in.
    const own = await send(gone, (await sealFor(as("person"))) ?? "");
    expect(own.status).toBe(422);
    expect(await own.json()).toMatchObject({ type: "retired" });
    const stranger = await send(gone, (await sealFor(as("stranger"))) ?? "");
    expect(stranger.status).toBe(201);
    expect(await stranger.json()).toMatchObject({
      to: { id: A.person, login: LOGINS.person },
    });
    await settle(heir);
    expect(
      (await threadsOf(heir, "person")).threads.find(
        (t) => t.actor?.accountId === A.stranger,
      ),
    ).toMatchObject({ reason: "message", retiredMentionId: A.agent });
    fake.heirs.clear();
    const none = await send(gone, seal);
    expect(none.status).toBe(404);
    await none.text();
  });
});

describe("who's asking", () => {
  beforeEach(buildWorld);

  it("knows who's above an agent from the credential it calls with, the newest", async () => {
    const name = await fresh("agent");
    const held = (): Promise<Inbox.Chain | undefined> =>
      runInDurableObject(stubOf(name), (_d: InboxDomain, state) =>
        ChainSql.select(state.storage.sql),
      );
    expect(await held()).toBe(undefined);
    await chainOf(name, { owner: A.person, chain: [A.orgAgent], version: 2 });
    await chainOf(name, { owner: A.stranger, chain: [], version: 1 });
    expect(await held()).toEqual({
      owner: A.person,
      chain: [A.orgAgent],
      version: AGENT_GRANT + 2,
    });
    // A person's Inbox holds none.
    const person = inboxName("person");
    await unread(person, "person");
    expect(
      await runInDurableObject(stubOf(person), (_d: InboxDomain, state) =>
        ChainSql.select(state.storage.sql),
      ),
    ).toBe(undefined);
  });

  it("calls the person an organization's agent's chain starts from its person", async () => {
    const name = await fresh("orgAgent");
    await chainOf(
      name,
      { owner: A.org, chain: [A.agent, A.member], version: 1 },
      "orgAgent",
    );
    const orgRepo: Inbox.RepoRef = {
      repoId: 888,
      tenantId: A.org,
      visibility: "public",
    };
    const settled: (typeof fake.asked)[number][] = [];
    let seen = 0;
    const from = async (n: number, repo: Inbox.RepoRef) => {
      await deliver(
        name,
        delivery(n, {
          event: "p" + String(n),
          repo,
          actor: { accountId: A.member, kind: "User", ownerId: null },
        }),
      );
      await settle(name);
      // What settle asked; listing asks again, for who may read what.
      settled.push(...fake.asked.slice(seen));
      const page = await threadsOf(name, "orgAgent");
      seen = fake.asked.length;
      return page.threads.find((t) => t.subject.number === n)?.relation;
    };
    fake.roles.set("888:" + String(A.member), "read");
    expect(await from(1, orgRepo)).toBe("person");
    // They left: the chain still names them, and a public repository still lets them comment.
    fake.roles.set("888:" + String(A.member), null);
    expect(await from(2, orgRepo)).not.toBe("person");
    // Asked so that being public isn't a role, or they'd still have one.
    expect(settled.every((b) => b.granted === true)).toBe(true);
    // A role in someone else's repository doesn't say they're in the organization.
    fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), "write");
    const elsewhere: Inbox.RepoRef = {
      repoId: REPOS.personRepo,
      tenantId: A.person,
      visibility: "public",
    };
    expect(await from(3, elsewhere)).not.toBe("person");
  });

  it("tells an agent which message is its person's, even one sent before it ever called", async () => {
    const name = await fresh("orgAgent");
    const message = (n: number, accountId: number): Inbox.Delivery =>
      delivery(n, {
        event: "m" + String(n),
        repo: null,
        reason: "message",
        subject: {
          type: "Message",
          id: "m" + String(n),
          title: "hi",
          url: "/agents/x",
        },
        actor: { accountId, kind: "User", ownerId: null },
      });
    // Who made it, and another of its organization's owners.
    await deliver(name, message(1, A.member));
    await deliver(name, message(2, A.person));
    await settle(name);
    await chainOf(
      name,
      { owner: A.org, chain: [A.member], version: 1 },
      "orgAgent",
    );
    const res = await call(name, "POST", "/deliveries/take", as("orgAgent"));
    const { delivery: taken } = await res.json<Inbox.TakeAnswer>();
    const said = taken?.threads.map((t) => [t.actor?.accountId, t.relation]);
    expect(said).toHaveLength(2);
    expect(said).toContainEqual([A.member, "person"]);
    expect(said).toContainEqual([A.person, null]);
  });

  it("labels an agent's lines by who asked, from one Tenant call for the turn", async () => {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [A.orgAgent], version: 1 });
    const on = (accountId: number): string =>
      String(REPOS.personRepo) + ":" + String(accountId);
    fake.roles.set(on(A.member), "write");
    fake.roles.set(on(A.agent), "write");
    const actors: readonly Inbox.ActorRef[] = [
      { accountId: A.person, kind: "User", ownerId: null },
      { accountId: A.orgAgent, kind: "Bot", ownerId: A.org },
      { accountId: A.member, kind: "User", ownerId: null },
      { accountId: A.stranger, kind: "User", ownerId: null },
    ];
    for (const [i, actor] of actors.entries())
      await deliver(name, delivery(i + 1, { event: "w" + String(i), actor }));
    await settle(name);
    // What settle asked; listing asks again, for who may read what.
    const asked = [...fake.asked];
    const page = await threadsOf(name, "agent");
    const said = Object.fromEntries(
      page.threads.map((t) => [
        t.subject.number ?? 0,
        String(t.relation) + " " + String(t.role),
      ]),
    );
    expect(said).toEqual({
      1: "person read",
      2: "tree read",
      3: "teammate write",
      4: "reader read",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.repos).toEqual([REPOS.personRepo]);
    expect([...(asked[0]?.accounts ?? [])].toSorted((a, b) => a - b)).toEqual(
      [A.agent, A.person, A.orgAgent, A.member, A.stranger].toSorted(
        (a, b) => a - b,
      ),
    );
  });

  it("asks one Tenant a turn: another Tenant's lines wait for the next, not labeled meanwhile", async () => {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [], version: 1 });
    const orgRepo: Inbox.RepoRef = {
      repoId: 888,
      tenantId: A.org,
      visibility: "public",
    };
    await deliver(name, delivery(1, { event: "a" }));
    await deliver(name, delivery(2, { event: "b", repo: orgRepo }));
    await settle(name);
    expect(fake.asked.map((b) => b.repos)).toEqual([[REPOS.personRepo], [888]]);
    const page = await threadsOf(name, "agent");
    expect(page.threads.map((t) => t.relation)).toEqual(["reader", "reader"]);
  });

  it("leaves a person's lines unlabeled, and asks nothing for a public repository", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "p" }));
    await settle(name);
    expect(fake.asked).toEqual([]);
    const page = await threadsOf(name, "stranger");
    expect(page.threads[0]).toMatchObject({ relation: null, role: null });
  });

  /** An agent's Inbox whose session listened and then went, so what waits next may wake it. */
  async function gone(): Promise<string> {
    const name = await fresh("agent");
    await chainOf(name, { owner: A.person, chain: [], version: 1 });
    const on = String(REPOS.personRepo) + ":";
    fake.roles.set(on + String(A.member), "write");
    fake.roles.set(on + String(A.agent), "write");
    const first = await openChannel(name);
    await until(() => first.frames.length >= 1);
    const opened = await listenedAt(name);
    // A later clock, so the close's mark is told from the open's.
    fake.skew += 1;
    first.ws.close(1000, "bye");
    // Gone from the list before the Inbox has handled the close: wait for its mark too, or the
    // next settle can run first and the close's quiet minute starts after it.
    await until(async () => (await listenedAt(name)) !== opened);
    return name;
  }
  /** When the Inbox last marked its agent listening (wake.took_at): at a channel's open, or its close. */
  const listenedAt = (name: string): Promise<number | null> =>
    runInDurableObject(
      stubOf(name),
      (_d: InboxDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ at: number | null }>(
            "SELECT took_at AS at FROM wake WHERE id = 1",
          )
          .toArray()[0]?.at ?? null,
    );
  const member: Inbox.ActorRef = {
    accountId: A.member,
    kind: "User",
    ownerId: null,
  };
  /** Who caused what each wake was for. */
  const wakes = (): (readonly number[])[] =>
    fake.wakes.flatMap((m) => (m.kind === "wake" ? [m.authors] : []));
  const reachOf = async (name: string): Promise<Inbox.ReachChoice | null> => {
    const first = (await threadsOf(name, "agent")).threads[0];
    if (first === undefined) throw new Error("no thread");
    return first.reach;
  };

  it("wakes an agent for a mention whoever wrote it, and where the agent itself can't write", async () => {
    for (const role of ["write", "read", null] as const) {
      fake.wakes = [];
      const name = await gone();
      fake.roles.set(String(REPOS.personRepo) + ":" + String(A.member), role);
      fake.roles.set(String(REPOS.personRepo) + ":" + String(A.agent), "read");
      await deliver(name, delivery(1, { event: "m1", actor: member }));
      await settle(name);
      expect(wakes(), String(role)).toEqual([[A.member]]);
    }
  });

  it("wakes an agent a workflow job mentions, in a message the wake queue takes", async () => {
    const job: Inbox.ActorRef = {
      accountId: JOB_ID,
      kind: "Bot",
      ownerId: null,
    };
    const name = await gone();
    await deliver(name, delivery(1, { event: "j1", actor: job }));
    await settle(name);
    expect(wakes()).toEqual([[JOB_ID]]);
    expect(fake.wakes.every(isWakeQueueMessage)).toBe(true);
  });

  it("says which comment set the wake off: on the newest line, its author's that mentions someone, and none for a message", async () => {
    const name = await gone();
    const wrote = (by: number, at: number, passages: readonly string[]) =>
      JSON.stringify({ by, at, words: "Look", more: false, passages });
    const said = (v: number, now: Record<string, string>, who = member) =>
      delivery(v, { event: `m${v}`, actor: who, state: { v, now, was: {} } });
    await deliver(
      name,
      said(1, { "wrote:comment:31": wrote(A.member, 1, ["@scout look"]) }),
    );
    await deliver(
      name,
      said(2, {
        "wrote:comment:32": wrote(A.stranger, 2, ["@scout me too"]),
        "wrote:comment:34": wrote(A.member, 2, ["@scout and here"]),
        "wrote:review:33": wrote(A.member, 3, []),
      }),
    );
    await settle(name);
    // Issue 1's comment was still unheard, but issue 2's line is what set the wake off: there, the
    // member's comment that mentions someone, over their later bare review. They lead its authors.
    const [w] = fake.wakes.filter((m) => m.kind === "wake");
    expect(w).toMatchObject({
      from: {
        by: A.member,
        repoId: REPOS.personRepo,
        number: 2,
        what: "comment",
        id: 34,
      },
    });
    expect(w?.kind === "wake" ? w.authors[0] : undefined).toBe(A.member);
    fake.wakes = [];
    const other = await gone();
    await deliver(other, delivery(1, { event: "bare", actor: member }));
    await settle(other);
    expect(wakes()).toEqual([[A.member]]);
    expect(fake.wakes.some((m) => "from" in m)).toBe(false);
  });

  it("says in a wake what its owner or someone in its chain last addressed to it, and nothing else", async () => {
    const asked = (): unknown => {
      const w = fake.wakes.findLast((m) => m.kind === "wake");
      return w?.kind === "wake" ? w.asked : "no wake";
    };
    const bot = (accountId: number): Inbox.ActorRef => ({
      accountId,
      kind: "Bot",
      ownerId: A.person,
    });
    const owner: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    const stranger: Inbox.ActorRef = { ...owner, accountId: A.stranger };
    const beside = A.agent + 7;
    const name = await gone();
    // Each of these wakes a sleeper, and none undoes a cancel: a stranger, let in by a budget that
    // covers the agent; an agent beside it; its own build.
    fake.covered = true;
    await deliver(name, delivery(1, { event: "s1", actor: stranger }));
    await settle(name);
    expect(asked()).toBeUndefined();
    await deliver(name, delivery(2, { event: "b1", actor: bot(beside) }));
    await deliver(
      name,
      delivery(4, { event: "c1", reason: "ci_activity", actor: owner }),
    );
    await settle(name, 2 * 60_000);
    expect(asked()).toBeUndefined();

    // A stranger who joins a line of its owner's that's still settling makes it no newer.
    const first = delivery(3, { event: "p1", actor: owner });
    await deliver(name, first);
    await deliver(name, {
      ...delivery(3, { event: "s2", actor: stranger }),
      at: first.at + 500,
    });
    await settle(name, 2 * 60_000);
    expect(asked()).toEqual({ by: A.person, at: first.at });

    // An agent above it counts.
    fake.wakes = [];
    const led = await gone();
    await chainOf(led, {
      owner: A.person,
      chain: [beside, A.person],
      version: 2,
    });
    const told = delivery(1, { event: "l1", actor: bot(beside) });
    await deliver(led, told);
    await settle(led);
    expect(asked()).toEqual({ by: beside, at: told.at });
  });

  describe("with no budget covering the agent", () => {
    const given = (role: Role | null, agent: Role | null = "read"): void => {
      fake.covered = false;
      const on = String(REPOS.personRepo) + ":";
      fake.roles.set(on + String(A.member), role);
      fake.roles.set(on + String(A.agent), agent);
      fake.roles.set(on + String(A.stranger), null);
    };
    const stranger: Inbox.ActorRef = {
      accountId: A.stranger,
      kind: "User",
      ownerId: null,
    };
    const owner: Inbox.ActorRef = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    };
    const take = async (
      name: string,
      turn = false,
    ): Promise<Inbox.Taken | null> => {
      const res = await call(
        name,
        "POST",
        "/deliveries/take" + (turn ? "?turn=1" : ""),
        as("agent"),
      );
      const answer: unknown = await res.json();
      return takenOf(Reflect.get(Object(answer), "delivery")) ?? null;
    };
    const titles = (d: Inbox.Taken | null): string[] =>
      (d?.threads ?? []).map((t) => t.subject.title).toSorted();

    it("keeps a stranger's mention for the next turn, asking once, and loses nothing", async () => {
      const name = await gone();
      given(null);
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(fake.covers).toBe(1);
      expect(await take(name)).toBe(null);
      const d = await take(name, true);
      expect(titles(d)).toEqual(["Issue 1"]);
      await ok(
        name,
        "POST",
        "/deliveries/" + (d?.deliveryId ?? "") + "/ack",
        as("agent"),
      );
      expect(await take(name, true)).toBe(null);
      // Heard, the next waits too.
      await deliver(
        name,
        delivery(1, { event: "s2", at: 1_700_000_000_500, actor: stranger }),
      );
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(await take(name)).toBe(null);
      expect(titles(await take(name, true))).toEqual(["Issue 1"]);
    });

    it("starts no turn for a stranger who edits what's waiting, and the next turn reads the edit", async () => {
      const name = await gone();
      given(null);
      const words = (v: number, text: string): Inbox.SlotState => ({
        v,
        now: {
          "wrote:comment:9": JSON.stringify({
            by: A.stranger,
            at: 9,
            words: text,
            more: false,
            passages: [],
          }),
        },
        was: { "wrote:comment:9": "" },
      });
      await deliver(
        name,
        delivery(1, { event: "s1", actor: stranger, state: words(1, "Old.") }),
      );
      await settle(name);
      for (const v of [2, 3]) {
        await deliver(
          name,
          delivery(1, {
            event: "e" + String(v),
            actor: stranger,
            reason: null,
            rewrite: true,
            state: words(v, "New " + String(v) + "."),
          }),
        );
        await settle(name);
      }
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(await take(name)).toBe(null);
      const said = JSON.stringify(await take(name, true));
      expect(said).toContain("New 3.");
      expect(said).not.toMatch(/Old\.|New 2/);
    });

    it("tells an outsider their message may wait, budget or none, and its own people nothing", async () => {
      await addAccount(env.directory, { id: A.person, login: LOGINS.person });
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'helper', 'helper')",
        )
        .bind(A.agent, A.person)
        .run();
      const name = await gone();
      const message = (from: "person" | "stranger"): Promise<unknown> =>
        ok(name, "POST", "/messages", as(from), {
          text: "Hello",
          repoId: null,
        });
      for (const covered of [false, true]) {
        fake.covered = covered;
        expect(await message("stranger")).toMatchObject({ uncertain: true });
        expect(await message("person")).not.toHaveProperty("uncertain");
      }
      // One that has never called: its Inbox holds no chain, and says the same.
      const never = await fresh("agent");
      const first = (from: "person" | "stranger"): Promise<unknown> =>
        ok(never, "POST", "/messages", as(from), {
          text: "Hello",
          repoId: null,
        });
      expect(await first("stranger")).toMatchObject({ uncertain: true });
      expect(await first("person")).not.toHaveProperty("uncertain");
    });

    it("keeps a stranger's comment on what it's in, a message and a watch's answer too", async () => {
      const name = await gone();
      given(null);
      await deliver(
        name,
        delivery(1, { event: "c1", actor: stranger, reason: "comment" }),
      );
      await deliver(
        name,
        delivery(2, { event: "w1", actor: stranger, reason: "watch_done" }),
      );
      await deliver(name, {
        ...delivery(3, {
          event: "x1",
          actor: {
            accountId: A.agent + 7,
            kind: "Bot",
            ownerId: A.stranger,
          },
          reason: "message",
        }),
        repo: null,
        subject: { type: "Message", id: "x1", title: "Hello", url: "" },
      });
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
      expect(await take(name)).toBe(null);
      expect(titles(await take(name, true))).toHaveLength(3);
    });

    it("sends nothing on an open channel until its own person writes, then both lines", async () => {
      const name = await gone();
      given(null);
      const { ws, frames } = await openChannel(name);
      await until(() => frames.length >= 1);
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(frames.filter((f) => f.kind === "ready")).toEqual([]);
      await deliver(name, delivery(2, { event: "o1", actor: owner }));
      await settle(name);
      await until(() => frames.some((f) => f.kind === "ready"));
      const ready = frames.find((f) => f.kind === "ready");
      expect(titles(ready?.kind === "ready" ? ready.delivery : null)).toEqual([
        "Issue 1",
        "Issue 2",
      ]);
      ws.close(1000, "bye");
    });

    it("wakes for its tree and whoever writes there, alone or on a line with a stranger, in any order", async () => {
      for (const [first, second] of [
        [stranger, member],
        [member, stranger],
        [stranger, owner],
      ] as const)
        for (const apart of [false, true]) {
          fake.wakes = [];
          const name = await gone();
          given("write");
          await deliver(name, delivery(1, { event: "a", actor: first }));
          if (apart) await settle(name);
          await deliver(
            name,
            delivery(1, { event: "b", at: 1_700_000_000_500, actor: second }),
          );
          await settle(name);
          expect(wakes().length, String(apart)).toBeGreaterThan(0);
        }
    });

    it("isn't woken from a repository the agent has no role in, whoever writes it", async () => {
      const name = await gone();
      given("admin", null);
      await deliver(name, delivery(1, { event: "m1", actor: member }));
      await settle(name);
      await settle(name, 60 * 60_000);
      expect(wakes()).toEqual([]);
    });

    it("wakes it once a budget covers it", async () => {
      const name = await gone();
      given(null);
      fake.covered = true;
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(wakes()).toEqual([[A.stranger]]);
    });

    it("asks again when the question couldn't be sent", async () => {
      const name = await gone();
      given(null);
      fake.wakeThrows = true;
      await deliver(name, delivery(1, { event: "s1", actor: stranger }));
      await settle(name);
      expect(fake.covers).toBe(0);
      fake.wakeThrows = false;
      await settle(name, 2 * 60_000);
      expect(fake.covers).toBe(1);
    });
  });

  it("wakes an agent for what no one caused, never for its own act alone", async () => {
    const self: Inbox.ActorRef = {
      accountId: A.agent,
      kind: "Bot",
      ownerId: A.person,
    };
    const name = await gone();
    // A run it triggered failed: its own act.
    await deliver(
      name,
      delivery(1, { event: "r1", actor: self, reason: "ci_activity" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    // No one's: a budget running low. The wake is for that line alone.
    await deliver(
      name,
      delivery(2, { event: "b1", actor: null, reason: "budget" }),
    );
    await settle(name);
    expect(said()).toMatchObject([
      { kind: "wake", authors: [], reasons: ["budget"] },
    ]);
  });

  it("wakes for what's ready for the agent, never for what it's only in, until that's ready too", async () => {
    const name = await gone();
    // A comment on an issue it's in: it waits for the agent's next turn.
    await deliver(
      name,
      delivery(1, { event: "c1", actor: member, reason: "comment" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    // A mention on another: that wakes it.
    await deliver(name, delivery(2, { event: "m2", actor: member }));
    await settle(name);
    expect(wakes()).toEqual([[A.member]]);
  });

  it("wakes no one for what was only sent, until something else waits with it", async () => {
    const name = await gone();
    await deliver(
      name,
      delivery(1, { event: "m1", actor: member, reach: "send" }),
    );
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    expect(await reachOf(name)).toBe("send");
    await deliver(name, delivery(1, { event: "m2", at: 1_700_000_000_500 }));
    await settle(name);
    expect(await reachOf(name)).toBe(null);
    expect(wakes()).toEqual([[A.stranger, A.member]]);
  });

  it("doesn't wake an agent for a register.ts's notice, though the agent's own person set the hook off", async () => {
    // Sent with no actor and to wait (pushhooks-effects.ts), and a hook's reason is never ready for
    // the agent, so it stays asleep either way.
    const said = (
      event: string,
      sent: Partial<Inbox.Delivery>,
    ): Inbox.Delivery => ({
      ...delivery(1, {
        event,
        ...sent,
      }),
      subject: {
        type: "Hook",
        path: `triage|${event}`,
        title: "look at this",
        url: "/repos/1/issues/7",
      },
      reason: "hook",
      state: {
        v: 1,
        now: { "said:triage": "when ana labeled #7\nlook at this" },
        was: { "said:triage": "" },
      },
    });
    const person = {
      accountId: A.person,
      kind: "User",
      ownerId: null,
    } as const;
    const name = await gone();
    await deliver(name, said("h1", { actor: null, reach: "send" }));
    await settle(name);
    await settle(name, 5 * 60_000);
    expect(wakes()).toEqual([]);
    expect((await threadsOf(name, "agent")).threads[0]).toMatchObject({
      reach: "send",
      change: {
        items: [
          {
            kind: "said",
            hook: "triage",
            on: "when ana labeled #7",
            text: "look at this",
          },
        ],
      },
    });
    // Sent with its own person as the actor and no `reach`, it still waits: a hook's notice is
    // something the agent is in, never ready for it (githost#96).
    const without = await gone();
    await deliver(without, said("h2", { actor: person }));
    await settle(without);
    await settle(without, 5 * 60_000);
    expect(wakes()).toEqual([]);
  });

  it("forgets how a change asked to be heard once it has been", async () => {
    const name = await gone();
    await deliver(
      name,
      delivery(1, { event: "m1", actor: member, reach: "now" }),
    );
    await settle(name);
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    const answer: unknown = await res.json();
    const taken = takenOf(Reflect.get(Object(answer), "delivery"));
    expect(taken?.threads.map((t) => t.reach)).toEqual(["now"]);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      as("agent"),
    );
    await deliver(
      name,
      delivery(1, { event: "m2", at: 1_700_000_000_500, actor: member }),
    );
    await settle(name);
    expect(await reachOf(name)).toBe(null);
    expect(wakes().at(-1)).toEqual([A.member]);
  });
});

describe("a front's call for its caller", () => {
  beforeEach(buildWorld);

  /** api's `inbox` claim on `who`'s seal, or on no one's. */
  async function front(who: Account | null): Promise<string> {
    const sub =
      who === null
        ? {
            kind: "service" as const,
            purpose: "inbox",
            anonymous: true as const,
          }
        : {
            kind: "service" as const,
            purpose: "inbox",
            on: await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: principal(who),
            }),
          };
    return testSeal({ iss: "api", key: TEST_KEYS.apiPrivate, sub });
  }

  const get = async (name: string, token: string): Promise<Response> =>
    stubOf(name).fetch("https://inbox.local/threads", {
      headers: { Authorization: "Bearer " + token },
    });

  it("reads the caller's own Inbox, and no one else's", async () => {
    const name = await fresh("stranger");
    await deliver(name, delivery(1, { event: "f1" }));
    await settle(name);
    const own = await get(name, await front("stranger"));
    expect(own.status).toBe(200);
    const page: unknown = await own.json();
    expect(isThreads(page) ? page.threads.length : -1).toBe(1);
    expect((await get(name, await front("person"))).status).toBe(404);
  });

  it("refuses a front's claim that acts on no seal", async () => {
    const name = await fresh("stranger");
    expect((await get(name, await front(null))).status).toBe(401);
  });
});

// What an agent reads is the line: real changes in a Repo, through its recorder and outbox, into
// the agent's Inbox, and out as the delivery its session takes.
describe("what an agent's line says changed", () => {
  beforeEach(() => {
    fake = freshFake();
  });

  const ada = acting(A.person, "admin");
  const bot = acting(A.agent, "write", A.person);
  const MIN = 60_000;
  const [BASE, HEAD, NEXT] = ["a", "b", "c"].map((c) => c.repeat(40));
  if (BASE === undefined || HEAD === undefined || NEXT === undefined)
    throw new Error("no oids");
  /** When the test's changes happen. */
  const at = 1_700_000_000_000;

  /** Run `change` in a fresh Repo; the deliveries it queued for the agent's Inbox, in order. */
  function told(
    change: (access: Repo.ContextAccess) => void,
  ): Promise<Inbox.Delivery[]> {
    return withCollab((access) => {
      change(access);
      return ReplicationOps.pending(access.context)
        .filter((r) => r.dest === "inbox:" + String(A.agent))
        .flatMap((r) => {
          const item: unknown = JSON.parse(r.event);
          if (
            typeof item !== "object" ||
            item === null ||
            !("type" in item) ||
            item.type !== "inbox/delivery" ||
            !("delivery" in item) ||
            !isObject(item.delivery)
          )
            return [];
          const d = deliveryOf(item.delivery);
          if (typeof d === "string") throw new Error(d);
          return [d];
        });
    });
  }

  /** The reason and the line of each thread the agent takes once those deliveries settle. */
  async function lines(
    name: string,
    deliveries: readonly Inbox.Delivery[],
  ): Promise<(readonly [string, string | undefined])[]> {
    // Nothing to say is the Inbox's answer to what it was told, never to silence.
    expect(deliveries.length).toBeGreaterThan(0);
    for (const d of deliveries) await deliver(name, d);
    await settle(name);
    const res = await call(name, "POST", "/deliveries/take", as("agent"));
    const v: unknown = await res.json();
    const taken =
      typeof v === "object" && v !== null && "delivery" in v
        ? takenOf(v.delivery)
        : null;
    return (taken?.threads ?? []).map((t) => [t.reason, t.change?.text]);
  }

  const issue = (access: Repo.ContextAccess, by = ada): number =>
    IssuesOps.openIssue(
      access,
      by,
      { create: { title: "Kiosk drops a frame" }, mentions: [] },
      at,
    ).number;

  const assign = (
    access: Repo.ContextAccess,
    number: number,
    assignees: readonly number[],
    now: number,
  ): void => {
    IssuesOps.editIssue(
      access,
      ada,
      { number, patch: { assignees }, mentions: [] },
      now,
    );
  };

  const comment = (
    access: Repo.ContextAccess,
    number: number,
    body: string,
    now: number,
    mentions: readonly number[] = [],
  ): number =>
    IssuesOps.commentOn(access, ada, { number, body, mentions }, now).commentId;

  const pull = (access: Repo.ContextAccess, by = bot): number =>
    PullsOps.openPull(
      access,
      by,
      {
        create: {
          title: "Wrap the header",
          head: { ref: "feature", oid: HEAD, repoId: 1001 },
          base: { ref: "main", oid: BASE, repoId: 1001 },
        },
        mentions: [],
      },
      at,
    ).number;

  const push = (
    access: Repo.ContextAccess,
    number: number,
    head: string,
    now: number,
  ): void => {
    PullsOps.moveHead(
      access,
      ada,
      {
        number,
        head,
        base: BASE,
        forced: false,
        pastPaths: false,
        changedPaths: [],
        keepApprovals: false,
        act: ada.act,
      },
      now,
    );
  };

  it("says an assignment is one, and counts comments", async () => {
    const name = await fresh("agent");
    const got = await lines(
      name,
      await told((access) => {
        const n = issue(access);
        assign(access, n, [A.agent], at + 1);
        comment(access, n, "One.", at + 2);
        comment(access, n, "Two.", at + 3);
      }),
    );
    expect(got).toEqual([["assign", "assigned to you, 2 comments"]]);
  });

  async function takenIn(res: Response): Promise<Inbox.Taken | null> {
    const v: unknown = await res.json();
    return typeof v === "object" && v !== null && "delivery" in v
      ? takenOf(v.delivery)
      : null;
  }

  /** Take what's ready and acknowledge it, as the plugin does once the session has it. */
  async function hear(
    name: string,
    between?: () => Promise<void>,
  ): Promise<(readonly [string, string | undefined])[]> {
    const taken = await call(
      name,
      "POST",
      "/deliveries/take",
      as("agent"),
    ).then(takenIn);
    if (taken === null) return [];
    await between?.();
    const path = "/deliveries/" + taken.deliveryId + "/ack";
    await ok(name, "POST", path, as("agent"));
    return taken.threads.map((t) => [t.reason, t.change?.text]);
  }

  it("tells an agent its budget was raised within seconds, and every time it is", async () => {
    const name = await fresh("agent");
    for (const v of [1, 2, 3]) {
      await deliver(
        name,
        delivery(1, {
          event: "budget:funded:" + String(v),
          repo: null,
          subject: {
            type: "Session",
            title: "Budget: funded",
            url: "/agents/mona/scout#budget",
          },
          reason: "budget",
          state: {
            v,
            now: { budget: "funded@" + String(v) },
            was: { budget: "" },
          },
        }),
      );
      await settle(name, 3_000);
      expect(await hear(name)).toEqual([["budget", "budget"]]);
    }
  });

  /** auth's lineDelivery (apps/auth/src/session/session-ops.ts), field for field. */
  const goalLine = (
    session: string,
    v: number,
    now: string,
    was: string,
    actor: Inbox.ActorRef,
  ): Inbox.Delivery => ({
    repo: null,
    reason: "goal",
    involved: null,
    actor,
    retiredMentionId: null,
    watch: null,
    look: false,
    admin: false,
    at: 1_700_000_000_000 + v,
    event: "goal:" + session + ":" + String(v),
    subject: {
      type: "Session",
      id: session,
      title: now === "" ? "Goal cleared" : "Goal: " + now,
      url: "/agents/mona/mona-bot",
    },
    state: { v, now: { goal: now }, was: { goal: was } },
  });
  const byPerson: Inbox.ActorRef = {
    accountId: A.person,
    kind: "User",
    ownerId: null,
  };
  const byAgent: Inbox.ActorRef = {
    accountId: A.orgAgent,
    kind: "Bot",
    ownerId: A.person,
  };
  /** As auth sends it: its deliver token, acting for the agent. */
  const fromAuth = (name: string, d: Inbox.Delivery): Promise<unknown> =>
    ok(
      name,
      "POST",
      "/deliver",
      { kind: "service", iss: "auth", purpose: "deliver", for: "agent" },
      d,
    );

  it("tells an agent its goal was set anew within seconds, by its person or an agent above it, as auth delivers it", async () => {
    const name = await fresh("agent");
    const steps = [
      [goalLine("s1", 2, "", "ship it", byPerson), "goal cleared"],
      [goalLine("s1", 3, "land it", "", byAgent), "goal: land it"],
    ] as const;
    for (const [d, said] of steps) {
      await fromAuth(name, d);
      await settle(name, 3_000);
      expect(await hear(name)).toEqual([["goal", said]]);
    }
    const all = await threadsOf(name, "agent", "?all=true");
    expect(all.threads.map((t) => t.reason)).toContain("goal");
  });

  it("tells an agent its goal was set anew in a later session, though an earlier one heard a goal at the same version", async () => {
    const name = await fresh("agent");
    await fromAuth(name, goalLine("s1", 1, "mona/site#7", "", byPerson));
    await fromAuth(
      name,
      goalLine("s1", 2, "mona/site#8", "mona/site#7", byPerson),
    );
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal: mona/site#8"]]);
    // Its next session counts its goal's versions from the start again.
    await fromAuth(name, goalLine("s2", 1, "", "mona/site#9", byPerson));
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal cleared"]]);
    await fromAuth(name, goalLine("s2", 2, "mona/site#8", "", byAgent));
    await settle(name, 3_000);
    expect(await hear(name)).toEqual([["goal", "goal: mona/site#8"]]);
  });

  it("rings again for what came after an agent acknowledged, though it never opened the issue", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      for (let i = 1; i <= 5; i++)
        comment(access, n, "Number " + String(i), at + 1 + i);
    });
    const send = async (from: number, to: number): Promise<void> => {
      for (const d of all.slice(from, to)) await deliver(name, d);
      await settle(name);
    };
    await send(0, 1);
    expect(await hear(name)).toEqual([["assign", "assigned to you"]]);
    // A burst is one line, and says only what came since.
    await send(1, 3);
    expect(await hear(name)).toEqual([["assign", "2 comments"]]);
    expect(await hear(name)).toEqual([]);
    // One that settles between the take and the acknowledgment is heard next.
    await send(3, 4);
    expect(await hear(name, () => send(4, 5))).toEqual([
      ["assign", "1 comment"],
    ]);
    await settle(name, 1);
    expect(await hear(name)).toEqual([["assign", "1 comment"]]);
    await settle(name);
    expect(await hear(name)).toEqual([]);
  });

  it("keeps a comment that arrives while a delivery is out: still settling at the acknowledgment, or never acknowledged", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
      comment(access, n, "Two", at + 3);
    });
    const [assigned, one, two] = all;
    if (assigned === undefined || one === undefined || two === undefined)
      throw new Error("three deliveries");
    await deliver(name, assigned);
    await settle(name);
    const first = await hear(name, async () => {
      await deliver(name, one);
    });
    expect(first).toEqual([["assign", "assigned to you"]]);
    await settle(name);
    const path = "/deliveries/take";
    const lost = await call(name, "POST", path, as("agent")).then(takenIn);
    expect(lost?.threads[0]?.change?.text).toBe("1 comment");
    // That one's lease runs out: what folded in since makes it another delivery, under its own id.
    await deliver(name, two);
    await settle(name);
    const again = await call(name, "POST", path, as("agent")).then(takenIn);
    expect(again?.threads[0]?.change?.text).toBe("2 comments");
    expect(again?.deliveryId).not.toBe(lost?.deliveryId);
  });

  it("leaves a person's Inbox as it was: a thread folds until they read it", async () => {
    const name = await fresh("person");
    const on = (v: number, count: number): Inbox.Delivery =>
      delivery(8, {
        event: "p" + String(v),
        reason: "comment",
        state: {
          v,
          now: { comments: String(count) },
          was: { comments: String(count - 1) },
        },
      });
    await deliver(name, on(1, 1));
    await settle(name);
    const taken = await call(
      name,
      "POST",
      "/deliveries/take",
      as("person"),
    ).then(takenIn);
    await ok(
      name,
      "POST",
      "/deliveries/" + (taken?.deliveryId ?? "") + "/ack",
      as("person"),
    );
    await deliver(name, on(2, 2));
    await settle(name);
    expect(await statsOf(name, "person")).toMatchObject({
      delivered: 1,
      fold: 1,
    });
  });

  it("rings for comments on an issue the agent has opened", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      comment(access, n, "One", at + 2);
    });
    for (const d of all.slice(0, 1)) await deliver(name, d);
    await settle(name);
    await hear(name);
    await ok(name, "POST", "/subjects/read", as("agent"), {
      subjects: [{ repoId: 1001, type: "Issue", number: 1, path: null }],
    });
    for (const d of all.slice(1)) await deliver(name, d);
    await settle(name, 6_000);
    expect(await hear(name)).toEqual([["assign", "1 comment"]]);
  });

  it("says nothing of a change undone before it settled: an assignment, a comment, a close, a review request", async () => {
    const cases: readonly ((access: Repo.ContextAccess) => void)[] = [
      (access) => {
        const n = issue(access);
        assign(access, n, [A.agent], at + 1);
        assign(access, n, [], at + 2);
      },
      (access) => {
        const n = issue(access, bot);
        const id = comment(access, n, "Never mind.", at + 1);
        IssuesOps.deleteComment(access, ada, id, at + 2);
      },
      (access) => {
        const n = issue(access, bot);
        for (const [i, state] of (["closed", "open"] as const).entries())
          IssuesOps.editIssue(
            access,
            ada,
            { number: n, patch: { state }, mentions: [] },
            at + 1 + i,
          );
      },
      (access) => {
        const n = pull(access, ada);
        for (const [i, mode] of (["add", "remove"] as const).entries())
          PullsOps.requestReviewers(
            access,
            ada,
            { number: n, mode, accounts: [A.agent], teams: [] },
            at + 1 + i,
          );
      },
    ];
    for (const [i, change] of cases.entries()) {
      const name = await fresh("agent");
      expect(await lines(name, await told(change)), String(i)).toEqual([]);
    }
  });

  it("says who it's no longer assigned to only where it had been told", async () => {
    const name = await fresh("agent");
    const all = await told((access) => {
      const n = issue(access);
      assign(access, n, [A.agent], at + 1);
      assign(access, n, [], at + 10 * MIN);
    });
    expect(await lines(name, all.slice(0, 1))).toEqual([
      ["assign", "assigned to you"],
    ]);
    await ok(name, "POST", "/threads/read", as("agent"), {
      lastReadAt: at + 30 * MIN,
      repoId: null,
    });
    expect(await lines(name, all.slice(1))).toEqual([
      ["assign", "unassigned from you"],
    ]);
  });

  it("says an edit to the description, and tells whom it newly names once", async () => {
    const edit = (access: Repo.ContextAccess, n: number, i: number): void => {
      IssuesOps.editIssue(
        access,
        ada,
        {
          number: n,
          patch: { body: "Look, @bot (" + String(i) + ")" },
          mentions: [A.agent],
        },
        at + i,
      );
    };
    const held = await told((access) => {
      edit(access, issue(access, bot), 1);
    });
    expect(await lines(await fresh("agent"), held)).toEqual([
      ["mention", "body edited, mentioned you"],
    ]);
    // Not its author: told when it's named, and not by the next edit.
    const named = await told((access) => {
      const n = issue(access);
      edit(access, n, 1);
      edit(access, n, 2);
    });
    expect(named.map((d) => d.reason)).toEqual(["mention"]);
  });

  it("tells a pull request's author of new commits and of each verdict, and that it merged", async () => {
    const name = await fresh("agent");
    const pushed = await lines(
      name,
      await told((access) => {
        push(access, pull(access), NEXT, at + 1);
      }),
    );
    expect(pushed).toEqual([
      ["author", "new commits " + HEAD.slice(0, 7) + ".." + NEXT.slice(0, 7)],
    ]);
    const asked = await lines(
      await fresh("agent"),
      await told((access) => {
        PullsOps.submitReview(
          access,
          ada,
          pull(access),
          { event: "REQUEST_CHANGES", body: "Wrap it at 80." },
          at + 1,
        );
      }),
    );
    expect(asked).toEqual([["comment", "changes requested"]]);
    const merged = await lines(
      await fresh("agent"),
      await told((access) => {
        PullsOps.recordMerged(
          access,
          ada,
          pull(access),
          {
            oid: NEXT,
            method: "squash",
            by: ada.actor,
            at: at + 1,
          },
          null,
        );
      }),
    );
    expect(merged).toEqual([["state_change", "merged"]]);
  });
});

describe("an agent whose other acts are refused, messaging whoever answers for it (githost#77)", () => {
  /** person's agent `lead`, which made `agent`: the chain runs agent → lead → person. */
  const LEAD = 2 ** 40 + 77;
  const leadInbox = "i" + String(LEAD);

  beforeEach(async () => {
    fake = freshFake();
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.stranger, login: LOGINS.stranger });
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'lead', 'lead', ?), (?, ?, 'helper', 'helper', ?)",
      )
      .bind(LEAD, A.person, A.person, A.agent, A.person, LEAD)
      .run();
    await fresh("person");
    await fresh("stranger");
    await fresh("agent");
    await withFakes(leadInbox);
    await ok(leadInbox, "DELETE", "/", auth("delete"));
    await ok(leadInbox, "POST", "/", auth("construct"), { accountId: LEAD });
  });

  /** The agent's seal, as auth would seal it in each state. */
  async function agentSeal(
    state: "suspended" | "grant-not-home" | "narrowed" | "well",
  ): Promise<string> {
    const base = principal("agent");
    return testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...base,
        owner: A.person,
        chain: [LEAD, A.person],
        ...(state === "suspended"
          ? { stopped: { at: Date.UTC(2026, 11, 17, 6, 30), by: "mona" } }
          : {}),
        ...(state === "narrowed"
          ? {
              token: {
                id: "t1",
                scopes: { metadata: "read" },
                repos: "all" as const,
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
            }
          : {}),
      },
    });
  }

  async function send(
    object: string,
    seal: string,
    text = "I'm stuck: can you lift it?",
  ): Promise<Response> {
    return stubOf(object).fetch("https://inbox.local/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, repoId: null }),
    });
  }

  /** The state's setup at the home, and the refusal anyone else is given. */
  const STATES = [
    {
      state: "suspended",
      set: () => undefined,
      refused: { status: 403, type: "agent-stopped" },
      why: "it was suspended by mona at 2026-12-17T06:30:00Z",
    },
    {
      state: "grant-not-home",
      set: () => {
        fake.noGrant = true;
      },
      refused: { status: 403, type: "no-grant" },
      why: "its grant hasn't reached its home",
    },
    {
      state: "grant-not-home",
      set: () => {
        // auth sealed a newer version than the home holds yet: grant-pending.
        fake.grantVersion = AGENT_GRANT - 1;
      },
      refused: { status: 503, type: "grant-pending" },
      why: "its grant hasn't reached its home",
    },
    {
      state: "narrowed",
      set: () => undefined,
      refused: { status: 403, type: "forbidden" },
      why: "fine-grained token",
    },
  ] as const;

  for (const s of STATES)
    it(
      "gets a message through to its person and the agent above it, " +
        s.refused.type +
        ", and to no one else",
      async () => {
        s.set();
        const seal = await agentSeal(s.state);
        for (const to of ["i" + String(A.person), leadInbox]) {
          const res = await send(to, seal);
          const body = await res.json<Inbox.MessageAnswer>();
          expect(res.status, to + " " + JSON.stringify(body)).toBe(201);
          expect(body.held?.state).toBe(s.state);
          expect(body.held?.why).toContain(s.why);
        }
        // The person's thread says why it came through, ahead of the agent's words.
        await settle("i" + String(A.person));
        const m = (
          await threadsOf("i" + String(A.person), "person")
        ).threads.find((t) => t.subject.type === "Message");
        expect(m?.text).toMatch(
          /^\*Sent while githost refuses this agent's other acts: /,
        );
        expect(m?.text).toContain(s.why);
        expect(m?.text).toContain("I'm stuck: can you lift it?");
        // Someone who doesn't answer for it is refused as before, and nothing is counted for them.
        const before = fake.calls.filter((c) => c === "held").length;
        const other = await send("i" + String(A.stranger), seal);
        expect(other.status).toBe(s.refused.status);
        expect(await other.json()).toMatchObject({ type: s.refused.type });
        expect(fake.calls.filter((c) => c === "held").length).toBe(before);
      },
    );

  it("holds nothing for any other call, nor for a seal the front refreshes", async () => {
    const suspended = await agentSeal("suspended");
    // Its own Inbox's writes stay refused while it's suspended; its reads don't.
    const mark = await stubOf(inboxName("agent")).fetch(
      "https://inbox.local/marks/feed",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + suspended,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ at: 1 }),
      },
    );
    expect(mark.status).toBe(403);
    expect(await mark.json()).toMatchObject({ type: "agent-stopped" });
    const read = await stubOf(inboxName("agent")).fetch(
      "https://inbox.local/threads/count",
      { headers: { Authorization: "Bearer " + suspended } },
    );
    expect(read.status).toBe(200);
    await read.text();
    // An older seal than the home's grant is refused for the front to fetch a fresh one.
    fake.grantVersion = AGENT_GRANT + 1;
    const stale = await send("i" + String(A.person), await agentSeal("well"));
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ type: "grant-stale" });
  });

  it("goes through for no retired or revoked agent", async () => {
    const seal = await agentSeal("suspended");
    for (const sqlSet of ["retired_at = 5", "revoked = 1"]) {
      await env.directory
        .prepare("UPDATE agents SET " + sqlSet + " WHERE id = ?")
        .bind(A.agent)
        .run();
      const res = await send("i" + String(A.person), seal);
      expect(res.status, sqlSet).toBe(403);
      expect(await res.json()).toMatchObject({ type: "agent-stopped" });
      await env.directory
        .prepare(
          "UPDATE agents SET retired_at = NULL, revoked = 0 WHERE id = ?",
        )
        .bind(A.agent)
        .run();
    }
  });

  it("sends at most RATE an hour across everyone above it, counted before anyone is woken", async () => {
    // The count is in the agent's Inbox's memory, which outlives a test: past whatever the others sent.
    fake.skew += 3_600_000;
    const seal = await agentSeal("suspended");
    for (let i = 0; i < HeldOps.RATE; i++) {
      const res = await send(
        i % 2 === 0 ? "i" + String(A.person) : leadInbox,
        seal,
        "try " + String(i),
      );
      expect(res.status, String(i)).toBe(201);
      await res.text();
    }
    const kept = async (): Promise<number> =>
      runInDurableObject(
        stubOf(leadInbox),
        (_d: InboxDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT seq FROM timeline_out").toArray()
            .length,
      );
    const before = await kept();
    const past = await send(leadInbox, seal, "once more");
    expect(past.status).toBe(429);
    expect(Number(past.headers.get("Retry-After"))).toBeGreaterThan(3000);
    expect(await past.json()).toMatchObject({ type: "held-rate" });
    expect(await kept()).toBe(before);
    // An hour on, it may ask again.
    fake.skew += 3_600_000;
    const later = await send(leadInbox, seal, "an hour on");
    expect(later.status).toBe(201);
    await later.text();
  });
});
