// githost tokens a refused push held (the githost-credential-leaked consumer, src/credential/leaked-queue.ts):
// the holder's Account ends exactly the credentials the hashes name, once however often the message comes,
// and a hash that names nothing changes nothing.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { credentialHash } from "@githost/lib/claims-cache";
import type * as Inbound from "@githost/lib/inbound";
import { leakedOne } from "../../src/credential/leaked-queue.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makeWorld, rawToken, stubOf } from "./replay.ts";

async function verifies(as: FixtureAccount, token: string): Promise<number> {
  const r = await stubOf(as).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await r.body?.cancel();
  return r.status;
}

describe("githost-credential-leaked", () => {
  it("ends the token a hash names, once, and nothing for a hash that names none", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const token = await rawToken("admin", "personal", "admin");
    expect(await verifies("admin", token)).toBe(200);
    const nothing: Inbound.CredentialLeakedMessage = {
      kind: "credential-leaked",
      accountId: ACCOUNTS.admin,
      hashes: ["0".repeat(64)],
      where: "in a push to acme/atlas",
    };
    expect(await leakedOne(env, nothing)).toEqual({
      revoked: [],
      unknown: 1,
      computers: [],
    });
    expect(await verifies("admin", token)).toBe(200);
    const message: Inbound.CredentialLeakedMessage = {
      ...nothing,
      hashes: [await credentialHash(token)],
    };
    const first = await leakedOne(env, message);
    expect(first.revoked).toHaveLength(1);
    expect(await verifies("admin", token)).toBe(401);
    // At least once: the same message again ends nothing more.
    expect(await leakedOne(env, message)).toEqual({
      revoked: [],
      unknown: 1,
      computers: [],
    });
  });
});
