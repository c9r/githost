// The owner's listing row in its Tenant (MECHANISMS.md §1, "Reading agents as a team"): kept from the
// agent's account stream (created, chain, run, spend, the stop on its grant, retired) and the Tenant's
// own statuses; read a page at a time by GET /agents/listing, one index range whose rows read follow
// the page and stay flat as the team grows, and by id for auth's lists (GET /agents/listing/rows).
// A spend tick writes the row alone; agents a Tenant held before the table are filled in from what
// it already had.
import * as DirectoryOps from "../src/tenant/directory/directory-ops.ts";
import * as MadeSql from "../src/tenant/reach/made-sql.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageCursor,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import { AGENT_IDS } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as CreatorPath from "@githost/lib/creator-path";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import * as StatusSql from "../src/tenant/status/status-sql.ts";
import * as ListingFillOps from "../src/tenant/listing/listing-fill-ops.ts";
import * as IncidentSql from "../src/tenant/listing/incident-sql.ts";
import * as ListingOps from "../src/tenant/listing/listing-ops.ts";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import * as RetiredSql from "../src/tenant/listing/retired-sql.ts";
import * as SpendOps from "../src/tenant/listing/spend-ops.ts";
import * as SpendSql from "../src/tenant/listing/spend-sql.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf as routeRows } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;
const T = "t" + String(A.person);
const AGENT = A.agent;
/** A second agent of person's, made by the first. */
const CHILD = 2 ** 40 + 900;

function personSeal(): Promise<string> {
  const sub: Principal = {
    kind: "user",
    id: A.person,
    login: "mona",
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
}

function serviceSeal(purpose: string, forId: number | null): Promise<string> {
  return testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "service",
      purpose,
      ...(forId === null ? { anonymous: true as const } : { for: forId }),
    },
  });
}

