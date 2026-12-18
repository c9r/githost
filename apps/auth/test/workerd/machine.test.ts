// An agent run on a person's own machine, connected through githost's plugin with no runner
// (requirements §7): the agent itself begins its run there, idempotent on Claude Code's session id;
// nothing of its transcript is taken until the person has said its machine's transcripts go to
// githost; then the agent appends to its own run, which its owner reads and a stranger can't find.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  runnerSeal,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const PERSON = ACCOUNTS.person;
const MACHINE = {
  id: "0b5e2a4c-6f1d-4e8a-9c3b-7d2e1f0a9b8c",
  name: "Ada's laptop",
};
const NATIVE = "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f";

async function call(
  accountId: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId }),
  ).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const agent = (): Promise<string> => principalSeal("agent", "full");
const person = (): Promise<string> => principalSeal("person", "session");
const stranger = (): Promise<string> => principalSeal("stranger", "session");

async function begin(nativeId = NATIVE): Promise<{
  session: string;
  transcripts: string;
  again: boolean;
}> {
  const r = await call(AGENT, await agent(), "POST", "/session/machine", {
    nativeId,
    machine: MACHINE,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { session: string; transcripts: string; again: boolean };
}

async function append(
  session: string,
  start: number,
  text: string,
): Promise<unknown> {
  return (
    await call(
      AGENT,
      await agent(),
      "POST",
      "/transcripts/" + session + "?start=" + String(start),
      text,
    )
  ).body;
}

async function sessionOf(
  id: string,
  bearer: string,
): Promise<{ status: number; body: unknown }> {
  return await call(AGENT, bearer, "GET", "/session/" + id, null);
}

describe("an agent's session on a person's own machine", () => {
  it("counts an ended conversation resumed there as from when it began", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    const from = (session: string) =>
      runInDurableObject(
        env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
        (_i, state) =>
          SessionSql.selectFrom(state.storage.sql, {
            accountId: AGENT,
            id: session,
          }),
      );
    const began = await from(first.session);
    await new Promise((r) => setTimeout(r, 5));
    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      { session: first.session, how: "ended" },
    );
    expect(ended.status).toBeLessThan(300);
    const again = await begin();
    expect(again.session).not.toBe(first.session);
    expect(await from(again.session)).toBe(began);
  });

  it("keeps its transcript on the machine until the person says githost, then takes it for its chain alone", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    expect(first).toMatchObject({ transcripts: "unasked", again: false });

    // Nothing is taken before the person answers.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      refused: "not-chosen",
    });

    // Ready for the person, and for nobody else.
    const listed = await call(PERSON, await person(), "GET", "/machines", null);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      machines: [
        { machineId: MACHINE.id, name: MACHINE.name, answer: "unasked" },
      ],
    });
    expect(
      (await call(PERSON, await stranger(), "GET", "/machines", null)).status,
    ).toBe(404);
    expect(
      (
        await call(PERSON, await stranger(), "PUT", "/machines/" + MACHINE.id, {
          answer: "githost",
        })
      ).status,
    ).toBe(404);

    const answered = await call(
      PERSON,
      await person(),
      "PUT",
      "/machines/" + MACHINE.id,
      {
        answer: "githost",
      },
    );
    expect(answered.body).toMatchObject({ answer: "githost" });

    // The plugin asks again: the same conversation is the same run, and now it may go up.
    const again = await begin();
    expect(again).toEqual({
      session: first.session,
      transcripts: "githost",
      again: true,
    });
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      bytes: 8,
      final: false,
    });
    // By offset, as the runner's: a repeat says what githost has.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({ have: 8 });

    // Its owner reads it; a stranger finds no such session, and no transcript.
    const read = await call(
      AGENT,
      await person(),
      "GET",
      "/transcripts/" + first.session,
      null,
    );
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ text: '{"a":1}\n' });
    expect(
      (
        await call(
          AGENT,
          await stranger(),
          "GET",
          "/transcripts/" + first.session,
          null,
        )
      ).status,
    ).toBe(404);

    // The run says where it ran.
    const s = await sessionOf(first.session, await person());
    expect(s.body).toMatchObject({
      id: first.session,
      runner: "machine:" + MACHINE.id,
      state: "running",
      nativeId: NATIVE,
      startedBy: PERSON,
    });

    // Turned off, the next piece is refused, with nothing said to the plugin in between; what's
    // already up is still its owner's to read. Turned on again, it goes on from where it was.
    const answer = async (say: string): Promise<void> => {
      const r = await call(
        PERSON,
        await person(),
        "PUT",
        "/machines/" + MACHINE.id,
        { answer: say },
      );
      expect(r.status).toBe(200);
    };
    await answer("machine");
    expect(await append(first.session, 8, '{"b":2}\n')).toEqual({
      refused: "not-chosen",
    });
    const check = await call(
      AGENT,
      await agent(),
      "PUT",
      "/transcripts/" + first.session,
      {
        start: 8,
        length: 8,
      },
    );
    expect(check.body).toEqual({ refused: "not-chosen" });
    await answer("githost");
    expect(await append(first.session, 8, '{"b":2}\n')).toEqual({
      bytes: 16,
      final: false,
    });

    // No runner's seal appends to it.
    await storeRunner("person", false);
    const byRunner = await call(
      AGENT,
      await runnerSeal("r1", "person"),
      "POST",
      "/transcripts/" + first.session + "?start=16",
      "x\n",
    );
    expect(byRunner.body).toEqual({ refused: "no-session" });
  });

  it("sleeps when the plugin goes away, wakes on the same conversation, and a new conversation renews it", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await begin();
    const away = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: first.session,
        how: "away",
      },
    );
    expect(away.status).toBe(204);
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      { state: "asleep" },
    );

    expect(await begin()).toMatchObject({
      session: first.session,
      again: true,
    });
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      { state: "running" },
    );

    const next = await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d");
    expect(next.session).not.toBe(first.session);
    expect(next.again).toBe(false);
    expect((await sessionOf(first.session, await person())).body).toMatchObject(
      {
        state: "ended",
        endedWhy: "renewed",
      },
    );
    expect((await sessionOf(next.session, await person())).body).toMatchObject({
      renews: first.session,
    });

    // The first conversation waited on the machine, unasked: the person's yes opens it too, ended
    // as it is.
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      refused: "not-chosen",
    });
    await call(PERSON, await person(), "PUT", "/machines/" + MACHINE.id, {
      answer: "githost",
    });
    expect(await append(first.session, 0, '{"a":1}\n')).toEqual({
      bytes: 8,
      final: false,
    });
    expect(await begin("9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d")).toMatchObject({
      session: next.session,
      transcripts: "githost",
    });

    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      {
        session: next.session,
        how: "ended",
      },
    );
    expect(ended.status).toBe(204);
    expect((await sessionOf(next.session, await person())).body).toMatchObject({
      state: "ended",
    });
  });

  it("closed by its person, isn't counted among the agents something stopped", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { session } = await begin();
    const ended = await call(
      AGENT,
      await agent(),
      "POST",
      "/session/machine/end",
      { session, how: "ended" },
    );
    expect(ended.status).toBe(204);
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    );
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT stopped FROM SessionState WHERE accountId = ?", AGENT)
          .toArray(),
      ).toEqual([{ stopped: null }]);
    });
  });

  it("is what the agent's acts link to while it runs, on the token it already had, which keeps what it may do", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const token = await rawToken("agent", "personal", "agent");
    const sealed = async (): Promise<{ seal: string; session: unknown }> => {
      const r = await call(AGENT, token, "POST", "/verify", {
        aud: ["auth", "repo"],
        rid: "test",
        meter: null,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const { seal } = r.body as { seal: string };
      // v2.<base64url JSON>.<signature>
      const payload = (seal.split(".")[1] ?? "")
        .replace(/-/g, "+")
        .replace(/_/g, "/");
      const { sub } = JSON.parse(atob(payload)) as {
        sub: { session: unknown };
      };
      return { seal, session: sub.session };
    };
    expect((await sealed()).session).toBeNull();

    const run = await begin();
    const during = await sealed();
    expect(during.session).toBe(run.session);
    // It's named for the record: a lasting token isn't a session's, and loses nothing.
    expect(
      (await call(AGENT, during.seal, "GET", "/tokens", null)).status,
    ).toBe(200);

    await call(AGENT, await agent(), "POST", "/session/machine/end", {
      session: run.session,
      how: "away",
    });
    expect((await sealed()).session).toBeNull();
  });

  it("is only the agent's own to begin", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const byPerson = await call(
      AGENT,
      await person(),
      "POST",
      "/session/machine",
      {
        nativeId: NATIVE,
        machine: MACHINE,
      },
    );
    expect(byPerson.status).toBe(403);
  });
});
