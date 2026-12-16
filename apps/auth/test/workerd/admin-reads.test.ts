// An administrator's reads on api's S(api, instance-export) acting `for` them, with no seal of theirs: what api
// sends for the instance's scheduled backup, which holds no credential (api's
// admin/instance-export.ts). GET /, /rate, /grant and /plan/usage take it when the id is a site
// administrator by their own Account's row (isSiteAdminReading), as a person's seal would be; for
// anyone else it's what a stranger gets; and no write takes it.
import { describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { construct, makeWorld, serviceSeal, stubOf } from "./replay.ts";

/** `method path` at `at`'s Account, on S(`iss`, `purpose`) acting for `as`. */
async function asAdminFor(
  at: FixtureAccount,
  as: FixtureAccount,
  method: string,
  path: string,
  {
    iss = "api",
    purpose = "instance-export",
    body,
  }: { iss?: "api" | "web"; purpose?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal(iss, purpose, { for: ACCOUNTS[as] })),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

describe("an administrator's reads on S(api, instance-export)", () => {
  it("reads a person's account, their caps and their plan for an administrator; for a stranger, the public view and 403", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("stranger")).status).toBe(201);
    const whole = await asAdminFor("person", "admin", "GET", "/");
    expect(whole.status).toBe(200);
    expect(whole.body).toMatchObject({
      accountId: ACCOUNTS.person,
      siteAdmin: false,
    });
    const rate = await asAdminFor("person", "admin", "GET", "/rate");
    expect(rate.status).toBe(200);
    expect(rate.body).toHaveProperty("caps");
    const usage = await asAdminFor("person", "admin", "GET", "/plan/usage");
    expect(usage.status).toBe(200);
    expect(usage.body).toMatchObject({ accountId: ACCOUNTS.person });

    // The claim is api's word that it acts for someone, never that they administer: for anyone
    // else, the profile as anyone sees it, and no caps or usage.
    const seen = await asAdminFor("person", "stranger", "GET", "/");
    expect(seen.status).toBe(200);
    expect(seen.body).toMatchObject({ accountId: ACCOUNTS.person });
    expect(
      (await asAdminFor("person", "stranger", "GET", "/rate")).status,
    ).toBe(403);
    expect(
      (await asAdminFor("person", "stranger", "GET", "/plan/usage")).status,
    ).toBe(403);
  });

  it("reads an agent's grant for an administrator, and refuses anyone else", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    expect((await construct("stranger")).status).toBe(201);
    const grant = await asAdminFor("agent", "admin", "GET", "/grant");
    expect(grant.status).toBe(200);
    expect(grant.body).toHaveProperty("version");
    expect(
      (await asAdminFor("agent", "stranger", "GET", "/grant")).status,
    ).toBe(403);
  });

  it("takes no other purpose: S(api, admin) acting for an administrator opens none of the four reads", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    const admin = { purpose: "admin" };
    expect(
      (await asAdminFor("agent", "admin", "GET", "/grant", admin)).status,
    ).toBe(403);
    expect(
      (await asAdminFor("person", "admin", "GET", "/rate", admin)).status,
    ).toBe(403);
    expect(
      (await asAdminFor("person", "admin", "GET", "/plan/usage", admin)).status,
    ).toBe(403);
  });

  it("is api's alone, and opens no write: S(web, instance-export) and S(api, instance-export) on PUT /rate, PUT /plan are refused", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect(
      (await asAdminFor("person", "admin", "GET", "/rate", { iss: "web" }))
        .status,
    ).toBe(403);
    expect(
      (
        await asAdminFor("person", "admin", "PUT", "/rate", {
          body: { caps: { core: 1 } },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await asAdminFor("person", "admin", "PUT", "/plan", {
          body: { plan: "team", source: "admin", reason: null },
        })
      ).status,
    ).toBe(403);
  });
});