async function call(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<Response> {
  return env.TenantDomain.getByName(T).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(method, path, seal, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

async function deliver(
  id: number,
  events: readonly Ingest.StreamEvent[],
): Promise<void> {
  await ok(
    "POST",
    "/replication/deliver",
    await serviceSeal("replication", null),
    { stream: { kind: "account", id }, events },
  );
}

function within<R>(run: (sql: SqlStorage) => R): Promise<R> {
  return runInDurableObject(
    env.TenantDomain.getByName(T),
    (_i: TenantDomain, state: DurableObjectState) => run(state.storage.sql),
  );
}

/** `sql`, counting the rows each statement read and wrote once consumed. */
function metered(sql: SqlStorage): {
  readonly sql: SqlStorage;
  readonly rows: () => { readonly read: number; readonly written: number };
} {
  const cursors: SqlStorageCursor<Record<string, SqlValue>>[] = [];
  const proxy = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  return {
    sql: proxy,
    rows: () => ({
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    }),
  };
}
type SqlValue = ArrayBuffer | string | number | null;

/** person's Tenant, constructed fresh, with person's account and its agent created. */
async function freshTenant(): Promise<void> {
  await applyDirectory(env.directory);
  await ok("DELETE", "/", await serviceSeal("delete", null));
  await ok("POST", "/", await serviceSeal("construct", null), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await deliver(A.person, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: A.person,
      login: "mona",
      kind: "User",
      ownerId: null,
      name: "Mona",
    },
  ]);
}

describe("the owner's listing row", () => {
  beforeEach(freshTenant);

  it("is kept from the agent's stream and answered in tree order, newest change first and by id", async () => {
    // The repository its goal is in: what it's on shows to those who read it.
    await ok(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "repo", id: 9000 },
        events: [
          {
            type: "repo/created",
            seq: 1,
            at: 1,
            repoId: 9000,
            name: "kiosk",
            ownerId: A.person,
            visibility: "private",
          },
        ],
      },
    );
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 11,
        accountId: AGENT,
        chain: [A.person],
      },
      {
        type: "account/run",
        seq: 3,
        at: 12,
        accountId: AGENT,
        state: "running",
        since: 12,
        session: "s1",
        goal: "mona/kiosk#3",
        stopped: null,
      },
      {
        type: "account/spend",
        seq: 4,
        at: 13,
        accountId: AGENT,
        spent: 1_500_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: null,
      },
    ]);
    await deliver(CHILD, [
      {
        type: "account/created",
        seq: 1,
        at: 20,
        accountId: CHILD,
        login: "mona/helper",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 21,
        accountId: CHILD,
        chain: [AGENT, A.person],
      },
      {
        type: "account/grant",
        seq: 3,
        at: 22,
        accountId: CHILD,
        version: 1,
        grant: null,
        stopped: { at: 22, by: "mona", why: "wait for review" },
      },
    ]);
    const seal = await personSeal();
    const tree = await ok("GET", "/agents/listing?sort=tree&limit=10", seal);
    expect(tree).toMatchObject({
      agents: [
        {
          accountId: AGENT,
          login: "mona-bot",
          name: "Mona's bot",
          createdAt: 10,
          depth: 0,
          created: 1,
          run: { state: "running", since: 12, session: "s1" },
          goal: "mona/kiosk#3",
          spend: {
            spent: 1_500_000,
            budget: 5_000_000,
            allotted: 1_000_000,
            exhaustedAt: null,
          },
          stop: null,
          readyForYou: false,
          statusWithheld: false,
          creatorLeft: false,
        },
        {
          accountId: CHILD,
          login: "helper",
          depth: 1,
          creatorId: AGENT,
          stop: { at: 22, by: "mona", why: "wait for review" },
          readyForYou: true,
        },
      ],
      next: null,
    });
    // Below the agent, by name: its subtree without it.
    expect(
      await ok("GET", "/agents/listing?sort=tree&below=mona-bot", seal),
    ).toMatchObject({ agents: [{ accountId: CHILD }] });
    // Newest change first; only those ready for their owner.
    expect(await ok("GET", "/agents/listing?sort=changed", seal)).toMatchObject(
      { agents: [{ accountId: CHILD }, { accountId: AGENT }] },
    );
    expect(
      await ok("GET", "/agents/listing?sort=changed&ready=1", seal),
    ).toMatchObject({ agents: [{ accountId: CHILD }] });
    // Combinations no index serves are refused.
    expect(
      (await call("GET", "/agents/listing?sort=tree&ready=1", seal)).status,
    ).toBe(422);
    expect(
      (await call("GET", "/agents/listing?sort=changed&below=1", seal)).status,
    ).toBe(422);
    // By id, for auth's lists: in the order asked, one it lacks left out, statuses withheld.
    expect(
      await ok(
        "GET",
        "/agents/listing/rows?ids=" + [CHILD, 12345, AGENT].join(","),
        await serviceSeal("listing", A.person),
      ),
    ).toMatchObject({
      agents: [
        { accountId: CHILD, statusWithheld: true },
        { accountId: AGENT, statusWithheld: true },
      ],
    });
    // A spend alone keeps its place in the changed order; its budget spent moves it and makes it ready.
    await deliver(AGENT, [
      {
        type: "account/spend",
        seq: 5,
        at: 30,
        accountId: AGENT,
        spent: 1_600_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: null,
      },
    ]);
    expect(await ok("GET", "/agents/listing?sort=changed", seal)).toMatchObject(
      {
        agents: [
          { accountId: CHILD },
          { accountId: AGENT, spend: { spent: 1_600_000 } },
        ],
      },
    );
    await deliver(AGENT, [
      {
        type: "account/spend",
        seq: 6,
        at: 40,
        accountId: AGENT,
        spent: 4_000_000,
        budget: 5_000_000,
        allotted: 1_000_000,
        exhaustedAt: 40,
      },
    ]);
    expect(
      await ok("GET", "/agents/listing?sort=changed&ready=1", seal),
    ).toMatchObject({
      agents: [{ accountId: AGENT, readyForYou: true }, { accountId: CHILD }],
    });
    // Retired: its row goes, and its creator counts one fewer.
    await deliver(CHILD, [
      { type: "account/retired", seq: 4, at: 50, accountId: CHILD },
    ]);
    expect(await ok("GET", "/agents/listing?sort=tree", seal)).toMatchObject({
      agents: [{ accountId: AGENT, created: 0 }],
    });
  });

  it("reads a page in one index range, flat as the team grows; a spend tick writes the row alone", async () => {
    const pagesAt = (size: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        const owner = CreatorPath.segment(A.person);
        for (let i = 0; i < size; i++) {
          const id = 2 ** 40 + 10_000 + i;
          // A root every 21 (1 + 4 + 16), each making four, three levels down.
          const offset = i % 21;
          const root = id - offset;
          const parent =
            offset === 0
              ? null
              : offset <= 4
                ? root
                : root + 1 + Math.floor((offset - 5) / 4);
          const path =
            owner +
            (parent === null
              ? ""
              : (parent === root ? "" : CreatorPath.segment(root)) +
                CreatorPath.segment(parent)) +
            CreatorPath.segment(id);
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, " +
              "changed_at, said_at, ready, stopped_at, stopped_by) VALUES (?, ?, '', 0, ?, ?, ?, ?, ?, ?, ?)",
            id,
            "a" + String(id),
            path,
            parent ?? A.person,
            1_000 + i,
            1_000 + i,
            i % 7 === 0 ? 1 : 0,
            i % 7 === 0 ? 1_000 + i : null,
            i % 7 === 0 ? "mona" : null,
          );
        }
        const read = (q: Parameters<typeof ListingSql.page>[1]): number => {
          const m = metered(raw);
          ListingSql.page(m.sql, q);
          return m.rows().read;
        };
        const base = {
          below: null,
          ready: false,
          creator: null,
          repo: null,
          after: null,
          limit: 100,
          incident: null,
        } as const;
        return {
          tree: read({ ...base, sort: "tree" }),
          below: read({
            ...base,
            sort: "tree",
            below: owner + CreatorPath.segment(2 ** 40 + 10_000 + 21),
          }),
          changed: read({ ...base, sort: "changed" }),
          ready: read({ ...base, sort: "changed", ready: true }),
          status: read({ ...base, sort: "status" }),
          creator: read({
            ...base,
            sort: "status",
            creator: 2 ** 40 + 10_000 + 21,
          }),
        };
      });
    const small = await pagesAt(1_000);
    const large = await pagesAt(3_000);
    expect(large).toEqual(small);
    for (const [kind, n] of Object.entries(large))
      expect(n, kind).toBeLessThanOrEqual(kind === "below" ? 21 : 110);
    const writes = await within((raw) => {
      const id = 2 ** 40 + 10_001;
      const tick = metered(raw);
      ListingSql.setSpend(
        tick.sql,
        id,
        { spent: 1, budget: null, allotted: 0, exhaustedAt: null },
        5,
      );
      const run = metered(raw);
      ListingSql.setRun(
        run.sql,
        id,
        { state: "running", since: 6, session: "s9" },
        null,
        null,
        6,
      );
      const status = metered(raw);
      ListingSql.setStatus(
        status.sql,
        id,
        { id: 1, text: "on it", issue: null, at: 7 },
        7,
      );
      return {
        spendTick: tick.rows().written,
        runTransition: run.rows().written,
        statusSet: status.rows().written,
      };
    });
    console.log("LISTING WRITES", JSON.stringify(writes));
    // The row (1), and for a change the page orders by, its entry in the changed index out and in (2);
    // for a status, its entries among the team's and among its maker's (4).
    expect(writes.spendTick).toBe(1);
    expect(writes.runTransition).toBeLessThanOrEqual(3);
    expect(writes.statusSet).toBeLessThanOrEqual(5);
  });

  it("fills in the agents a Tenant already held, from its directory, grants and statuses", async () => {
    await within((sql) => {
      sql.exec(
        "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES " +
          "(?, 'mona/old-bot', 'Bot', 'Old', ?, ?), (?, 'mona/kid', 'Bot', '', ?, ?)",
        AGENT,
        A.person,
        JSON.stringify([A.person]),
        CHILD,
        A.person,
        JSON.stringify([AGENT, A.person]),
      );
      sql.exec(
        "INSERT OR REPLACE INTO agent_grants (account_id, version, limits, stopped_at, stopped_by) " +
          "VALUES (?, 1, NULL, 77, 'mona')",
        CHILD,
      );
      sql.exec(
        "INSERT INTO status (at, agent_id, creator_id, session, text) VALUES (5, ?, ?, NULL, 'first'), (9, ?, ?, NULL, 'newest')",
        AGENT,
        A.person,
        AGENT,
        A.person,
      );
      // As the table's migration leaves a Tenant that had agents.
      sql.exec("DELETE FROM agent_listing");
      ListingSql.setFillAfter(sql, 0);
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        ListingFillOps.resume(context);
      },
    );
    const filled = await within((sql) => {
      expect(ListingSql.fillAfter(sql)).toBeNull();
      return ListingSql.page(sql, {
        sort: "tree",
        incident: null,
        below: null,
        creator: null,
        repo: null,
        ready: false,
        after: null,
        limit: 10,
      });
    });
    expect(filled).toMatchObject([
      {
        accountId: AGENT,
        login: "old-bot",
        createdAt: null,
        creatorId: A.person,
        created: 1,
        status: { text: "newest", at: 9 },
        stop: null,
      },
      {
        accountId: CHILD,
        login: "kid",
        depth: 1,
        creatorId: AGENT,
        stop: { at: 77, by: "mona" },
      },
    ]);
  });

  it("fills more agents than its first page a page a message, and a fact for one still to come fills it first", async () => {
    const total = ListingFillOps.FIRST_PAGE + ListingFillOps.FILL_PAGE + 20;
    const first = 2 ** 40 + 10_000;
    const last = first + total - 1;
    await within((sql) => {
      // Each made by the one before it in threes: a, a's, then the next a.
      sql.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) " +
          "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) " +
          "SELECT ? + i, 'mona/a' || i, 'Bot', '', ?, CASE i % 3 WHEN 0 THEN json_array(?) " +
          "ELSE json_array(? + i - i % 3, ?) END FROM n",
        total,
        first,
        A.person,
        A.person,
        first,
        A.person,
      );
      sql.exec("DELETE FROM agent_listing");
      ListingSql.setFillAfter(sql, 0);
    });
    const step = (run: "resume" | "step"): Promise<number> =>
      runInDurableObject(
        env.TenantDomain.getByName(T),
        (instance: TenantDomain, state: DurableObjectState) => {
          const context = instance.initContext();
          if (context === undefined) throw new Error("no Tenant");
          if (run === "resume") ListingFillOps.resume(context);
          else ListingFillOps.step(context, ListingFillOps.FILL_PAGE);
          // The queue's own drain mustn't race the steps driven here.
          state.storage.sql.exec(
            "DELETE FROM actor_queue WHERE type = 'listing/fill'",
          );
          return state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM agent_listing")
            .one().n;
        },
      );
    expect(await step("resume")).toBe(ListingFillOps.FIRST_PAGE);
    // The last agent's run arrives before its page does.
    await deliver(last, [
      {
        type: "account/run",
        seq: 1,
        at: 50,
        accountId: last,
        state: "running",
        since: 50,
        session: "s9",
        goal: null,
        stopped: null,
      },
    ]);
    expect(await within((sql) => ListingSql.select(sql, last))).toMatchObject({
      run: { state: "running", session: "s9" },
    });
    expect(await step("step")).toBe(
      ListingFillOps.FIRST_PAGE + ListingFillOps.FILL_PAGE + 1,
    );
    expect(await step("step")).toBe(total);
    await within((sql) => {
      expect(ListingSql.fillAfter(sql)).toBeNull();
      expect(ListingSql.select(sql, first)?.created).toBe(2);
      expect(ListingSql.select(sql, first + 1)).toMatchObject({
        created: 0,
        creatorId: first,
        depth: 1,
      });
      expect(ListingSql.select(sql, last)?.run.state).toBe("running");
    });
  });

  it("counts the agents stopped by one cause nobody chose as one incident, flat as the team grows", async () => {
    const agents = [AGENT, AGENT + 1, AGENT + 2];
    const budget = { kind: "account" as const, id: String(AGENT) };
    const runOf = (
      accountId: number,
      seq: number,
      stopped: Ingest.AgentStopped | null,
    ): Ingest.StreamEvent => ({
      type: "account/run",
      seq,
      at: seq,
      accountId,
      state: stopped === null ? "running" : "asleep",
      since: seq,
      session: "s" + String(accountId),
      goal: null,
      stopped,
    });
    for (const [i, id] of agents.entries())
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/bot-" + String(i),
          kind: "Bot",
          ownerId: A.person,
          name: "Bot " + String(i),
        },
        runOf(id, 2, {
          cause: "budget",
          about: budget,
          since: 100 + i,
          until: null,
        }),
      ]);
    // One on a usage limit, which its next word moves later.
    await deliver(AGENT + 3, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT + 3,
        login: "mona/bot-3",
        kind: "Bot",
        ownerId: A.person,
        name: "Bot 3",
      },
      runOf(AGENT + 3, 2, {
        cause: "limit",
        about: { kind: "runner", id: "r1" },
        since: 50,
        until: 1_000,
      }),
      runOf(AGENT + 3, 3, {
        cause: "limit",
        about: { kind: "runner", id: "r1" },
        since: 50,
        until: 2_000,
      }),
    ]);
    const seal = await personSeal();
    const read = () => ok("GET", "/agents/incidents", seal);
    expect(await read()).toEqual({
      incidents: [
        {
          cause: "budget",
          about: "account:" + String(AGENT),
          since: 100,
          until: null,
          agents: 3,
          login: "mona/bot-0",
        },
        {
          cause: "limit",
          about: "runner:r1",
          since: 50,
          until: 2_000,
          agents: 1,
          login: null,
        },
      ],
      total: { incidents: 2, agents: 4 },
      filling: false,
    });
    // Which agents: one incident's, a page at a time.
    const page = await ok(
      "GET",
      "/agents/listing?sort=incident&cause=budget&about=account%3A" +
        String(AGENT) +
        "&limit=2",
      seal,
    );
    expect(page).toMatchObject({
      agents: [{ accountId: AGENT }, { accountId: AGENT + 1 }],
      next: String(AGENT + 1),
    });
    // Someone's stop, a revocation, going back to work and retiring each take one out; the last
    // takes the incident with it.
    await deliver(AGENT, [
      {
        type: "account/grant",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 1,
        grant: null,
        stopped: { at: 3, by: "mona", why: "" },
      },
    ]);
    await deliver(AGENT + 1, [
      { type: "account/revoked", seq: 3, at: 3, accountId: AGENT + 1 },
      runOf(AGENT + 1, 4, {
        cause: "budget",
        about: budget,
        since: 101,
        until: null,
      }),
    ]);
    await deliver(AGENT + 3, [runOf(AGENT + 3, 4, null)]);
    expect(await read()).toMatchObject({
      incidents: [{ cause: "budget", agents: 1 }],
      total: { incidents: 1, agents: 1 },
    });
    expect(
      await within((sql) => ListingSql.select(sql, AGENT)?.incident),
    ).toMatchObject({ cause: "budget" });
    await deliver(AGENT + 2, [
      { type: "account/retired", seq: 3, at: 3, accountId: AGENT + 2 },
    ]);
    // A stop lifted counts it again.
    await deliver(AGENT, [
      {
        type: "account/grant",
        seq: 4,
        at: 4,
        accountId: AGENT,
        version: 2,
        grant: null,
        stopped: null,
      },
    ]);
    expect(await read()).toMatchObject({
      incidents: [{ cause: "budget", agents: 1, since: 100 }],
      total: { incidents: 1, agents: 1 },
    });
    // The answer reads the same rows however many agents are stopped.
    const rows = await within((raw) => {
      const m = metered(raw);
      IncidentSql.most(m.sql, 20);
      IncidentSql.total(m.sql);
      return m.rows().read;
    });
    expect(rows).toBeLessThanOrEqual(2);
  });

  it("adds what each agent spent itself to it, those above it and the team, its first spend included", async () => {
    const lead = AGENT;
    const below = AGENT + 1;
    const spendOf = (
      accountId: number,
      seq: number,
      own: number,
      budget: number | null = null,
    ): Ingest.StreamEvent => ({
      type: "account/spend",
      seq,
      at: seq,
      accountId,
      spent: own,
      budget,
      allotted: 0,
      exhaustedAt: null,
      own,
    });
    await deliver(lead, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: lead,
        login: "mona/lead",
        kind: "Bot",
        ownerId: A.person,
        name: "Lead",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 2,
        accountId: lead,
        chain: [A.person],
      },
      spendOf(lead, 3, 400_000, 10_000_000),
      spendOf(lead, 4, 1_000_000, 10_000_000),
    ]);
    await deliver(below, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: below,
        login: "mona/below",
        kind: "Bot",
        ownerId: A.person,
        name: "Below",
      },
      {
        type: "account/chain",
        seq: 2,
        at: 2,
        accountId: below,
        chain: [lead, A.person],
      },
      spendOf(below, 3, 2_000_000),
    ]);
    const now = Date.now();
    const quarter = 15 * 60_000;
    const day = 86_400_000;
    const at = [
      Math.floor(now / day) * day - day,
      Math.floor(now / day) * day,
      Math.floor(now / day) * day + day,
    ];
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        SpendOps.step(context, now);
      },
    );
    const seal = await personSeal();
    const read = await ok("GET", "/agents/spend?at=" + at.join(","), seal);
    expect(read).toMatchObject({
      days: [0, 3_000_000],
      lastHour: 3_000_000,
      left: 9_000_000,
      unlimited: 0,
      filling: false,
      // One made by a person spent today: the leads are those right below it.
      leads: [{ accountId: below, login: "below", days: [0, 2_000_000] }],
    });
    // The lead's own row has its own and everyone's below it.
    const rows = await within((sql) =>
      sql
        .exec<{ id: number; total: number }>(
          "SELECT account_id AS id, spend_total AS total FROM agent_listing WHERE spend_total > 0 ORDER BY account_id",
        )
        .toArray(),
    );
    expect(rows).toEqual([
      { id: lead, total: 3_000_000 },
      { id: below, total: 2_000_000 },
    ]);
    // A second step with nothing new adds nothing.
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        SpendOps.step(context, now + quarter);
      },
    );
    expect(
      await ok("GET", "/agents/spend?at=" + at.join(","), seal),
    ).toMatchObject({ days: [0, 3_000_000] });
    // Home asks for both at once: each as its own route answers it.
    expect(await ok("GET", "/agents/home?at=" + at.join(","), seal)).toEqual({
      incidents: await ok("GET", "/agents/incidents", seal),
      spend: await ok("GET", "/agents/spend?at=" + at.join(","), seal),
    });
    // Within the rows it declares.
    const used = await routeRows(env.TenantDomain.getByName(T), () =>
      ok("GET", "/agents/home?at=" + at.join(","), seal),
    );
    const most = declared(TENANT_ROUTES, "GET", "/agents/home");
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBeLessThanOrEqual(most.written);
    expect(
      (await call("GET", "/agents/spend?at=" + String(at[0] ?? 0), seal))
        .status,
    ).toBe(422);
  });

  it("keeps nine days a row: added to its quarter, rolled forward as the days turn", () => {
    const day = 86_400_000;
    const empty = { through: 10, quarters: new Array<number>(9 * 96).fill(0) };
    const sum = (w: SpendSql.Window) => w.quarters.reduce((a, b) => a + b, 0);
    const w = SpendSql.added(
      SpendSql.added(empty, 5, 10 * day + 60_000),
      7,
      12 * day + 15 * 60_000,
    );
    expect(w.through).toBe(12);
    // Day 10's first quarter, two days back, and day 12's second.
    expect(w.quarters[6 * 96]).toBe(5);
    expect(w.quarters[8 * 96 + 1]).toBe(7);
    // Day 10 is kept until day 19 ends the nine; day 12 until day 21 does.
    expect(sum(SpendSql.rolled(w, 18))).toBe(12);
    expect(sum(SpendSql.rolled(w, 19))).toBe(7);
    expect(sum(SpendSql.rolled(w, 21))).toBe(0);
    // Told of a quarter older than the days kept: as it was.
    expect(SpendSql.added(w, 9, 3 * day)).toEqual(w);
    expect(SpendSql.daysOf(w).map((d) => [d.day, d.quarters.length])).toEqual(
      Array.from({ length: 9 }, (_, k) => [4 + k, 96]),
    );
  });

  it("judges the leads by the nine days, and once the day turns rolls the rows that stopped spending", async () => {
    const day = 86_400_000;
    const d0 = Math.floor(Date.now() / day) - 20;
    const [x, y] = [AGENT, AGENT + 1];
    const result = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        for (const [i, id] of [x, y].entries())
          ListingSql.insert(sql, A.person, {
            accountId: id,
            login: "mona/s" + String(i),
            name: "",
            at: 1,
          });
        const spend = (id: number, own: number, at: number) =>
          ListingSql.setSpend(
            sql,
            id,
            { spent: 0, budget: null, allotted: 0, exhaustedAt: null, own },
            at,
          );
        const leads = () => SpendSql.leads(sql, 0, 15).map((l) => l.accountId);
        const due = () =>
          sql
            .exec<{ at: number }>(
              "SELECT scheduled AS at FROM actor_queue WHERE type = 'listing/spend'",
            )
            .toArray()
            .map((r) => r.at);
        spend(x, 10_000, d0 * day);
        SpendOps.step(context, d0 * day + 3_600_000);
        const queued = due();
        spend(y, 6_000, (d0 + 5) * day);
        SpendOps.step(context, (d0 + 5) * day + 3_600_000);
        const before = leads();
        // Nine days on, nothing new: x's spending has left its days, y's hasn't.
        SpendOps.step(context, (d0 + 9) * day + 60_000);
        return {
          before,
          after: leads(),
          queued,
          totals: sql
            .exec<{ id: number; total: number; through: number }>(
              "SELECT account_id AS id, spend_total AS total, spend_through AS through FROM agent_listing WHERE account_id IN (?, ?) ORDER BY account_id",
              x,
              y,
            )
            .toArray(),
        };
      },
    );
    expect(result.before).toEqual([x, y]);
    expect(result.after).toEqual([y]);
    expect(result.totals).toEqual([
      { id: x, total: 0, through: d0 + 9 },
      { id: y, total: 6_000, through: d0 + 9 },
    ]);
    // Something spent stays in the days kept, so the step comes back once the next day turns.
    expect(result.queued).toContain((d0 + 1) * day + 60_000);
  });

  it("carries a Tenant shaped like githost's: each listed agent's nine days as they summed before", async () => {
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day);
    const n = 300;
    const compared = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("DELETE FROM agent_spend");
        const put = (id: number, d: number, n0: number) => {
          // Spread over the day's quarters as an agent's turns are.
          const quarters = Array.from({ length: 96 }, (_, k) =>
            (k * 7 + id + d) % 5 === 0 ? n0 + k : 0,
          );
          sql.exec(
            "INSERT INTO agent_spend (account_id, day, quarters, total) VALUES (?, ?, ?, ?)",
            id,
            d,
            JSON.stringify(quarters),
            quarters.reduce((a, b) => a + b, 0),
          );
        };
        for (let i = 0; i < n; i++) {
          const id = AGENT + i;
          ListingSql.insert(sql, A.person, {
            accountId: id,
            login: "mona/w" + String(i),
            name: "",
            at: 1,
          });
          // One in ten never spent; the rest on some of the last twelve days, the edge and today included.
          if (i % 10 === 0) continue;
          for (let d = today - 11; d <= today; d++)
            if ((i + d) % 3 !== 0 || d === today || d === today - 8)
              put(id, d, 100 + i);
        }
        // The team's rows, and a retired agent's, which has no listing row to carry them to.
        for (let d = today - 11; d <= today; d++) put(0, d, 5_000);
        put(AGENT + n + 1, today, 777);
        const before = new Map(
          sql
            .exec<{ id: number; total: number }>(
              "SELECT account_id AS id, sum(total) AS total FROM agent_spend WHERE day > ? AND day <= ? GROUP BY account_id",
              today - 9,
              today,
            )
            .toArray()
            .map((r) => [r.id, r.total]),
        );
        SpendSql.carry(state.storage);
        const after = new Map(
          sql
            .exec<{ id: number; total: number }>(
              "SELECT account_id AS id, spend_total AS total FROM agent_listing WHERE account_id >= ? AND account_id < ?",
              AGENT,
              AGENT + n,
            )
            .toArray()
            .map((r) => [r.id, r.total]),
        );
        let same = 0;
        const differ: number[] = [];
        for (let i = 0; i < n; i++) {
          const id = AGENT + i;
          if ((before.get(id) ?? 0) === (after.get(id) ?? 0)) same += 1;
          else differ.push(id);
        }
        return {
          same,
          differ,
          spenders: [...after.values()].filter((t) => t > 0).length,
          team:
            SpendSql.team(SpendSql.total(sql), today).quarters.reduce(
              (a, b) => a + b,
              0,
            ) === before.get(0),
          retired: sql
            .exec(
              "SELECT 1 FROM agent_listing WHERE account_id = ?",
              AGENT + n + 1,
            )
            .toArray().length,
        };
      },
    );
    expect(compared).toEqual({
      same: 300,
      differ: [],
      spenders: 270,
      team: true,
      retired: 0,
    });
  });

  it("carries the rows a day into each agent's nine days, and keeps the table for older code", async () => {
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day);
    const carried = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (_instance: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        ListingSql.insert(sql, A.person, {
          accountId: AGENT,
          login: "mona/a",
          name: "",
          at: 1,
        });
        // Kept from listing-spend/1, with a row a day.
        sql.exec("DELETE FROM agent_spend");
        const q = (i: number, n: number) =>
          JSON.stringify(
            Array.from({ length: 96 }, (_, k) => (k === i ? n : 0)),
          );
        for (const [id, d, quarters, total] of [
          [AGENT, today, q(4, 100), 100],
          [AGENT, today - 8, q(0, 20), 20],
          // Past the nine days: the step would have let it go.
          [AGENT, today - 9, q(0, 999), 999],
          [0, today, q(4, 100), 100],
          [0, today - 8, q(0, 20), 20],
        ] as const)
          sql.exec(
            "INSERT INTO agent_spend (account_id, day, quarters, total) VALUES (?, ?, ?, ?)",
            id,
            d,
            quarters,
            total,
          );
        SpendSql.carry(state.storage);
        const row = sql
          .exec<{ total: number; through: number; quarters: string }>(
            "SELECT spend_total AS total, spend_through AS through, spend_quarters AS quarters FROM agent_listing WHERE account_id = ?",
            AGENT,
          )
          .one();
        const team = SpendSql.total(sql);
        const { quarters } = SpendSql.windowOf(row.through, row.quarters, 0);
        return {
          total: row.total,
          through: row.through,
          first: quarters[0],
          today: quarters[8 * 96 + 4],
          team: SpendSql.team(team, today).quarters.reduce((a, b) => a + b, 0),
          kept:
            sql
              .exec(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_spend'",
              )
              .toArray().length === 1,
        };
      },
    );
    expect(carried).toEqual({
      total: 120,
      through: today,
      first: 20,
      today: 100,
      team: 120,
      kept: true,
    });
  });

  it("starts counting at a total begun long before its row first hears it", async () => {
    const spend = (own: number, ownSince: number) => ({
      spent: own,
      budget: null,
      allotted: 0,
      exhaustedAt: null,
      own,
      ownSince,
    });
    const at = 100 * 3_600_000;
    const pending = await within((sql) => {
      const read = (id: number) =>
        sql
          .exec<{ n: number }>(
            "SELECT spend_pending AS n FROM agent_listing WHERE account_id = ?",
            id,
          )
          .one().n;
      for (const [i, id] of [AGENT, AGENT + 1].entries())
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/a" + String(i),
          name: "",
          at: 1,
        });
      // Rebuilt: an hour of spend is in the first total it hears.
      ListingSql.setSpend(sql, AGENT, spend(9_000, at - 3_600_000), at);
      const rebuilt = read(AGENT);
      ListingSql.setSpend(sql, AGENT, spend(9_500, at - 3_600_000), at + 1);
      // New: its first spend, told a moment later.
      ListingSql.setSpend(sql, AGENT + 1, spend(700, at - 1_000), at);
      return { rebuilt, after: read(AGENT), fresh: read(AGENT + 1) };
    });
    expect(pending).toEqual({ rebuilt: 0, after: 500, fresh: 700 });
  });

  it("keeps Home's reads, its step and a stop's in and out within their rows, however many agents", async () => {
    // A team githost's own size: a few hundred agents, each a lead with spend on all nine days.
    const n = 300;
    const now = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 43_200_000;
    const stop = (i: number): Ingest.AgentStopped => ({
      cause: "turn-refused",
      about: { kind: "account", id: String(AGENT + (i % 30)) },
      since: i,
      until: null,
    });
    const measured = await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        const { sql } = context;
        const rowsOf = (run: (sql: SqlStorage) => void) => {
          const m = metered(sql);
          run(m.sql);
          return m.rows();
        };
        const run = (
          on: SqlStorage,
          id: number,
          s: Ingest.AgentStopped | null,
        ) =>
          ListingSql.setRun(
            on,
            id,
            { state: "asleep", since: 5, session: "s" },
            null,
            s,
            5,
          );
        for (let i = 0; i < n; i++) {
          const id = AGENT + i;
          ListingSql.insert(sql, A.person, {
            accountId: id,
            login: "mona/a" + String(i),
            name: "",
            at: 1,
          });
          run(sql, id, stop(i));
        }
        // Every lead with a row on each of the nine days read, and everyone with spend to add.
        for (let d = 8; d >= 0; d--) {
          for (let i = 0; i < n; i++)
            ListingSql.setSpend(
              sql,
              AGENT + i,
              {
                spent: 0,
                budget: 1_000_000,
                allotted: 0,
                exhaustedAt: null,
                own: (9 - d) * 1_000,
              },
              5,
            );
          if (d > 0) SpendOps.step(context, now - d * 86_400_000);
        }
        const step = rowsOf((on) =>
          SpendOps.step({ ...context, sql: on }, now),
        );
        const bounds = Array.from(
          { length: 9 },
          (_, i) => now + (i - 7.5) * 86_400_000 + 3_600_000,
        );
        return {
          bounds,
          step: { read: step.read / n, written: step.written / n },
          spend: rowsOf((on) => void SpendOps.spendOf(on, bounds, now)),
          stops: rowsOf((on) => void ListingOps.incidentsOf(on)),
          out: rowsOf((on) => run(on, AGENT + 31, null)),
          in: rowsOf((on) => run(on, AGENT + 31, stop(31))),
        };
      },
    );
    // And the routes Home calls, whole: what they read besides the ops (the people, the access).
    const seal = await personSeal();
    const at = measured.bounds.join(",");
    const routes = {
      home: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/home?at=" + at, seal),
      ),
      spend: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/spend?at=" + at, seal),
      ),
      incidents: await routeRows(env.TenantDomain.getByName(T), () =>
        ok("GET", "/agents/incidents", seal),
      ),
    };
    console.log(
      "HOME ROWS",
      JSON.stringify({ ...measured, bounds: undefined, routes }),
    );
    for (const [name, used] of Object.entries(routes)) {
      const most = declared(TENANT_ROUTES, "GET", "/agents/" + name);
      expect(used.read).toBeLessThanOrEqual(most.read);
      expect(used.written).toBeLessThanOrEqual(most.written);
    }
    // MECHANISMS.md's budgets for Home.
    expect(measured.step.written).toBeLessThanOrEqual(3.1);
    for (const move of [measured.in, measured.out]) {
      expect(move.read).toBeLessThanOrEqual(10);
      expect(move.written).toBeLessThanOrEqual(5);
    }
    expect(measured.spend.read).toBeLessThanOrEqual(20);
    expect(measured.spend.written).toBe(0);
    expect(measured.stops.read).toBeLessThanOrEqual(45);
    expect(measured.stops.written).toBe(0);
  });

  /** The object as it next wakes: its context built again by the request that follows. */
  function asleep(): Promise<void> {
    return runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => {
        instance.context = undefined;
      },
    );
  }

  /** Two agents of one name in the directory, and a listing still to fill. */
  function twoOfOneName(sql: SqlStorage): void {
    sql.exec(
      "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES " +
        "(?, 'mona/Bot', 'Bot', '', ?, NULL), (?, 'mona/bot', 'Bot', '', ?, NULL)",
      AGENT,
      A.person,
      CHILD,
      A.person,
    );
    sql.exec("DELETE FROM agent_listing");
    ListingSql.setFillAfter(sql, 0);
  }

  it("wakes holding two agents with one name: it answers with both, and by name with the newer", async () => {
    await within(twoOfOneName);
    await asleep();
    expect(
      await ok("GET", "/agents/listing?sort=tree", await personSeal()),
    ).toMatchObject({
      agents: [
        { accountId: AGENT, login: "Bot" },
        { accountId: CHILD, login: "bot" },
      ],
    });
    await within((sql) => {
      expect(ListingSql.fillAfter(sql)).toBeNull();
      expect(ListingSql.selectByLogin(sql, "mona/BOT")?.accountId).toBe(
        Math.max(AGENT, CHILD),
      );
    });
  });

  it("wakes to a fill that fails: it answers, with nothing half written, and a message fills it later", async () => {
    await within((sql) => {
      twoOfOneName(sql);
      sql.exec("DELETE FROM actor_queue WHERE type = 'listing/fill'");
      // The second agent's row is refused, once the first's is in.
      sql.exec(
        "CREATE TRIGGER refused BEFORE INSERT ON agent_listing WHEN NEW.login = 'bot' " +
          "BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
    });
    await asleep();
    const before = Date.now();
    expect(
      await ok("GET", "/agents/listing?sort=tree", await personSeal()),
    ).toMatchObject({ agents: [] });
    await within((sql) => {
      expect(ListingSql.fillAfter(sql)).toBe(0);
      expect(
        sql.exec("SELECT account_id FROM agent_listing").toArray(),
      ).toEqual([]);
      const queued = sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'listing/fill'",
        )
        .toArray();
      expect(queued).toHaveLength(1);
      expect(queued[0]?.scheduled).toBeGreaterThan(before);
      sql.exec("DROP TRIGGER refused");
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'listing/fill'",
      );
    });
    await runInDurableObject(
      env.TenantDomain.getByName(T),
      (instance: TenantDomain) => instance.alarm(),
    );
    await within((sql) => {
      expect(ListingSql.fillAfter(sql)).toBeNull();
      expect(ListingSql.select(sql, AGENT)?.login).toBe("Bot");
      expect(ListingSql.select(sql, CHILD)?.login).toBe("bot");
    });
  });

  it("hears again that an agent retired in a few rows, however many the owner has retired", async () => {
    const first = 2 ** 40 + 20_000;
    const rowsAt = async (
      retired: number,
      id: number,
    ): Promise<{ readonly read: number; readonly written: number }> => {
      await within((sql) => {
        sql.exec(
          "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) " +
            "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain, retired_at) " +
            "SELECT ? + i, 'mona/old' || i, 'Bot', '', ?, json_array(?), 2 FROM n",
          retired,
          first,
          A.person,
          A.person,
        );
      });
      const seal = await serviceSeal("replication", null);
      return runInDurableObject(
        env.TenantDomain.getByName(T),
        async (instance: TenantDomain) => {
          const context = instance.initContext();
          if (context === undefined) throw new Error("no Tenant");
          const m = metered(context.sql);
          instance.context = { ...context, sql: m.sql };
          const answer = await instance.fetch(
            new Request("https://tenant.local/replication/deliver", {
              method: "POST",
              headers: {
                Authorization: "Bearer " + seal,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                stream: { kind: "account", id },
                events: [
                  { type: "account/retired", seq: 1, at: 1, accountId: id },
                ],
              }),
            }),
          );
          expect(answer.status).toBe(200);
          const rows = m.rows();
          instance.context = undefined;
          return rows;
        },
      );
    };
    const few = await rowsAt(10, first);
    const many = await rowsAt(300, first + 1);
    console.log("rows to hear of one again", few, many);
    expect(many).toEqual(few);
    expect(many.read).toBeLessThanOrEqual(60);
    expect(many.written).toBeLessThanOrEqual(15);
  });

  it("says since when an agent is revoked, until it's restored", async () => {
    const grantOf = (
      seq: number,
      grant: Ingest.AccountGrantEvent["grant"],
    ): Ingest.StreamEvent => ({
      type: "account/grant",
      seq,
      at: seq,
      accountId: AGENT,
      version: seq,
      grant,
      stopped: null,
    });
    const revokedAt = () =>
      within((sql) => ListingSql.select(sql, AGENT)?.revokedAt);
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "Mona's bot",
      },
      { type: "account/revoked", seq: 2, at: 2, accountId: AGENT },
      grantOf(3, {
        scopes: {},
        repos: [],
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      }),
    ]);
    expect(await revokedAt()).toBe(2);
    await deliver(AGENT, [grantOf(4, null)]);
    expect(await revokedAt()).toBeNull();
  });

  it("lists the live agents by when each last spoke, the team's or those one agent made, with how many it made", async () => {
    const made = (i: number): number => AGENT + 1 + i;
    const ask = async (more = ""): Promise<Listing.Page> => {
      const res = await call(
        "GET",
        "/agents/listing?sort=status&creator=" + String(AGENT) + more,
        await personSeal(),
      );
      expect(res.status).toBe(200);
      return await res.json<Listing.Page>();
    };
    await within((sql) => {
      for (const id of [AGENT, made(0), made(1), made(2), made(3)])
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/a" + String(id),
          name: "",
          at: 1,
        });
      ListingSql.setChain(sql, A.person, AGENT, [A.person]);
      for (const i of [0, 1, 2])
        ListingSql.setChain(sql, A.person, made(i), [AGENT, A.person]);
      // One below another: that one's, not this agent's.
      ListingSql.setChain(sql, A.person, made(3), [made(0), AGENT, A.person]);
      for (const [i, at] of [
        [0, 30],
        [1, 10],
        [2, 20],
        [3, 40],
      ] as const)
        ListingSql.setStatus(
          sql,
          made(i),
          { id: i, text: "on it", issue: null, at },
          at,
        );
    });
    const ids = (p: Listing.Page) => p.agents.map((a) => a.accountId);
    expect(ids(await ask())).toEqual([made(0), made(2), made(1)]);
    expect(await ask()).toMatchObject({ next: null, total: 3 });
    // The whole team the same way: the one that hasn't spoken stands where it was made.
    const team = async () =>
      (
        await (
          await call("GET", "/agents/listing?sort=status", await personSeal())
        ).json<Listing.Page>()
      ).agents.map((a) => a.accountId);
    expect(await team()).toEqual([made(3), made(0), made(2), made(1), AGENT]);
    // Its run changing moves it nowhere; what it said taken back, it stands where it was made.
    await within((sql) => {
      ListingSql.setRun(
        sql,
        made(1),
        { state: "running", since: 90, session: "s" },
        null,
        null,
        90,
      );
      ListingSql.setStatus(sql, made(3), null, 95);
    });
    expect(await team()).toEqual([made(0), made(2), made(1), made(3), AGENT]);
    const first = await ask("&limit=2");
    expect(ids(first)).toEqual([made(0), made(2)]);
    const rest = await ask("&limit=2&after=" + String(first.next));
    expect(ids(rest)).toEqual([made(1)]);
    expect(rest.total).toBe(3);
    // Revoked, it's in neither the list nor the total, and moved or removed then it isn't counted again.
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), 50);
      ListingSql.setRevoked(sql, made(0), 60);
    });
    expect(ids(await ask())).toEqual([made(2), made(1)]);
    expect((await ask()).total).toBe(2);
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), null);
    });
    expect((await ask()).total).toBe(3);
    await within((sql) => {
      ListingSql.setRevoked(sql, made(0), 70);
      ListingSql.remove(sql, made(0));
    });
    expect(await ask()).toMatchObject({ total: 2 });
    await within((sql) => {
      ListingSql.setRevoked(sql, made(1), 80);
      ListingSql.recount(sql);
    });
    expect((await ask()).total).toBe(1);
    expect(
      await ok(
        "GET",
        "/agents/listing?sort=status&creator=nobody",
        await personSeal(),
      ),
    ).toEqual({ agents: [], next: null, total: 0 });
  });

  it("lists agents by when each spoke whichever range their ids are from, and an agent reads all those below it", async () => {
    // Agents' ids started at 2^40 (LEGACY_AGENT_IDS) and now start at 2^30: one team holds both.
    const NEW = AGENT_IDS + 500;
    const row = (id: number, name: string, chain: number[], at: number) =>
      within((sql) => {
        ListingSql.insert(sql, A.person, {
          accountId: id,
          login: "mona/" + name,
          name,
          at: 1,
        });
        ListingSql.setChain(sql, A.person, id, chain);
        ListingSql.setStatus(
          sql,
          id,
          { id: at, text: name + " spoke", issue: null, at },
          at,
        );
      });
    const tell = (id: number, name: string, chain: number[]) =>
      deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
      ]);
    const team: [number, string, number[], number][] = [
      [AGENT, "old-lead", [A.person], 10],
      [NEW, "new-head", [AGENT, A.person], 40],
      [CHILD, "old-head", [AGENT, A.person], 30],
      [NEW + 1, "new-worker", [NEW, AGENT, A.person], 20],
      [CHILD + 1, "old-worker", [NEW, AGENT, A.person], 50],
      [NEW + 2, "new-other", [A.person], 60],
    ];
    for (const [id, name, chain] of team) await tell(id, name, chain);
    for (const [id, name, chain, at] of team) await row(id, name, chain, at);
    await deliver(AGENT, [
      {
        type: "account/grant",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 3,
        grant: null,
        stopped: null,
      },
    ]);
    const page = async (more: string, seal: Promise<string>) => {
      const res = await call(
        "GET",
        "/agents/listing?sort=status" + more,
        await seal,
      );
      expect(res.status).toBe(200);
      return res.json<Listing.Page>();
    };
    const ids = (p: Listing.Page) => p.agents.map((a) => a.accountId);
    const all = [NEW + 2, CHILD + 1, NEW, CHILD, NEW + 1, AGENT];
    expect(ids(await page("", personSeal()))).toEqual(all);
    // A page at a time, across both ranges.
    const walked: number[] = [];
    for (let after = ""; ;) {
      const p = await page("&limit=1" + after, personSeal());
      walked.push(...ids(p));
      if (p.next === null) break;
      after = "&after=" + p.next;
    }
    expect(walked).toEqual(all);
    // Those one made: an old agent's, and a new one's.
    const madeBy = async (id: number) =>
      ids(await page("&creator=" + String(id), personSeal()));
    expect(await madeBy(AGENT)).toEqual([NEW, CHILD]);
    expect(await madeBy(NEW)).toEqual([CHILD + 1, NEW + 1]);
    // The lead reads the words of every agent below it, its agents' agents too; another's are withheld.
    const lead = testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "mona/old-lead",
        owner: A.person,
        chain: [A.person],
        token: null,
        credential: { kind: "token", id: "t-agent", expiresAt: null },
        session: null,
        grantVersion: 3,
      },
    });
    expect(
      (await page("", lead)).agents.map((a) => [a.login, a.statusWithheld]),
    ).toEqual([
      ["new-other", true],
      ["old-worker", false],
      ["new-head", false],
      ["old-head", false],
      ["new-worker", false],
      ["old-lead", false],
    ]);
  });

  it("keeps a retired agent's last words among the others', for whoever read them before", async () => {
    const tell = (id: number, name: string, seq = 1) =>
      deliver(id, [
        {
          type: "account/created",
          seq,
          at: seq,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        {
          type: "account/chain",
          seq: seq + 1,
          at: seq + 1,
          accountId: id,
          chain: id === CHILD ? [AGENT, A.person] : [A.person],
        },
      ]);
    const QUIET = CHILD + 1;
    await tell(AGENT, "lead");
    await tell(CHILD, "helper");
    await tell(QUIET, "quiet");
    const said = await within((sql) => {
      const say = (agentId: number, text: string, at: number): number => {
        const { id } = StatusSql.insert(sql, {
          text,
          copies: [],
          issue: null,
          at,
          agentId,
          creatorId: A.person,
          session: null,
        });
        ListingSql.setStatus(sql, agentId, { id, text, issue: null, at }, at);
        return id;
      };
      say(CHILD, "Reading.", 100);
      const last = say(CHILD, "Done: it was the cache.", 300);
      say(AGENT, "Waiting on helper.", 200);
      return last;
    });
    for (const id of [CHILD, QUIET])
      await deliver(id, [
        { type: "account/retired", seq: 3, at: 400, accountId: id },
      ]);
    const page = async (more = "", seal = personSeal()) =>
      (
        await call("GET", "/agents/listing?sort=status" + more, await seal)
      ).json<Listing.Page>();
    const words = (p: Listing.Page) =>
      p.agents.map((a) => [a.login, a.status?.text, a.retiredAt]);
    // One that said nothing has nothing to keep.
    expect(words(await page())).toEqual([
      ["helper", "Done: it was the cache.", 400],
      ["lead", "Waiting on helper.", null],
    ]);
    expect((await page()).agents[0]).toMatchObject({
      creatorId: AGENT,
      headId: A.person,
      depth: 1,
      created: 0,
      statusWithheld: false,
    });
    // The two ranges page as one.
    const first = await page("&limit=1");
    expect(words(first)).toEqual([["helper", "Done: it was the cache.", 400]]);
    const rest = await page("&limit=1&after=" + String(first.next));
    expect(words(rest)).toEqual([["lead", "Waiting on helper.", null]]);
    expect(rest.next).toBeNull();
    // Its maker's list is the live ones.
    expect((await page("&creator=" + String(AGENT))).agents).toEqual([]);
    // Its last words removed, it stands where it spoke before them.
    await within((sql) => {
      StatusSql.remove(sql, said, { by: A.person, at: 500 });
      RetiredSql.place(sql, CHILD);
    });
    expect(words(await page())).toEqual([
      ["lead", "Waiting on helper.", null],
      ["helper", "Reading.", 400],
    ]);
    // What its migration fills in for those retired before it is what's kept as they retire.
    const kept = await within((raw) => {
      const all = () => raw.exec("SELECT * FROM agent_retired").toArray();
      const before = all();
      raw.exec("DROP TABLE agent_retired");
      const m = ListingSql.migrations.find(
        (x) => x.aspect === "listing-retired",
      );
      if (m === undefined || !("sql" in m)) throw new Error("no migration");
      raw.exec(m.sql);
      return { before, after: all() };
    });
    expect(kept.after).toEqual(kept.before);
    expect(kept.after).toHaveLength(1);
    await deliver(CHILD, [
      { type: "account/deleted", seq: 4, at: 600, accountId: CHILD },
    ]);
    expect(words(await page())).toEqual([["lead", "Waiting on helper.", null]]);
  });

  it("reads a page of retired agents in rows that follow the page, and fills in a thousand in a few each", async () => {
    const first = 2 ** 40 + 30_000;
    const measured = await within((raw) => {
      raw.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 1000) " +
          "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain, retired_at) " +
          "SELECT ? + i, 'mona/old' || i, 'Bot', '', ?, json_array(?), 2 FROM n",
        first,
        A.person,
        A.person,
      );
      raw.exec(
        "WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 3000) " +
          "INSERT INTO status (at, agent_id, creator_id, text) SELECT i, ? + i % 1000, ?, 'x' FROM n",
        first,
        A.person,
      );
      raw.exec("DROP TABLE agent_retired");
      const m = ListingSql.migrations.find(
        (x) => x.aspect === "listing-retired",
      );
      if (m === undefined || !("sql" in m)) throw new Error("no migration");
      const fill = raw.exec(m.sql);
      fill.toArray();
      const meter = metered(raw);
      const rows = RetiredSql.page(
        meter.sql,
        A.person,
        { at: 2500, id: first },
        11,
      );
      return {
        shown: rows.length,
        page: meter.rows(),
        fill: { read: fill.rowsRead, written: fill.rowsWritten },
      };
    });
    console.log("retired agents: a page, and filling in 1,000", measured);
    expect(measured.shown).toBe(11);
    // Each one's place, account and status.
    expect(measured.page.read).toBeLessThanOrEqual(3 * 12);
    expect(measured.fill.read).toBeLessThanOrEqual(8_000);
    expect(measured.fill.written).toBeLessThanOrEqual(3_100);
  });

  it("asks whether a page of agents have a role on a repository for a few rows each, however deep their chains", async () => {
    // `depth` agents above each, the lowest its maker, every one with a role, then the person.
    const ask = async (n: number, depth = 1) =>
      await runInDurableObject(
        env.TenantDomain.getByName(T),
        (instance: TenantDomain, state: DurableObjectState) => {
          const context = instance.initContext();
          if (context === undefined) throw new Error("no Tenant");
          const { sql } = context;
          const REPO = 70_000;
          sql.exec(
            "INSERT OR IGNORE INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, 'web', ?, 'public', 0, 0)",
            REPO,
            A.person,
          );
          // Leads a person made, each making the next, with a role, and the agents the last made,
          // every other one shut out.
          const leads = Array.from(
            { length: depth },
            (_, i) => AGENT + 5000 + depth * 1000 + i,
          );
          const lead = leads.at(-1) ?? AGENT;
          const made = Array.from(
            { length: n },
            (_, i) => AGENT + 9000 + depth * 1000 + i,
          );
          AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () => {
            for (const id of leads)
              ReachSql.putAccess(sql, REPO, id, {
                role: "write",
                refs: null,
                paths: null,
              });
            for (const [i, accountId] of made.entries()) {
              MadeSql.put(sql, {
                accountId,
                anchorId: lead,
                chain: JSON.stringify([...leads.toReversed(), A.person]),
                repos: null,
                seenAt: 1,
              });
              if (i % 2 === 1) ReachSql.shutOut(sql, REPO, accountId);
            }
          });
          const meter = metered(sql);
          const { agents } = DirectoryOps.agentsWithRole(
            { ...context, sql: meter.sql },
            REPO,
            new URLSearchParams({ ids: made.join(",") }),
          );
          return { agents: agents.length, read: meter.rows().read };
        },
      );
    const measured = {
      30: await ask(30),
      100: await ask(100),
      // The deepest chain an agent may have: 7 agents above it, then its person.
      deep: await ask(100, 7),
    };
    console.log("which agents have a role on a repository", measured);
    expect(measured[30].agents).toBe(15);
    expect(measured[100].agents).toBe(50);
    expect(measured.deep.agents).toBe(50);
    // As many for each however many are asked: 15 for one another agent made (measured 15), and about
    // 12 more for each agent above it, 100 at the deepest (measured 99).
    expect(measured[100].read).toBeLessThanOrEqual(100 * 15);
    expect(measured[30].read).toBeLessThanOrEqual(30 * 15);
    expect(measured.deep.read).toBeLessThanOrEqual(100 * 100);
  });

  it("counts only the live agents each made, once the revoked ones held before are taken off", async () => {
    const counted = await within((raw) => {
      const rows = [
        [AGENT, A.person, null, 3],
        [AGENT + 1, AGENT, 5, 0],
        [AGENT + 2, AGENT, null, 0],
        [AGENT + 3, AGENT, 5, 0],
      ] as const;
      for (const [id, creator, revoked, created] of rows)
        raw.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, creator_id, revoked_at, created, " +
            "changed_at) VALUES (?, ?, '', ?, ?, ?, ?, 1)",
          id,
          "b" + String(id),
          CreatorPath.segment(id),
          creator,
          revoked,
          created,
        );
      raw.exec("DROP INDEX agent_listing_said");
      raw.exec("DROP INDEX agent_listing_said_made");
      raw.exec("ALTER TABLE agent_listing DROP COLUMN said_at");
      const m = ListingSql.migrations.find((x) => x.aspect === "listing-said");
      if (m === undefined || !("sql" in m)) throw new Error("no migration");
      raw.exec(m.sql);
      return ListingSql.select(raw, AGENT)?.created;
    });
    expect(counted).toBe(1);
  });

  it("keeps the model and effort chosen, and their caps, without moving the order", async () => {
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      {
        type: "account/model",
        seq: 2,
        at: 11,
        accountId: AGENT,
        model: "claude-opus-5-5",
        effort: "high",
        modelsAllowed: ["claude-opus-5-5", "claude-haiku-5-5"],
        effortMax: null,
      },
    ]);
    expect(await within((sql) => ListingSql.select(sql, AGENT))).toMatchObject({
      choice: {
        model: "claude-opus-5-5",
        effort: "high",
        modelsAllowed: ["claude-opus-5-5", "claude-haiku-5-5"],
        effortMax: null,
      },
      changedAt: 10,
    });
  });

  it("keeps the goal it was set, its claim and its last call, for who reads the agent", async () => {
    const goal = {
      type: "account/goal",
      accountId: AGENT,
      state: "working",
      sentence: "Keep main green",
      setBy: A.person,
      setAt: 11,
      claim: null,
      lastCall: null,
      version: 2,
    } as const;
    const evidence = [{ kind: "check_run", ref: "mona/site#7" }] as const;
    const lastCall = {
      verdict: "not_yet",
      by: A.person,
      at: 13,
      reason: "One is red.",
      evidence,
    } as const;
    await deliver(AGENT, [
      {
        type: "account/created",
        seq: 1,
        at: 10,
        accountId: AGENT,
        login: "mona/mona-bot",
        kind: "Bot",
        ownerId: A.person,
        name: "",
      },
      { ...goal, seq: 2, at: 11 },
      {
        ...goal,
        seq: 3,
        at: 12,
        state: "says_done",
        claim: { at: 12, evidence },
      },
    ]);
    const row = () => within((sql) => ListingSql.select(sql, AGENT));
    const { type: _t, accountId: _a, ...held } = goal;
    expect(await row()).toMatchObject({
      held: { ...held, state: "says_done", claim: { at: 12, evidence } },
      changedAt: 12,
    });
    await deliver(AGENT, [{ ...goal, seq: 4, at: 13, lastCall }]);
    expect(await row()).toMatchObject({
      held: { ...held, lastCall },
      changedAt: 13,
    });
    // A row kept before it held the goal's version reads none, so a call names none and isn't checked.
    await within((sql) =>
      sql.exec(
        "UPDATE agent_listing SET goal_said = ? WHERE account_id = ?",
        JSON.stringify({ claimed: null, call: lastCall }),
        AGENT,
      ),
    );
    expect((await row())?.held?.version).toBeNull();
  });

  it("says whether its reader may call an agent's goal, as auth judges it from the chain", async () => {
    // The person, the lead it made, and the worker the lead made.
    for (const [id, name, chain] of [
      [AGENT, "lead", [A.person]],
      [CHILD, "worker", [AGENT, A.person]],
    ] as const) {
      await deliver(id, [
        {
          type: "account/created",
          seq: 1,
          at: 1,
          accountId: id,
          login: "mona/" + name,
          kind: "Bot",
          ownerId: A.person,
          name,
        },
        {
          type: "account/chain",
          seq: 2,
          at: 2,
          accountId: id,
          chain: [...chain],
        },
      ]);
      await within((sql) => {
        ListingSql.setChain(sql, A.person, id, [...chain]);
        ListingSql.setStatus(
          sql,
          id,
          {
            id: id === AGENT ? 1 : 2,
            text: name + " spoke",
            issue: null,
            at: 5,
          },
          5,
        );
      });
    }
    await deliver(AGENT, [
      {
        type: "account/grant",
        seq: 3,
        at: 3,
        accountId: AGENT,
        version: 3,
        grant: null,
        stopped: null,
      },
    ]);
    const lead = testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "mona/lead",
        owner: A.person,
        chain: [A.person],
        token: null,
        credential: { kind: "token", id: "t-agent", expiresAt: null },
        session: null,
        grantVersion: 3,
      },
    });
    let seq = 2;
    const set = async (goal: Partial<Listing.Goal>) => {
      seq += 1;
      await deliver(CHILD, [
        {
          type: "account/goal",
          seq,
          at: 10 + seq,
          accountId: CHILD,
          state: "working",
          sentence: "Keep main green",
          setBy: AGENT,
          setAt: 10,
          claim: null,
          lastCall: null,
          version: 1,
          ...goal,
        },
      ]);
    };
    const mayCall = async (seal: Promise<string>) => {
      const res = await call("GET", "/agents/listing?sort=status", await seal);
      expect(res.status).toBe(200);
      const { agents } = await res.json<Listing.Page>();
      return Object.fromEntries(agents.map((a) => [a.login, a.mayCall]));
    };
    // Set by the lead: the lead and the person above it may call it; nobody may call the lead's own, which has none.
    await set({});
    expect(await mayCall(personSeal())).toEqual({ worker: true, lead: false });
    expect(await mayCall(lead)).toEqual({ worker: true, lead: false });
    // Set by the person: an agent never stands over a person.
    await set({ setBy: A.person });
    expect(await mayCall(lead)).toMatchObject({ worker: false });
    expect(await mayCall(personSeal())).toMatchObject({ worker: true });
    // The lead's goal again, with the person's call standing on it: the lead may not overrule it...
    const call_ = {
      verdict: "not_yet" as const,
      by: A.person,
      at: 20,
      reason: "One is red.",
      evidence: [],
    };
    await set({ lastCall: call_ });
    expect(await mayCall(lead)).toMatchObject({ worker: false });
    // ...until the worker claims it again, or the goal is set again after the call.
    await set({
      lastCall: call_,
      state: "says_done",
      claim: { at: 21, evidence: [] },
    });
    expect(await mayCall(lead)).toMatchObject({ worker: true });
    await set({ lastCall: call_, setAt: 30 });
    expect(await mayCall(lead)).toMatchObject({ worker: true });
    // A cleared goal is nobody's to call.
    await set({ state: "cleared" });
    expect(await mayCall(personSeal())).toMatchObject({ worker: false });
  });

  it("keeps each agent's machine without moving the order, and lists them by id, a repository's alone", async () => {
    const created = (id: number, name: string, seq: number) => ({
      type: "account/created" as const,
      seq,
      at: 10,
      accountId: id,
      login: "mona/" + name,
      kind: "Bot" as const,
      ownerId: A.person,
      name: "",
    });
    const machine = (
      id: number,
      seq: number,
      m: Listing.Machine | null,
    ): Ingest.StreamEvent => ({
      type: "account/machine",
      seq,
      at: 20,
      accountId: id,
      machine: m,
    });
    const up: Listing.Machine = {
      size: "standard-2",
      state: "Available",
      since: 15,
      idleMinutes: 30,
      repoId: 77,
      loginOf: null,
    };
    // As a reader sees it: whose login it runs on only as whether they may open it.
    const seen = {
      size: "standard-2",
      state: "Available",
      since: 15,
      idleMinutes: 30,
    };
    const THIRD = CHILD + 1;
    await deliver(AGENT, [
      created(AGENT, "mona-bot", 1),
      machine(AGENT, 2, up),
    ]);
    // On someone else's Claude login: only they may open it.
    await deliver(CHILD, [
      created(CHILD, "child", 1),
      machine(CHILD, 2, { ...up, repoId: 78, loginOf: A.stranger }),
    ]);
    await deliver(THIRD, [created(THIRD, "third", 1)]);
    expect(await within((sql) => ListingSql.select(sql, AGENT))).toMatchObject({
      machine: up,
      changedAt: 10,
    });
    const page = async (query: string) =>
      (await ok(
        "GET",
        "/agents/listing?sort=machine" +
          (query.includes("limit=") ? "" : "&limit=10") +
          query,
        await personSeal(),
      )) as Listing.Page;
    const all = await page("");
    expect(all.agents.map((a) => [a.accountId, a.machine])).toEqual([
      [AGENT, { ...seen, repoId: 77, mayOpen: true }],
      [CHILD, { ...seen, repoId: 78, mayOpen: false }],
    ]);
    expect(all.next).toBeNull();
    expect((await page("&repo=77")).agents.map((a) => a.accountId)).toEqual([
      AGENT,
    ]);
    // A page that isn't the last names the next by id.
    const first = await page("&limit=1");
    expect(first.next).toBe(String(AGENT));
    expect(
      (await page("&limit=1&after=" + String(first.next))).agents.map(
        (a) => a.accountId,
      ),
    ).toEqual([CHILD]);
    // Its machine gone: off the list, the row kept.
    await deliver(AGENT, [machine(AGENT, 3, null)]);
    expect((await page("")).agents.map((a) => a.accountId)).toEqual([CHILD]);
    expect(
      (
        await call(
          "GET",
          "/agents/listing?sort=tree&repo=77",
          await personSeal(),
        )
      ).status,
    ).toBe(422);
  });

  it("reads a page of machines in rows that follow the page, however large the team", async () => {
    const rowsAt = (team: number, machines: number) =>
      within((raw) => {
        raw.exec("DELETE FROM agent_listing");
        for (let i = 0; i < team; i++)
          raw.exec(
            "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at, " +
              "machine_size, machine_state, machine_repo_id) VALUES (?, ?, '', 0, ?, 0, 0, ?, ?, ?)",
            2 ** 40 + 20_000 + i,
            "m" + String(i),
            CreatorPath.segment(A.person) +
              CreatorPath.segment(2 ** 40 + 20_000 + i),
            i % (team / machines) === 0 ? "standard-1" : null,
            i % (team / machines) === 0 ? "Available" : null,
            i % 2 === 0 ? 77 : 78,
          );
        const read = (repo: number | null) => {
          const m = metered(raw);
          expect(
            ListingSql.page(m.sql, {
              sort: "machine",
              incident: null,
              below: null,
              ready: false,
              creator: null,
              repo,
              after: null,
              limit: 10,
            }).length,
          ).toBe(11);
          return m.rows();
        };
        return { all: read(null), repo: read(77) };
      });
    const small = await rowsAt(100, 50);
    const large = await rowsAt(2_000, 1_000);
    console.info("machines page rows", { small, large });
    // MECHANISMS.md §8: a codespace page is at most 30 read and none written.
    expect(large).toEqual(small);
    expect(large.all.read).toBeLessThanOrEqual(30);
    expect(large.repo.read).toBeLessThanOrEqual(30);
    expect([large.all.written, large.repo.written]).toEqual([0, 0]);
  });

  it("says which of an organization's agents start from someone who left it", async () => {
    const org = env.TenantDomain.getByName("t" + String(A.org));
    const send = async (
      method: string,
      path: string,
      seal: string,
      body: unknown = null,
    ): Promise<unknown> => {
      const res = await org.fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(res.status, path + " " + text).toBeLessThan(300);
      return text === "" ? null : JSON.parse(text);
    };
    await send("DELETE", "/", await serviceSeal("delete", null));
    await send("POST", "/", await serviceSeal("construct", null), {
      tenantId: A.org,
      kind: "Organization",
      firstOwner: A.person,
    });
    // One whose chain starts from its owner, and one from someone who isn't a member.
    const heads: readonly (readonly [number, readonly number[]])[] = [
      [AGENT, [A.person]],
      [CHILD, [A.stranger]],
    ];
    for (const [id, chain] of heads)
      await send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "account", id },
          events: [
            {
              type: "account/created",
              seq: 1,
              at: 1,
              accountId: id,
              login: "octo-org/a" + String(id),
              kind: "Bot",
              ownerId: A.org,
              name: "",
            },
            { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
          ],
        },
      );
    expect(
      await send(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT) + "," + String(CHILD),
        await serviceSeal("listing", A.org),
      ),
    ).toMatchObject({
      agents: [
        { accountId: AGENT, creatorLeft: false, statusWithheld: true },
        { accountId: CHILD, creatorLeft: true, statusWithheld: true },
      ],
    });
    // What each is on: only for whoever reads its repository, or reads the agent's statuses where that
    // can't be judged here. The member is in the organization and has a role on no repository.
    await send(
      "POST",
      "/replication/deliver",
      await serviceSeal("replication", null),
      {
        stream: { kind: "account", id: A.org },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 1,
            accountId: A.org,
            login: "octo-org",
            kind: "Organization",
            ownerId: null,
            name: "",
          },
        ],
      },
    );
    for (const [repoId, name, visibility] of [
      [9001, "secret", "private"],
      [9002, "open", "public"],
    ] as const)
      await send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "repo", id: repoId },
          events: [
            {
              type: "repo/created",
              seq: 1,
              at: 1,
              repoId,
              name,
              ownerId: A.org,
              visibility,
            },
          ],
        },
      );
    const inOrg = <R>(run: (sql: SqlStorage) => R): Promise<R> =>
      runInDurableObject(org, (_i: TenantDomain, state: DurableObjectState) =>
        run(state.storage.sql),
      );
    // Written directly, so inside an act: who has access changes in no other way.
    await runInDurableObject(
      org,
      (_i: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () => {
            state.storage.sql.exec(
              "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
              A.member,
            );
            state.storage.sql.exec("DELETE FROM base");
          },
        );
      },
    );
    const person = (id: number): Promise<string> =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "user",
          id,
          login: "u" + String(id),
          owner: null,
          chain: [],
          token: null,
          credential: { kind: "signed-in" },
          session: null,
          grantVersion: null,
        },
      });
    const seen = async (goal: string, id: number): Promise<unknown[]> => {
      await inOrg((sql) => {
        sql.exec(
          "UPDATE agent_listing SET goal = ? WHERE account_id = ?",
          goal,
          AGENT,
        );
      });
      const { agents } = (await send(
        "GET",
        "/agents/listing/rows?ids=" + String(AGENT),
        await person(id),
      )) as Listing.Rows;
      return agents.flatMap((a) => [a.goal, a.goalWithheld]);
    };
    for (const [goal, member] of [
      ["octo-org/secret#12", false],
      ["octo-org/secret:issues/plan.md", false],
      ["octo-org/gone#1", false],
      ["elsewhere/thing#3", false],
      ['"Tidy octo-org/secret"', false],
      ["octo-org/open#4", true],
    ] as const) {
      expect(await seen(goal, A.member), goal).toEqual(
        member ? [goal, false] : [null, true],
      );
      // The organization's owner reads every repository it has, and its agents' statuses.
      expect(await seen(goal, A.person), goal).toEqual(
        goal === "octo-org/gone#1" ? [null, true] : [goal, false],
      );
    }
  });

  it("lists an organization's agent's own agents to it when its grant names only some repositories", async () => {
    const org = env.TenantDomain.getByName("t" + String(A.org));
    const send = async (
      method: string,
      path: string,
      seal: string,
      body: unknown = null,
    ): Promise<Response> =>
      org.fetch("https://tenant.local" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          ...(body === null ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      });
    const ok = async (res: Promise<Response>): Promise<void> => {
      const r = await res;
      expect(r.status, await r.text()).toBeLessThan(300);
    };
    await ok(send("DELETE", "/", await serviceSeal("delete", null)));
    await ok(
      send("POST", "/", await serviceSeal("construct", null), {
        tenantId: A.org,
        kind: "Organization",
        firstOwner: A.person,
      }),
    );
    const team: readonly (readonly [number, readonly number[]])[] = [
      [AGENT, [A.person]],
      [CHILD, [AGENT, A.person]],
      [CHILD + 1, [A.person]],
    ];
    for (const [id, chain] of team)
      await ok(
        send(
          "POST",
          "/replication/deliver",
          await serviceSeal("replication", null),
          {
            stream: { kind: "account", id },
            events: [
              {
                type: "account/created",
                seq: 1,
                at: 1,
                accountId: id,
                login: "octo-org/a" + String(id),
                kind: "Bot",
                ownerId: A.org,
                name: "",
              },
              { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
            ],
          },
        ),
      );
    const narrowed = (id: number, chain: number[]) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "octo-org/a" + String(id),
          owner: A.org,
          chain,
          token: {
            id: "t-narrow",
            scopes: { metadata: "read" },
            repos: [9001],
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
          credential: { kind: "token", id: "t-narrow", expiresAt: null },
          session: null,
          grantVersion: 3,
        },
      });
    await ok(
      send(
        "POST",
        "/replication/deliver",
        await serviceSeal("replication", null),
        {
          stream: { kind: "account", id: AGENT },
          events: [
            {
              type: "account/grant",
              seq: 3,
              at: 3,
              accountId: AGENT,
              version: 3,
              grant: null,
              stopped: null,
            },
          ],
        },
      ),
    );
    const lead = await narrowed(AGENT, [A.person]);
    const listed = async (query: string): Promise<number | number[]> => {
      const res = await send("GET", "/agents/listing?" + query, lead);
      if (!res.ok) return res.status;
      return (await res.json<Listing.Page>()).agents.map((a) => a.accountId);
    };
    // Those it made, and those below it: its own, whatever its grant names.
    expect(await listed("sort=status&creator=" + String(AGENT))).toEqual([
      CHILD,
    ]);
    expect(await listed("sort=tree&below=" + String(AGENT))).toEqual([CHILD]);
    // The organization's team, or another agent's, is the people's to read: outside, as before.
    expect(await listed("sort=status")).toBe(404);
    expect(await listed("sort=status&creator=" + String(CHILD + 1))).toBe(404);
    expect(await listed("sort=tree&below=" + String(CHILD))).toBe(404);
  });
});
