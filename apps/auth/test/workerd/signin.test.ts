// The signin aspect's service routes past their fixtures: unlinking stops only at the last way in,
// an identity at a provider that's off is no way in, and an invitation is the administrators'.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, send, type AnyFixture } from "./replay.ts";

const { unlinkLast, identities, identityRestore, invite } = SERVICE_FIXTURES;

/** An error body's message. */
const messageOf = (body: unknown): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, "message")
    : undefined;

/** Links an identity to the world's person. */
async function link(
  provider: string,
  issuer: string,
  subject: string,
): Promise<void> {
  await env.signin
    .prepare(
      "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
        "VALUES (?, ?, ?, ?, NULL, 0) RETURNING 1",
    )
    .bind(provider, issuer, subject, ACCOUNTS.person)
    .all();
}

describe("unlinking an identity", () => {
  beforeEach(async () => {
    await makeWorld(unlinkLast);
    await link("github", "https://github.com", "583231");
  });

  it("unlinks one of two, then refuses the last", async () => {
    await link("github", "https://github.com", "1");
    const first = await send({
      ...unlinkLast,
      path: "/service/signin/identities/github/1",
    });
    expect(first.status).toBe(204);
    const last = await send(unlinkLast);
    expect({ status: last.status, message: messageOf(last.body) }).toEqual({
      status: 409,
      message: "This is the only way to sign in to this account",
    });
    const listed = await send(identities);
    expect(listed.body).toEqual({
      identities: [expect.objectContaining({ subject: "583231" })],
    });
  });

  it("doesn't count an identity at a provider that's off as a way in", async () => {
    await link("google", "https://accounts.google.com", "g-1");
    expect((await send(unlinkLast)).status).toBe(409);
    const off = await send({
      ...unlinkLast,
      path: "/service/signin/identities/google/g-1",
    });
    expect(off.status).toBe(204);
  });

  it("lists them on the person's own seal (web's claim), never on an agent's or a fine-grained token's", async () => {
    // `identities` is web's: a claim `on` the signed-in person's seal.
    const listed = await send(identities);
    expect(listed.status).toBe(200);
    const onAgent: AnyFixture = {
      ...identities,
      caller: { ...identities.caller, on: "agent" },
      status: 403,
    };
    await makeWorld(onAgent);
    const refused = await send(onAgent);
    expect([refused.status, messageOf(refused.body)]).toEqual([
      403,
      "Forbidden",
    ]);
    // api's claim `for` the person, having checked a full credential, still reads them.
    const forPerson: AnyFixture = {
      ...identities,
      caller: {
        kind: "service",
        iss: "api",
        purpose: "identities",
        for: "person",
      },
    };
    expect((await send(forPerson)).status).toBe(200);
  });

  it("unlinks only from a signed-in browser: api's claim, which a token reaches, is refused", async () => {
    await link("github", "https://github.com", "1");
    const viaApi: AnyFixture = {
      ...unlinkLast,
      path: "/service/signin/identities/github/1",
      caller: {
        kind: "service",
        iss: "api",
        purpose: "identities",
        for: "person",
      },
      status: 403,
    };
    expect((await send(viaApi)).status).toBe(403);
    const listed = await send(identities);
    expect(listed.body).toEqual({
      identities: expect.arrayContaining([
        expect.objectContaining({ subject: "1" }),
      ]) as unknown,
    });
  });

  it("answers 404 for an identity that isn't the person's", async () => {
    const missing = await send({
      ...unlinkLast,
      path: "/service/signin/identities/github/404",
    });
    expect(missing.status).toBe(404);
  });
});

describe("restoring an identity from a backup (B-21)", () => {
  /** Who the identity signs in as now, and its times. */
  async function stored(subject: string) {
    return await env.signin
      .prepare(
        "SELECT account_id, email, created_at, last_used_at FROM identities WHERE subject = ?",
      )
      .bind(subject)
      .first();
  }

  it("links it to the person as the backup has it, then answers already", async () => {
    await makeWorld(identityRestore);
    const made = await send(identityRestore);
    expect([made.status, made.body]).toEqual([
      201,
      { provider: "github", subject: "583231", status: "linked" },
    ]);
    expect(await stored("583231")).toEqual({
      account_id: ACCOUNTS.person,
      email: "mona@example.com",
      created_at: 1000,
      last_used_at: 2000,
    });
    const again = await send({ ...identityRestore, status: 200 });
    expect([again.status, again.body]).toEqual([
      200,
      { provider: "github", subject: "583231", status: "already" },
    ]);
  });

  it("is for site administrators only", async () => {
    const asPerson: AnyFixture = {
      ...identityRestore,
      caller: { ...identityRestore.caller, for: "person" },
    };
    await makeWorld(asPerson);
    const refused = await send({ ...asPerson, status: 403 });
    expect([refused.status, messageOf(refused.body)]).toEqual([
      403,
      "Must be a site administrator",
    ]);
    expect(await stored("583231")).toBeNull();
  });

  it("refuses another account's identity (409), no person (404), and a malformed one (422)", async () => {
    await makeWorld(identityRestore);
    await env.signin
      .prepare(
        "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
          "VALUES ('github', 'https://github.com', '583231', ?, NULL, 0) RETURNING 1",
      )
      .bind(ACCOUNTS.admin)
      .all();
    const other = await send({ ...identityRestore, status: 409 });
    expect([other.status, messageOf(other.body)]).toEqual([
      409,
      "That identity signs in as another account here",
    ]);
    // An organization isn't a person.
    const org = await send({
      ...identityRestore,
      path: "/service/signin/accounts/nobody-here/identities",
      status: 404,
    });
    expect(org.status).toBe(404);
    for (const body of [
      { ...identityRestore.body, provider: "myspace" },
      { ...identityRestore.body, subject: "" },
      { ...identityRestore.body, email: "nobody" },
      { ...identityRestore.body, createdAt: -5 },
    ])
      expect(
        (await send({ ...identityRestore, body, status: 422 })).status,
      ).toBe(422);
  });
});

describe("inviting", () => {
  it("refuses someone not an administrator", async () => {
    const asPerson: AnyFixture = {
      ...invite,
      caller: { ...invite.caller, on: "person" },
    };
    await makeWorld(asPerson);
    const refused = await send(asPerson);
    expect({
      status: refused.status,
      message: messageOf(refused.body),
    }).toEqual({
      status: 403,
      message: "Must be a site administrator",
    });
  });

  it("restores an invitation as a backup carries it (B-15)", async () => {
    await makeWorld(invite);
    const restored = {
      invitedBy: ACCOUNTS.person,
      createdAt: 1000,
      usedBy: ACCOUNTS.admin,
      usedAt: 2000,
    };
    const made = await send({
      ...invite,
      status: 201,
      body: { email: "Used@Example.com", restored },
    });
    expect({ status: made.status, body: made.body }).toEqual({
      status: 201,
      body: { email: "used@example.com", ...restored },
    });
    // Half a use, or an id that isn't one, is refused.
    for (const bad of [
      { ...restored, usedAt: null },
      { ...restored, invitedBy: -1 },
      { ...restored, createdAt: "yesterday" },
    ])
      expect(
        (
          await send({
            ...invite,
            body: { email: "x@example.com", restored: bad },
          })
        ).status,
      ).toBe(422);
  });

  it("refuses an address that isn't one", async () => {
    await makeWorld(invite);
    const bad = await send({ ...invite, body: { email: "hubot" } });
    expect(bad.status).toBe(422);
  });
});
