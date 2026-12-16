// The caps aspect beyond its fixtures: a site administrator signed in raises a cap for one account,
// kept with who raised it; the repository cap reaches the account's Tenant; and an organization
// past its creator's cap is refused in words that say an administrator can raise it.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Caps from "../../src/caps/caps.ts";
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

function viewOf(body: unknown): Caps.View {
  if (typeof body !== "object" || body === null || !("caps" in body))
    throw new Error("not a caps view: " + JSON.stringify(body));
  // The route answered 200 with its view; the test reads it as the type the client does.
  const view: Caps.View = JSON.parse(JSON.stringify(body));
  return view;
}

describe("a site administrator's raise", () => {
  it("sets one account's cap, kept with who raised it and why, and sets it back", async () => {
    await makeWorld(CAPS_FIXTURES.anAdministratorReadsAPersonSCaps);
    const raised = await putCaps({
      caps: { agents: 2_000, tokens: 900 },
      reason: "runs a program of agents",
    });
    expect(raised.status).toBe(200);
    const view = viewOf(raised.body);
    expect(view.caps.agents.cap).toBe(2_000);
    expect(view.caps.agents.default).toBe(500);
    expect(view.caps.agents.changed).toMatchObject({
      name: "agents",
      cap: 2_000,
      byId: ACCOUNTS.admin,
      byLogin: "ada",
      reason: "runs a program of agents",
    });
    expect(view.caps.tokens.cap).toBe(900);
    expect(view.caps.runners.changed).toBeNull();
    expect(view.changes).toHaveLength(2);

    const back = viewOf((await putCaps({ caps: { agents: null } })).body);
    expect(back.caps.agents.cap).toBe(500);
    expect(back.caps.agents.changed).toMatchObject({ cap: null, reason: null });
    // Every change is kept.
    expect(back.changes).toHaveLength(3);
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
        return Array.isArray(list) ? list : [];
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
