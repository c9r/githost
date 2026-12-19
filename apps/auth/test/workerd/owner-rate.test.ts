// The bucket all of an owner's agents share, beside each agent's own (ratelimit-ops.ts): an agent
// leases from its owner's Account and spends the lease itself. Spent while the owner has room, it gets
// a fresh lease, never a refusal; once the owner's bucket is empty it may finish what it holds, and no
// more, refused as the owner's bucket with its numbers in the resource's place.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Rate from "@githost/lib/ratelimit";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as CapsSql from "../../src/caps/caps-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { RATELIMIT_FIXTURES } from "../fixtures/ratelimit.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";

/** The agent's personal token, by its hash, as a front holding its seal sends it; minted once. */
async function agentCredential(): Promise<string> {
  const raw = await rawToken("agent", "personal", null);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** One of the agent's graphql requests, costing `cost`, charged as a front does on its seal. */
async function charge(credential: string, cost: number): Promise<Rate.State> {
  const seal = await serviceSeal("api", "rate", {
    on: await principalSeal("agent", "session"),
  });
  const response = await stubOf("agent").fetch("https://auth/rate/charge", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      meter: { resource: "graphql", cost, write: false, conditional: false },
      credential,
    }),
  });
  expect(response.status).toBe(200);
  const state: Rate.State = await response.json();
  return state;
}

/** The owner's shared graphql bucket: how much its agents have leased. */
async function ownerUsed(): Promise<number> {
  return await runInDurableObject(stubOf("person"), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    // The owner's shared bucket is memory (ratelimit-memory.ts), never a row.
    return instance.context?.rate.buckets.get("owner:graphql")?.used ?? 0;
  });
}

/** Set the owner's shared bucket, as a site administrator's raise does. */
async function ownerCap(cap: number): Promise<void> {
  await runInDurableObject(stubOf("person"), (_i, state) => {
    CapsSql.insertChange(state.storage.sql, ACCOUNTS.person, {
      name: "requests",
      cap,
      byId: ACCOUNTS.admin,
      byLogin: "ada",
      reason: null,
      at: Date.now(),
    });
  });
}

describe("an owner's shared bucket", () => {
  it("leases what an agent uses, then as much again, and gives more once it's spent", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await agentCredential();
    for (const _ of [1, 2, 3])
      expect((await charge(credential, 100)).refused).toBeNull();
    // Two leases: 100 for the first request, and 200 for the second and as much again.
    expect(await ownerUsed()).toBe(300);
  });

  it("costs the owner only what was used, when an agent's object is evicted between requests", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await agentCredential();
    for (let i = 0; i < 20; i++) {
      expect((await charge(credential, 1)).refused).toBeNull();
      // Its object goes, and the lease in its memory with it, as after a few idle seconds.
      await runInDurableObject(stubOf("agent"), (_i, state) => {
        state.abort("evicted");
      }).catch(() => undefined);
    }
    expect(await ownerUsed()).toBe(20);
  });

  it("serves an agent's requests made at once, each one counted", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await agentCredential();
    const states = await Promise.all(
      Array.from({ length: 40 }, () => charge(credential, 1)),
    );
    expect(states.filter((s) => s.refused !== null)).toEqual([]);
    const used = await ownerUsed();
    expect(used).toBeGreaterThanOrEqual(40);
    expect(used).toBeLessThanOrEqual(400);
  });

  it("refuses, as the owner's bucket, once it's empty, after what's left of it is leased", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await agentCredential();
    await ownerCap(300);
    for (const _ of [1, 2, 3])
      expect((await charge(credential, 100)).refused).toBeNull();
    const refused = await charge(credential, 100);
    expect(refused.refused).toBe("owner");
    expect(refused.graphql).toMatchObject({ limit: 300, remaining: 0 });
    expect(refused.retryAfter).toBeGreaterThan(0);
    expect(await ownerUsed()).toBe(300);
  });

  it("lets an agent finish the lease it holds after its owner's bucket is emptied, and no more", async () => {
    await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
    const credential = await agentCredential();
    for (const _ of [1, 2])
      expect((await charge(credential, 100)).refused).toBeNull();
    // The owner's bucket is lowered to what's leased: the agent still holds 100 of it.
    await ownerCap(200);
    expect((await charge(credential, 100)).refused).toBeNull();
    expect((await charge(credential, 100)).refused).toBe("owner");
  });
});
