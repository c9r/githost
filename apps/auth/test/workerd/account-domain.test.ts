// Construction, beyond its fixtures (fixtures.test.ts): the fakes of repo's Domains show what it
// sent them, a retry finishes what a crash left, and an Account never made stays empty.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, matched, resetWorld, send } from "./replay.ts";
import type { Sent } from "./worker.ts";

async function sentTo(
  namespace: DurableObjectNamespace,
  name: string,
): Promise<Sent[]> {
  return await runInDurableObject(
    namespace.getByName(name),
    async (_instance, state) => (await state.storage.get<Sent[]>("sent")) ?? [],
  );
}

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
