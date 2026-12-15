// The Account stream and an agent's grant, beyond their fixtures: what reaches the home Tenant (the
// fake records it), in order, and what the agent's next seal says.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, rawToken, send, sentTo, stubOf } from "./replay.ts";

/** The events the owner's Tenant was delivered on `accountId`'s stream, in order. */
async function delivered(accountId: number): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + ACCOUNTS.person);
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const body = s.body;
      if (typeof body !== "object" || body === null) return [];
      const stream: unknown = Reflect.get(body, "stream");
      const events: unknown = Reflect.get(body, "events");
      if (
        typeof stream !== "object" ||
        stream === null ||
        Reflect.get(stream, "id") !== accountId ||
        !Array.isArray(events)
      )
        return [];
      const list: unknown[] = events;
      return list;
    });
}

async function heldEvents(): Promise<number> {
  return await runInDurableObject(
    stubOf("agent"),
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM StreamEvent")
        .one().n,
  );
}

describe("the Account stream", () => {
  it("delivers an agent's creation and its grant at version 0 to its owner's Tenant, then prunes them", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    const events = await delivered(ACCOUNTS.agent);
    expect(events).toMatchObject([
      {
        seq: 1,
        type: "account/created",
        accountId: ACCOUNTS.agent,
        kind: "Bot",
      },
      {
        seq: 2,
        type: "account/grant",
        accountId: ACCOUNTS.agent,
        version: 0,
        grant: { scopes: { contents: "read" }, repos: "all" },
      },
    ]);
    expect(await heldEvents()).toBe(0);
  });

  it("delivers a narrowed grant before answering, and the agent's next seal carries its version", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    expect((await send(f)).status).toBe(200);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      seq: 3,
      type: "account/grant",
      version: 1,
      grant: { repos: [7] },
    });

    const token = await rawToken("agent", "personal", "agent");
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const answer: unknown = await verified.json<unknown>();
    const seal: unknown =
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "seal")
        : undefined;
    if (typeof seal !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + seal },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ kind: "agent", grantVersion: 1 });
  });

  it("refuses a person's account a grant", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    const { status } = await send({ ...f, account: "person" });
    expect(status).toBe(404);
  });
});
