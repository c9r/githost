// The caps aspect beyond its fixtures: a site administrator signed in raises a cap for one account,
// kept with who raised it; the repository cap reaches the account's Tenant; and an organization
// past its creator's cap is refused in words that say an administrator can raise it.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { CAPS_FIXTURES } from "../fixtures/caps.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";

async function putCaps(
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("person").fetch("https://auth/caps", {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + (await principalSeal("admin", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe("a site administrator's raise", () => {
  it("sets one account's cap, kept with who raised it and why, and sets it back", async () => {
    await makeWorld(CAPS_FIXTURES.anAdministratorReadsAPersonSCaps);
    const raised = await putCaps({
      caps: { agents: 2_000, tokens: 900 },
      reason: "runs a program of agents",
    });
    expect(raised.status).toBe(200);
    expect(raised.body).toMatchObject({
      caps: {
        agents: {
          cap: 2_000,
          default: 500,
          changed: {
            name: "agents",
            cap: 2_000,
            byId: ACCOUNTS.admin,
            byLogin: "ada",
            reason: "runs a program of agents",
          },
        },
        tokens: { cap: 900 },
        runners: { changed: null },
      },
    });
    expect(Reflect.get(Object(raised.body), "changes")).toHaveLength(2);

    const back = (await putCaps({ caps: { agents: null } })).body;
    expect(back).toMatchObject({
      caps: { agents: { cap: 500, changed: { cap: null, reason: null } } },
    });
    // Every change is kept.
    expect(Reflect.get(Object(back), "changes")).toHaveLength(3);
  });

  it("refuses a cap it doesn't know, or past its ceiling, naming it", async () => {
    await makeWorld(CAPS_FIXTURES.anAdministratorReadsAPersonSCaps);
    const unknown = await putCaps({ caps: { agent: 2_000 } });
    expect(unknown.status).toBe(422);
    expect(JSON.stringify(unknown.body)).toContain("caps has no agent");
    const past = await putCaps({ caps: { agents: 10_001 } });
    expect(past.status).toBe(422);
    expect(JSON.stringify(past.body)).toContain("from 1 to 10000");
  });

  it("sends the repository cap to the account's Tenant", async () => {
    await makeWorld(CAPS_FIXTURES.anAdministratorReadsAPersonSCaps);
    const raised = await putCaps({ caps: { repositories: 2_500 } });
    expect(raised.status).toBe(200);
    const sent = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person));
    const events = sent
      .filter((s) => s.path === "/replication/deliver")
      .flatMap((s) => {
        const list: unknown =
          typeof s.body === "object" && s.body !== null
            ? Reflect.get(s.body, "events")
            : undefined;
        const events: unknown[] = Array.isArray(list) ? list : [];
        return events;
      })
      .filter(
        (e: unknown) =>
          typeof e === "object" &&
          e !== null &&
          Reflect.get(e, "type") === "account/caps",
      );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      accountId: ACCOUNTS.person,
      repositories: 2_500,
    });
  });
});

describe("the organizations cap", () => {
  it("refuses one past its creator's cap, saying an administrator can raise it", async () => {
    await makeWorld(SERVICE_FIXTURES.createOrg);
    expect((await putCaps({ caps: { organizations: 1 } })).status).toBe(200);
    const on = await serviceSeal("web", "create", {
      on: await principalSeal("person", "full"),
    });
    const create = async (login: string) => {
      const response = await SELF.fetch("https://auth/service/accounts", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + on,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ login, type: "Organization", name: login }),
      });
      return { status: response.status, body: await response.json() };
    };
    expect((await create("first-org")).status).toBe(201);
    const second = await create("second-org");
    expect(second.status).toBe(422);
    expect(second.body).toMatchObject({
      type: "too_many_organizations",
      code: "instance_limit",
    });
    expect(JSON.stringify(second.body)).toContain(
      "ask a site administrator to raise the limit",
    );
  });
});
