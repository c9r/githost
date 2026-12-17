// Leaked credentials end at the account they belong to (src/credential/leaked-ops.ts): a personal
// token and a web session found by their hashes end at once, the token's holder is told by notice,
// and a hash that names nothing live is only counted. Only a leaked claim for this account may ask.
import { credentialHash } from "@githost/lib/claims-cache";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_FIXTURES } from "../fixtures/credential.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";

async function leaked(
  claim: string,
  hashes: readonly string[],
): Promise<Response> {
  return await stubOf("person").fetch("https://auth/credential/leaked", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + claim,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ hashes, where: "pushed to acme/widgets" }),
  });
}

async function verifies(token: string): Promise<number> {
  const r = await stubOf("person").fetch("https://auth/verify", {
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

describe("POST /credential/leaked", () => {
  it("ends a personal token and a web session it names, and tells the holder", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const token = await rawToken("person", "personal", "person");
    const session = await rawToken("person", "session", "person");
    expect(await verifies(token)).toBe(200);
    const claim = await serviceSeal("repo", "leaked", {
      for: ACCOUNTS.person,
    });
    const r = await leaked(claim, [
      await credentialHash(token),
      await credentialHash(session),
      "f".repeat(64),
    ]);
    expect(r.status).toBe(200);
    expect(await r.json<unknown>()).toEqual({
      revoked: ["t-personal", "t-session"],
      unknown: 1,
    });
    expect(await verifies(token)).toBe(401);
    expect(await verifies(session)).toBe(401);
    // The holder hears it, by the token's name, never its text.
    const notices = await stubOf("person").fetch("https://auth/notices", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    const text = await notices.text();
    expect(text).toContain("was found pushed to acme/widgets");
    expect(text).not.toContain(token);
  });

  it("refuses a claim for another account, and any other purpose", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const token = await rawToken("person", "personal", "person");
    const hash = await credentialHash(token);
    for (const claim of [
      await serviceSeal("repo", "leaked", { for: ACCOUNTS.agent }),
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
    ]) {
      const r = await leaked(claim, [hash]);
      expect(r.status).toBe(403);
      await r.body?.cancel();
    }
    expect(await verifies(token)).toBe(200);
  });
});
