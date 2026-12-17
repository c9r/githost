// POST /service/accounts beyond its fixtures: an organization's Tenant is made with its creator as
// first owner, from a front acting `on` the person's seal as well as `for` them; and an
// administrator, and nobody else, creates a person.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import * as Account from "../../src/account/account.ts";
import { describe, expect, it } from "vitest";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, principalSeal, sentTo, serviceSeal } from "./replay.ts";

async function create(
  token: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch("https://auth/service/accounts", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function idOf(body: unknown): number {
  const id: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "accountId")
      : undefined;
  if (typeof id !== "number") throw new Error("no accountId");
  return id;
}

describe("creating an account", () => {
  it("makes an organization whose Tenant has its creator as first owner", async () => {
    await makeWorld(SERVICE_FIXTURES.createOrg);
    const on = await serviceSeal("web", "create", {
      on: await principalSeal("person", "full"),
    });
    const made = await create(on, {
      login: "octo-labs",
      type: "Organization",
      name: "Octo Labs",
    });
    expect(made.status).toBe(201);
    const id = idOf(made.body);
    const sent = await sentTo(env.TenantDomain, "t" + String(id));
    expect(sent[0]?.path).toBe("/");
    expect(sent[0]?.body).toMatchObject({
      tenantId: id,
      kind: "Organization",
      firstOwner: ACCOUNTS.person,
    });

    // Its Account answers as an organization; the login is now taken.
    const again = await create(on, {
      login: "Octo-Labs",
      type: "Organization",
      name: "",
    });
    expect(again.status).toBe(422);
  });

  it("makes a person only for an administrator", async () => {
    await makeWorld(SERVICE_FIXTURES.createOrg);
    const person = await serviceSeal("web", "create", { for: ACCOUNTS.person });
    expect(
      (await create(person, { login: "hubot2", type: "User", name: "" }))
        .status,
    ).toBe(403);
    const admin = await serviceSeal("web", "create", { for: ACCOUNTS.admin });
    const made = await create(admin, {
      login: "hubot2",
      type: "User",
      name: "Hubot",
    });
    expect(made.status).toBe(201);
    expect(
      (await sentTo(env.TenantDomain, "t" + String(idOf(made.body))))[0]?.body,
    ).toMatchObject({ kind: "User", firstOwner: null });
  });

  it("makes nothing on a fine-grained token, a person's or an administrator's", async () => {
    await makeWorld(SERVICE_FIXTURES.createOrg);
    const narrow = await serviceSeal("api", "create", {
      on: await principalSeal("person", "fine-grained"),
    });
    expect(
      (
        await create(narrow, {
          login: "octo-labs",
          type: "Organization",
          name: "",
        })
      ).status,
    ).toBe(403);
    const admin = await serviceSeal("api", "create", {
      on: await principalSeal("admin", "fine-grained"),
    });
    expect(
      (await create(admin, { login: "hubot2", type: "User", name: "" })).status,
    ).toBe(403);
  });

  it("makes an organization with no owner, and its bio, only for an administrator (a restore's)", async () => {
    await makeWorld(SERVICE_FIXTURES.createOrg);
    const body = {
      login: "restored-org",
      type: "Organization",
      name: "Restored",
      bio: "Back from a backup",
      ownerless: true,
    };
    const person = await serviceSeal("api", "create", { for: ACCOUNTS.person });
    expect((await create(person, body)).status).toBe(403);
    const admin = await serviceSeal("api", "create", { for: ACCOUNTS.admin });
    const made = await create(admin, body);
    expect(made.status).toBe(201);
    const id = idOf(made.body);
    expect(
      (await sentTo(env.TenantDomain, "t" + String(id)))[0]?.body,
    ).toMatchObject({
      tenantId: id,
      kind: "Organization",
      firstOwner: null,
      ownerless: true,
    });
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: id })),
      (_instance, state) => {
        expect(
          state.storage.sql
            .exec("SELECT bio FROM Account WHERE accountId = ?", id)
            .toArray(),
        ).toEqual([{ bio: "Back from a backup" }]);
      },
    );
    // Only an organization is ownerless; a bio has main's bound.
    for (const bad of [
      { login: "p2", type: "User", name: "", ownerless: true },
      { login: "o2", type: "Organization", name: "", bio: "x".repeat(161) },
      { login: "o3", type: "Organization", name: "", ownerless: "yes" },
    ])
      expect((await create(admin, bad)).status, JSON.stringify(bad)).toBe(422);
  });
});
