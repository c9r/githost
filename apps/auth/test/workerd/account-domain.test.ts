// Construction, beyond its fixtures (fixtures.test.ts): the fakes of repo's Domains show what it
// sent them, a retry finishes what a crash left, and an Account never made stays empty; and the
// schema's cost, once per wake.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:test";
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Account from "../../src/account/account.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, matched, resetWorld, send, sentTo } from "./replay.ts";

describe("construction", () => {
  it("makes an organization's Tenant with its first owner, then its Inbox, before its row", async () => {
    const f = ACCOUNT_FIXTURES.constructAnOrganizationWithItsFirstOwner;
    await makeWorld(f);
    expect((await send(f)).status).toBe(201);
    const [tenant] = await sentTo(env.TenantDomain, "t" + ACCOUNTS.org);
    expect(tenant?.body).toEqual({
      tenantId: ACCOUNTS.org,
      kind: "Organization",
      firstOwner: ACCOUNTS.person,
    });
    expect(tenant?.authorization).toMatch(/^Bearer v2\./);
    const [inbox] = await sentTo(env.InboxDomain, "i" + ACCOUNTS.org);
    expect(inbox?.method).toBe("POST");
  });

  it("gives an agent no Tenant of its own: its home is its owner's", async () => {
    const f = ACCOUNT_FIXTURES.constructAnAgentWithItsOwner;
    await makeWorld(f);
    expect((await send(f)).status).toBe(201);
    expect(await sentTo(env.TenantDomain, "t" + ACCOUNTS.agent)).toEqual([]);
  });

  it("finishes a construction whose Tenant was made before a crash", async () => {
    const f = ACCOUNT_FIXTURES.constructAPerson;
    await makeWorld(f);
    await env.TenantDomain.getByName("t" + ACCOUNTS.person).fetch(
      "https://tenant/",
      { method: "POST" },
    );
    expect((await send(f)).status).toBe(201);
  });

  it("refuses a body naming another account's id", async () => {
    const f = ACCOUNT_FIXTURES.constructAPerson;
    await makeWorld(f);
    const { status, body } = await send({
      ...f,
      account: "stranger",
    });
    expect(status).toBe(400);
    expect(matched(body, ["type"])).toEqual({ type: "wrong-account" });
  });

  it("serves and constructs an Account started without its name", async () => {
    const f = ACCOUNT_FIXTURES.constructAPerson;
    const id = env.AccountDomain.idFromName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    // Started by its id alone, it has no name, and calls by name after that find it as it is.
    const unnamed = () =>
      env.AccountDomain.get(env.AccountDomain.idFromString(id.toString()));
    await resetWorld();
    await runInDurableObject(unnamed(), (_instance, state) => {
      state.abort("started again without its name");
    }).catch(() => undefined);
    await runInDurableObject(unnamed(), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      expect(state.id.name).toBeUndefined();
      expect(instance.initContext()).toBeUndefined();
    });
    // Another account's body is still refused, and its own is taken.
    const other = await send({ ...f, account: "stranger" });
    expect(other.status).toBe(400);
    expect((await send(f)).status).toBe(201);
    await runInDurableObject(unnamed(), async (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      expect(state.id.name).toBeUndefined();
      instance.context = undefined;
      expect(instance.initContext()?.selfName).toBe(
        Account.objectName({ accountId: ACCOUNTS.person }),
      );
      await instance.alarm();
    });
  });

  it("writes nothing on an Account never made", async () => {
    await resetWorld();
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: 999 }),
    );
    expect((await stub.fetch("https://auth/")).status).toBe(404);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray(),
      ).toEqual([]);
    });
  });
});

/** Rows the statements `fn` runs cost, and those on the schema itself (summed once read). */
function metered(
  sql: SqlStorage,
  fn: () => void,
): { read: number; written: number; schemaRead: number } {
  const proto = Object.getPrototypeOf(sql) as {
    exec: (query: string, ...bindings: unknown[]) => unknown;
  };
  const exec = proto.exec;
  const seen: { query: string; rowsRead: number; rowsWritten: number }[] = [];
  const cursors: {
    query: string;
    cursor: { rowsRead: number; rowsWritten: number };
  }[] = [];
  proto.exec = function (this: unknown, query: string, ...bindings: unknown[]) {
    const cursor = exec.call(this, query, ...bindings) as {
      rowsRead: number;
      rowsWritten: number;
    };
    cursors.push({ query, cursor });
    return cursor;
  };
  try {
    fn();
  } finally {
    proto.exec = exec;
  }
  for (const { query, cursor } of cursors)
    seen.push({
      query,
      rowsRead: cursor.rowsRead,
      rowsWritten: cursor.rowsWritten,
    });
  const schema = seen.filter((s) =>
    /\b(_migrations|_schema|sqlite_master)\b/.test(s.query),
  );
  return {
    read: seen.reduce((n, s) => n + s.rowsRead, 0),
    written: seen.reduce((n, s) => n + s.rowsWritten, 0),
    schemaRead: schema.reduce((n, s) => n + s.rowsRead, 0),
  };
}

describe("the schema, once per wake (lib/migrate.ts Schema)", () => {
  it("reads one row at a wake and none a request after, writing nothing", async () => {
    const f = ACCOUNT_FIXTURES.constructAPerson;
    await makeWorld(f);
    expect((await send(f)).status).toBe(201);
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    await runInDurableObject(stub, (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const sql = state.storage.sql;
      instance.schema.forget();
      const wake = metered(sql, () => instance.initContext());
      const request = metered(sql, () => instance.initContext());
      console.log(
        `[floor-schema] Account: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
      );
      expect(wake.schemaRead).toBe(1);
      expect(wake.written).toBe(0);
      expect(request.schemaRead).toBe(0);
      // Its entity row, and nothing else.
      expect(request.read).toBeLessThanOrEqual(2);
      expect(request.written).toBe(0);
    });
  });
});
