// A stopped agent saves its work: the stop's own message says it may push to a new branch under
// ended/<login>/, and git charges each request it serves on a cached seal at auth's
// POST /service/rate/charge. That charge has to take a stopped agent's seal as the Account's own
// /rate/charge does, or git's push of the save is refused before repo can hold it to ended/*.
import { credentialHash } from "@githost/lib/claims-cache";
import type { Meter } from "@githost/lib/ratelimit";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
} from "./replay.ts";

const meter: Meter = {
  resource: "core",
  cost: 1,
  write: true,
  conditional: false,
};

/** git's charge for `credential`, on `seal`, as git sends it. */
async function charge(seal: string, credential: string): Promise<Response> {
  return await SELF.fetch("https://auth/service/rate/charge", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal("git", "rate", { on: seal })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      meter,
      credential: await credentialHash(credential),
    }),
  });
}

describe("git's charge for a stopped agent", () => {
  it("takes the seal, so the agent can push its save", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    const token = await rawToken("agent", "personal", "agent");
    const stopped = await principalSeal("agent", "full", false, null, {
      at: Date.now() - 1000,
      by: "mona",
    });
    const response = await charge(stopped, token);
    expect(response.status).toBe(200);
    expect(await response.json<unknown>()).toMatchObject({ refused: null });
  });

  it("still refuses one whose credential no longer stands, 401", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    const revoked = await rawToken("agent", "revoked", "agent");
    const stopped = await principalSeal("agent", "full", false, null, {
      at: Date.now() - 1000,
      by: "mona",
    });
    const response = await charge(stopped, revoked);
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });
});
