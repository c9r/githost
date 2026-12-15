// The tree aspect in workerd: a revoke ends an agent's credentials at once and its saga marks it in
// its owner's list; a restore brings it back with a new token, that agent only; a person revoked by
// an administrator takes their agents with them through the cascade, and the directory says so.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, stubOf } from "./replay.ts";

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const agentStub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

/** `method path` at `stub`, as `as` on a session seal. */
async function call(
  stub: ReturnType<typeof agentStub>,
  as: FixtureAccount,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stub.fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** The person makes an agent: its id and its first token. */
async function makeAgent(name: string): Promise<{ id: number; token: string }> {
  const made = await call(stubOf("person"), "person", "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    grant: null,
  });
  expect(made.status).toBe(201);
  const id = field(made.body, "agent", "accountId");
  const token = field(made.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** Whether `token` verifies at `id`'s Account. */
async function verifies(id: number, token: string): Promise<boolean> {
  const response = await agentStub(id).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await response.body?.cancel();
  return response.status === 200;
}

/** The owner's list row for `id`: its revoked mark. */
async function listed(id: number): Promise<number | null | undefined> {
  return await runInDurableObject(stubOf("person"), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ revokedAt: number | null }>(
        "SELECT revokedAt FROM OwnedAgent WHERE accountId = ?",
        id,
      )
      .toArray()[0];
    return row?.revokedAt;
  });
}

describe("revoking and restoring an agent", () => {
  it("ends its credentials at once, marks it in its owner's list, and a restore brings it back alone", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id, token } = await makeAgent("builder");
    expect(await verifies(id, token)).toBe(true);

    const revoked = await call(agentStub(id), "person", "POST", "/revoke");
    expect(revoked.status).toBe(200);
    expect(field(revoked.body, "accountId")).toBe(id);
    const revokedAt = field(revoked.body, "revokedAt");
    expect(typeof revokedAt).toBe("number");
    expect(await verifies(id, token)).toBe(false);

    // Again changes nothing: the same time.
    const again = await call(agentStub(id), "person", "POST", "/revoke");
    expect(field(again.body, "revokedAt")).toBe(revokedAt);

    // The saga tells the owner's list, which still lists it, revoked.
    expect(await listed(id)).toBeNull();
    await runDurableObjectAlarm(agentStub(id));
    expect(typeof (await listed(id))).toBe("number");
    const page = await call(stubOf("person"), "person", "GET", "/agents");
    const agents = field(page.body, "agents");
    const shown: unknown = Array.isArray(agents)
      ? agents.find((a) => field(a, "key", "accountId") === id)
      : undefined;
    expect(field(shown, "key", "revoked")).toBe(true);

    const restored = await call(agentStub(id), "person", "POST", "/restore");
    expect(restored.status).toBe(200);
    expect(field(restored.body, "agent", "login")).toBe("mona/builder");
    const fresh = field(restored.body, "token", "token");
    if (typeof fresh !== "string") throw new Error("no token");
    expect(await verifies(id, fresh)).toBe(true);
    // The old token stays ended.
    expect(await verifies(id, token)).toBe(false);
    await runDurableObjectAlarm(agentStub(id));
    expect(await listed(id)).toBeNull();

    // Restoring a live agent is a conflict.
    const twice = await call(agentStub(id), "person", "POST", "/restore");
    expect(twice.status).toBe(409);
  });

  it("refuses a stranger, and a restore of a person", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("builder");
    const stranger = await call(agentStub(id), "agent", "POST", "/revoke");
    expect(stranger.status).toBe(403);
    const person = await call(stubOf("person"), "admin", "POST", "/restore");
    expect(person.status).toBe(422);
  });
});

describe("revoking a person", () => {
  it("takes their agents with them, and the directory marks them", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const first = await makeAgent("one");
    const second = await makeAgent("two");

    const revoked = await call(stubOf("person"), "admin", "POST", "/revoke");
    expect(revoked.status).toBe(200);

    // The person's saga marks the directory and revokes each agent; each agent's own saga then
    // tells the person's list.
    await runDurableObjectAlarm(stubOf("person"));
    expect(await verifies(first.id, first.token)).toBe(false);
    expect(await verifies(second.id, second.token)).toBe(false);
    const row = await env.directory
      .prepare("SELECT revoked FROM accounts WHERE id = ?")
      .bind(ACCOUNTS.person)
      .first<{ revoked: number }>();
    expect(row?.revoked).toBe(1);

    // The cascade is done: GET /tree at the person shows none running.
    const state = await runInDurableObject(stubOf("person"), (_instance, s) =>
      s.storage.sql
        .exec<{ cascadeAt: number | null; reached: number }>(
          "SELECT cascadeAt, reached FROM TreeState WHERE id = 1",
        )
        .one(),
    );
    expect(state).toEqual({ cascadeAt: null, reached: 2 });
  });
});
