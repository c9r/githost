// The owner's listing row in its Tenant (MECHANISMS.md §1, "Reading agents as a team"): kept from the
// agent's account stream (created, chain, run, spend, the stop on its grant, retired) and the Tenant's
// own statuses; read a page at a time by GET /agents/listing, one index range whose rows read follow
// the page and stay flat as the team grows, and by id for auth's lists (GET /agents/listing/rows).
// A spend tick writes the row alone; agents a Tenant held before the table are filled in from what
// it already had.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  SqlStorage,
  SqlStorageCursor,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as CreatorPath from "@githost/lib/creator-path";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as ListingFillOps from "../src/tenant/listing/listing-fill-ops.ts";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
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
              "changed_at, ready, stopped_at, stopped_by) VALUES (?, ?, '', 0, ?, ?, ?, ?, ?, ?)",
            id,
            "a" + String(id),
            path,
            parent ?? A.person,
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
          after: null,
          limit: 100,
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
    // The row (1), and for a change the page orders by, its changed-index entry out and in (2).
    expect(writes.spendTick).toBe(1);
    expect(writes.runTransition).toBeLessThanOrEqual(3);
    expect(writes.statusSet).toBeLessThanOrEqual(3);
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
        below: null,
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
  });
});
