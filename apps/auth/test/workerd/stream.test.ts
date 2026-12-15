// The Account stream and an agent's grant, beyond their fixtures: what reaches the home Tenant (the
// fake records it), in order, and what the agent's next seal says.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  send,
  sentTo,
  stubOf,
} from "./replay.ts";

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

/** Set something on the owner's fake Tenant (worker.ts): a failing next delivery, or a stream's ack. */
async function onTenant(key: string, value: boolean | number): Promise<void> {
  await runInDurableObject(
    env.TenantDomain.getByName("t" + ACCOUNTS.person),
    async (_instance, state) => {
      await state.storage.put(key, value);
    },
  );
}

/** Make the agent's queued delivery due now, and run its alarm. */
async function runQueuedDelivery(): Promise<void> {
  await runInDurableObject(stubOf("agent"), (_instance, state) =>
    state.storage.sql
      .exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'stream/deliver' RETURNING messageId",
      )
      .toArray(),
  );
  await runDurableObjectAlarm(stubOf("agent"));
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
      // Its chain, which its home keeps: who may read the agent's pages there.
      { seq: 3, type: "account/chain", accountId: ACCOUNTS.agent },
    ]);
    expect(await heldEvents()).toBe(0);
  });

  it("delivers a narrowed grant before answering, and the agent's next seal carries its version", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    expect((await send(f)).status).toBe(200);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      seq: 4,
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

  it("answers 503 when the home doesn't take a narrowing, and the queued delivery finishes it", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    await onTenant("deliverFails", true);
    const { status, body } = await send(f);
    expect(status).toBe(503);
    expect(body).toMatchObject({ type: "grant-undelivered" });
    expect(await heldEvents()).toBe(1);
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      seq: 4,
      version: 1,
    });
  });

  it("catches up when the home asks to resend from past what it holds", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    await onTenant("deliverFails", true);
    expect((await send(f)).status).toBe(503);
    // Meanwhile another delivery got seq 4 through: the home answers resendFrom 5.
    await onTenant("ack:" + String(ACCOUNTS.agent), 4);
    await runQueuedDelivery();
    expect(await heldEvents()).toBe(0);
  });

  it("fails closed when the home asks for an event already pruned", async () => {
    const f = AGENTS_FIXTURES.narrowGrant;
    await makeWorld(f);
    // The home lost seq 2, which this account pruned when it was acked.
    await onTenant("ack:" + String(ACCOUNTS.agent), 1);
    const { status } = await send(f);
    expect(status).toBe(503);
    expect(await heldEvents()).toBe(1);
  });

  it("bumps an agent's grant version when its token is revoked or rotated, and delivers it", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    // An owner rotates its agent's fine-grained token; a full-access one is the agent's own to
    // rotate, or an administrator's (credential-ops.ts rotateToken).
    await rawToken("agent", "fine-grained", "agent");
    const asOwner = async (method: string, path: string) =>
      await stubOf("agent").fetch("https://auth" + path, {
        method,
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
      });
    expect(
      (await asOwner("POST", "/tokens/t-fine-grained/rotate")).status,
    ).toBe(201);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      type: "account/grant",
      version: 1,
    });
    const fresh = await runInDurableObject(
      stubOf("agent"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE revokedAt IS NULL AND kind = 'p'",
          )
          .one().tokenId,
    );
    expect((await asOwner("DELETE", "/tokens/" + fresh)).status).toBe(204);
    expect((await delivered(ACCOUNTS.agent)).at(-1)).toMatchObject({
      type: "account/grant",
      version: 2,
    });
  });
});
