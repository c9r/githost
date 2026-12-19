// The tree aspect in workerd: a revoke ends an agent's credentials at once and its saga marks it in
// its owner's list; a restore brings it back with a new token, that agent only; a person revoked by
// an administrator takes their agents with them through the cascade, and the directory says so; a
// retirement frees the name, moves the children up and hands the repositories to the owner.
import * as AuditSql from "@githost/lib/audit-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  setTeams,
  stubOf,
} from "./replay.ts";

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

/** What `id`'s Account says to a refused `token`. */
async function refusal(id: number, token: string): Promise<unknown> {
  const response = await agentStub(id).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  expect(response.status).toBe(401);
  return await response.json();
}

/** `token` with one letter of its secret changed: the same form, and a token nobody holds. */
function nearMiss(token: string): string {
  const i = token.indexOf("_") + 1;
  return (
    token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1)
  );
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

    // The owner's list hears before the revoke answers, so a read straight after shows it revoked;
    // it still lists it.
    expect(typeof (await listed(id))).toBe("number");
    await runDurableObjectAlarm(agentStub(id));
    expect(typeof (await listed(id))).toBe("number");
    const page = await call(stubOf("person"), "person", "GET", "/agents");
    const agents = field(page.body, "agents");
    const shown: unknown = Array.isArray(agents)
      ? agents.find((a) => field(a, "key", "accountId") === id)
      : undefined;
    expect(field(shown, "key", "revoked")).toBe(true);
    // The directory's row too: the administrators' list says it's revoked.
    const agentRevoked = async (): Promise<number | undefined> =>
      (
        await env.directory
          .prepare("SELECT revoked FROM agents WHERE id = ?")
          .bind(id)
          .first<{ revoked: number }>()
      )?.revoked;
    expect(await agentRevoked()).toBe(1);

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
    expect(await agentRevoked()).toBe(0);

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

  it("is restored by its owner, never by its chain, which would undo the owner's revocation", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("helper");
    // The helper is the agent's: the agent is its creator, in its chain.
    await runInDurableObject(agentStub(id), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          ACCOUNTS.agent,
          JSON.stringify([ACCOUNTS.agent, ACCOUNTS.person]),
          id,
        )
        .toArray();
    });
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    const byChain = await call(agentStub(id), "agent", "POST", "/restore");
    expect(byChain.status).toBe(403);
    expect(field(byChain.body, "token")).toBeUndefined();
    // Nor by the owner's own fine-grained token: a restore hands back a full one.
    const narrow = await agentStub(id).fetch("https://auth/restore", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
      },
    });
    await narrow.body?.cancel();
    expect(narrow.status).toBe(403);
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
  });

  it("tells its home an empty grant while revoked, and its own again when restored", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("kept");
    // What the home Tenant was last told of the agent's grant: repo's canStill (an auto-merge's
    // enabler) judges from it, with no seal.
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
        .filter((sent) => sent.path === "/replication/deliver")
        .flatMap((sent) => {
          const events: unknown = field(sent.body, "events");
          return Array.isArray(events)
            ? events.map((e: unknown): unknown => e)
            : [];
        });
    const lastGrant = async (): Promise<unknown> =>
      (await told())
        .filter(
          (e) =>
            field(e, "type") === "account/grant" &&
            field(e, "accountId") === id,
        )
        .map((e) => field(e, "grant"))
        .at(-1);
    const before = await lastGrant();
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    expect(await lastGrant()).toEqual({
      scopes: {},
      repos: [],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    });
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
    expect(await lastGrant()).toEqual(before);
    // Retired, its home is told that too: an organization's agent leaves its members by it.
    const retired = async () =>
      (await told()).filter(
        (e) =>
          field(e, "type") === "account/retired" &&
          field(e, "accountId") === id,
      ).length;
    expect(await retired()).toBe(0);
    expect(
      (await call(agentStub(id), "person", "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    expect(await retired()).toBe(1);
  });

  it("is adopted by an org's owner when its creator left the org, and by no one else", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    // An agent the deployer made: its chain names the stranger above the deployer.
    const helperMade = await call(
      stubOf("org"),
      "stranger",
      "POST",
      "/agents",
      {
        name: "helper",
        displayName: null,
        budget: null,
        grant: null,
      },
    );
    const helper = field(helperMade.body, "agent", "accountId");
    if (typeof helper !== "number") throw new Error("no helper");
    await runInDurableObject(agentStub(helper), (_i, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          id,
          JSON.stringify([id, ACCOUNTS.stranger]),
          helper,
        )
        .toArray();
    });
    await runInDurableObject(agentStub(id), (_i, state) => {
      state.storage.sql
        .exec(
          "INSERT INTO TreeChild (childId, addedAt) VALUES (?, 0) RETURNING childId",
          helper,
        )
        .toArray();
    });
    // The stranger leaves the org; the agent they made is the org's to take back.
    await setMembers("org", ["person"], []);
    const adopt = (as: "person" | "stranger") =>
      call(agentStub(id), as, "PUT", "/creator", {
        creatorId: ACCOUNTS[as],
      });
    expect((await adopt("stranger")).status).toBe(403);
    // Not for someone else, and not on a fine-grained token.
    expect(
      (
        await call(agentStub(id), "person", "PUT", "/creator", {
          creatorId: ACCOUNTS.stranger,
        })
      ).status,
    ).toBe(422);
    const narrow = await agentStub(id).fetch("https://auth/creator", {
      method: "PUT",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ creatorId: ACCOUNTS.person }),
    });
    await narrow.body?.cancel();
    expect(narrow.status).toBe(403);
    const adopted = await adopt("person");
    expect(adopted.status).toBe(200);
    expect(adopted.body).toEqual({
      accountId: id,
      creatorId: ACCOUNTS.person,
      chain: [ACCOUNTS.person],
    });
    const children = async (who: "person" | "stranger") =>
      runInDurableObject(stubOf(who), (_i, state) =>
        state.storage.sql
          .exec<{ childId: number }>("SELECT childId FROM TreeChild")
          .toArray()
          .map((r) => r.childId),
      );
    expect(await children("person")).toContain(id);
    // The directory says who it answers to now, before its queue has run.
    const listed = await env.directory
      .prepare("SELECT maker_id FROM agents WHERE id = ?")
      .bind(id)
      .first<{ maker_id: number }>();
    expect(listed?.maker_id).toBe(ACCOUNTS.person);
    // Its own agents' chains follow, from its queue: the stranger is in none of them now.
    await settle(id);
    const helperTree = await call(agentStub(helper), "person", "GET", "/tree");
    expect(field(helperTree.body, "chain")).toEqual([id, ACCOUNTS.person]);
    expect(await children("stranger")).not.toContain(id);
    // A revoke cascading from the old creator no longer reaches it.
    const cascade = await agentStub(id).fetch("https://auth/revoke", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "cascade", { for: ACCOUNTS.stranger })),
      },
    });
    await cascade.body?.cancel();
    expect(cascade.status).toBe(403);
    // Retired, it's adopted by no one.
    expect(
      (await call(agentStub(id), "person", "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    expect((await adopt("person")).status).toBe(409);
  });

  it("is read by its adopter from the adoption on: its transcripts, briefs and goals; its maker is told, and reads no more", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const session = async (
      name: string,
      by: "person" | "stranger",
      resumes: string | null = null,
    ) => {
      await runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.insert(
          state.storage.sql,
          {
            accountId: id,
            id: name,
            runner: "r1",
            runnerOwnerId: ACCOUNTS.org,
            startedBy: ACCOUNTS[by],
            goal: null,
            message: "brief of " + name,
            renews: null,
            resumes,
            metered: false,
          },
          Date.now(),
        );
      });
      // The next thing that happens is later, and never in the same millisecond.
      await new Promise((r) => setTimeout(r, 5));
    };
    const adopt = async (as: "person" | "stranger") => {
      const adopted = await call(agentStub(id), as, "PUT", "/creator", {
        creatorId: ACCOUNTS[as],
      });
      expect(adopted.status).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
    };
    const goal = async (as: "person" | "stranger", body: string) => {
      const set = await call(agentStub(id), as, "PUT", "/goal", {
        goal: { sentence: "Ship it", body, issue: null },
      });
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
    };
    const reads = async (as: "person" | "stranger", name: string) =>
      await call(agentStub(id), as, "GET", `/transcripts/${name}?from=0`);
    const bodies = async (as: "person" | "stranger") => {
      const { body } = await call(
        agentStub(id),
        as,
        "GET",
        "/goal/history?limit=10",
      );
      const acts = field(body, "acts");
      return Array.isArray(acts)
        ? acts.map((a: unknown) => field(a, "goal", "body"))
        : body;
    };

    await goal("stranger", "the maker's brief");
    await session("before", "stranger");
    expect((await reads("stranger", "before")).status).toBe(200);
    expect((await reads("person", "before")).status).toBe(404);

    await adopt("person");
    const earlier = await reads("person", "before");
    const none = await reads("person", "nosuch");
    expect(earlier).toEqual(none);
    expect(earlier.status).toBe(404);
    expect(
      (await call(agentStub(id), "person", "GET", "/session")).body,
    ).toEqual(expect.objectContaining({ id: "before", message: null }));
    expect(await bodies("person")).toEqual([null]);

    await goal("person", "the adopter's brief");
    const end = (name: string) =>
      runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.move(
          state.storage.sql,
          { accountId: id, id: name },
          "ended",
          Date.now(),
          {},
        );
      });
    await end("before");
    // A session that goes on with the conversation from before may hold it, or a summary of it: its
    // adopter doesn't read it, nor one that goes on with that. One that started afresh after all, they do.
    const answer = (name: string, why: string) =>
      runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.setResumed(
          state.storage.sql,
          { accountId: id, id: name },
          why,
        );
      });
    await session("resumed", "person", "before");
    expect((await reads("person", "resumed")).status).toBe(404);
    // Its first answer stands, whatever a later running move says.
    for (const why of [
      "resumed",
      "resumed outside githost",
      "fresh: its folder was reclaimed",
    ]) {
      await answer("resumed", why);
      expect((await reads("person", "resumed")).status, why).toBe(404);
    }
    await end("resumed");
    await session("again", "person", "resumed");
    expect((await reads("person", "again")).status).toBe(404);
    await answer("again", "fresh: its folder was reclaimed");
    expect((await reads("person", "again")).status).toBe(200);
    await end("again");
    await session("after", "person");
    expect((await reads("person", "after")).status).toBe(200);
    expect(await bodies("person")).toEqual(["the adopter's brief", null]);
    // Its maker owns the organization still, and reads its transcripts no more: not the ones from
    // before either. The brief they wrote stays theirs.
    expect((await reads("stranger", "before")).status).toBe(404);
    expect((await reads("stranger", "after")).status).toBe(404);
    expect(await bodies("stranger")).toEqual([null, "the maker's brief"]);

    // On the agent's record, by whoever adopted it.
    const moves = await runInDurableObject(agentStub(id), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "creator"),
    );
    expect(moves.map((e) => [e.by?.id, e.before, e.after])).toEqual([
      [
        ACCOUNTS.person,
        { creator: ACCOUNTS.stranger },
        { creator: ACCOUNTS.person },
      ],
    ]);
    await settle(id, 16);
    const told = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger))
    )
      .map((s) => s.body)
      .filter((b) => field(b, "subject", "type") === "AccountNotice");
    expect(told).toEqual([
      expect.objectContaining({
        subject: {
          type: "AccountNotice",
          title:
            "mona adopted octo-org/deployer: it answers to them now, and you can't read its transcripts anymore. Your own messages with it are still yours to read",
          url: "/agents/octo-org/deployer",
        },
      }),
    ]);

    // Adopted back, they read from then on, as anyone would.
    await adopt("stranger");
    expect((await reads("stranger", "before")).status).toBe(404);
    expect((await reads("stranger", "after")).status).toBe(404);
  });

  it("doesn't name an org's agent after one of its teams", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    await setTeams("org", ["reviewers"]);
    const body = (name: string) => ({
      name,
      displayName: null,
      budget: null,
      grant: null,
    });
    const team = await call(
      stubOf("org"),
      "person",
      "POST",
      "/agents",
      body("reviewers"),
    );
    expect(team.status).toBe(422);
    expect(field(team.body, "type")).toBe("already_exists");
    expect(
      (await call(stubOf("org"), "person", "POST", "/agents", body("deployer")))
        .status,
    ).toBe(201);
  });

  it("an administrator's revoke is undone only by an administrator, and an owner's restore after it is outranked", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("kept");
    expect((await call(agentStub(id), "admin", "POST", "/revoke")).status).toBe(
      200,
    );
    // The owner revoking it again doesn't lower the rank.
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    const byOwner = await call(agentStub(id), "person", "POST", "/restore");
    expect(byOwner.status).toBe(403);
    expect(field(byOwner.body, "type")).toBe("outranked");
    expect(
      (await call(agentStub(id), "admin", "POST", "/restore")).status,
    ).toBe(200);
    // Restored, the rank is gone: the owner's own revoke is the owner's to undo.
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
  });

  it("is neither revoked nor retired on a fine-grained token, its owner's or an administrator's", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id, token } = await makeAgent("kept");
    for (const as of ["person", "admin"] as const)
      for (const [path, body] of [
        ["/revoke", null],
        ["/retire", { reason: null }],
      ] as const) {
        const r = await agentStub(id).fetch("https://auth" + path, {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " + (await principalSeal(as, "fine-grained")),
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        });
        await r.body?.cancel();
        expect(r.status, as + " " + path).toBe(403);
      }
    expect(await verifies(id, token)).toBe(true);
  });

  it("is never made on a fine-grained token, whose holder would get a full one", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const made = await stubOf("person").fetch("https://auth/agents", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "minted",
        displayName: null,
        budget: null,
        grant: null,
      }),
    });
    await made.body?.cancel();
    expect(made.status).toBe(403);
  });
});

describe("a token of an agent that ended", () => {
  const BAD = { type: "bad_credentials", message: "Bad credentials" };

  it("is told the agent was revoked, and when, the same for one below it; a near miss isn't", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    expect(await refusal(one.id, nearMiss(one.token))).toEqual(BAD);

    await call(agentStub(one.id), "person", "POST", "/revoke");
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-revoked");
    expect(field(ended, "message")).toMatch(
      /^This agent was revoked at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
    );
    expect(await refusal(one.id, nearMiss(one.token))).toEqual(BAD);

    // Restored, with a new token: the old one is a dead token of a live agent.
    await call(agentStub(one.id), "person", "POST", "/restore");
    expect(await refusal(one.id, one.token)).toEqual(BAD);
  });

  it("is told by an account above it being revoked in the same words, naming nobody", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    await call(stubOf("person"), "admin", "POST", "/revoke");
    await runDurableObjectAlarm(stubOf("person"));
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-revoked");
    expect(field(ended, "message")).toMatch(
      /^This agent was revoked at [\dT:-]+Z$/,
    );
  });

  it("is told the agent was retired", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    const retired = await call(agentStub(one.id), "person", "POST", "/retire", {
      reason: null,
    });
    expect(retired.status).toBe(202);
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-retired");
    expect(field(ended, "message")).toMatch(
      /^This agent was retired at [\dT:-]+Z$/,
    );
  });

  it("is information to its creator when it left them nothing", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    await call(agentStub(one.id), "person", "POST", "/retire", {
      reason: null,
    });
    const told = async () =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .map((sent) => JSON.stringify(sent.body))
        .filter((body) => body.includes("was retired"));
    for (let i = 0; i < 10 && (await told()).length === 0; i++)
      await runDurableObjectAlarm(agentStub(one.id));
    expect(await told()).toHaveLength(1);
    expect((await told())[0]).toContain('"title":"mona/one was retired"');
    expect((await told())[0]).toContain('"reason":"state_change"');
    expect((await told())[0]).toContain('"url":"/agents/mona/one"');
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

/** Run `id`'s alarms until its saga owes nothing (or `max` runs). */
async function settle(id: number, max = 8): Promise<void> {
  for (let i = 0; i < max; i++) {
    const ran = await runDurableObjectAlarm(agentStub(id));
    if (!ran) return;
  }
}

describe("retiring an agent", () => {
  it("frees its name, moves its children up and hands its repositories to its owner", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    const helper = await makeAgent("helper");
    const person = ACCOUNTS.person;

    // The helper was the lead's: its tree row says so, and the lead records it.
    await runInDurableObject(agentStub(helper.id), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          lead.id,
          JSON.stringify([lead.id, person]),
          helper.id,
        )
        .toArray();
    });
    await runInDurableObject(agentStub(lead.id), (_instance, state) => {
      state.storage.sql
        .exec(
          "INSERT INTO TreeChild (childId, addedAt) VALUES (?, 1) RETURNING childId",
          helper.id,
        )
        .toArray();
    });
    // Two repositories are the lead's in the person's Tenant, and one is the person's own.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(person)),
      async (_instance, state) => {
        await state.storage.put("repos", [
          { repoId: 11, ownerId: lead.id },
          { repoId: 12, ownerId: person },
          { repoId: 13, ownerId: lead.id },
        ]);
      },
    );

    // It's involved in three items in two repositories; it has two left to hand back in 21.
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(lead.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [
          { repoId: 21, key: "1" },
          { repoId: 22, key: "4" },
          { repoId: 21, key: "2" },
        ]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r21"),
      async (_instance, state) => {
        await state.storage.put("work", 2);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r22"),
      async (_instance, state) => {
        await state.storage.put("unreached", true);
      },
    );
    // A stranger is refused; the owner retires it, at once for its credentials.
    expect(
      (await call(agentStub(lead.id), "agent", "POST", "/retire", {})).status,
    ).toBe(403);
    const retired = await call(
      agentStub(lead.id),
      "person",
      "POST",
      "/retire",
      {
        reason: null,
      },
    );
    expect(retired.status).toBe(202);
    expect(await verifies(lead.id, lead.token)).toBe(false);
    // A retired agent isn't restored.
    expect(
      (await call(agentStub(lead.id), "person", "POST", "/restore")).status,
    ).toBe(422);

    await settle(lead.id);
    await settle(helper.id);

    // The owner's list and the directory mark it retired, and the name is never given again.
    const row = await runInDurableObject(stubOf("person"), (_instance, state) =>
      state.storage.sql
        .exec<{ retiredAt: number | null }>(
          "SELECT retiredAt FROM OwnedAgent WHERE accountId = ?",
          lead.id,
        )
        .one(),
    );
    expect(typeof row.retiredAt).toBe("number");
    const dir = await env.directory
      .prepare("SELECT retired_at FROM agents WHERE id = ?")
      .bind(lead.id)
      .first<{ retired_at: number | null }>();
    expect(typeof dir?.retired_at).toBe("number");
    const again = await call(stubOf("person"), "person", "POST", "/agents", {
      name: "lead",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(again.status).toBe(422);
    expect(field(again.body, "type")).toBe("already_exists");

    // The helper moved up to the person, who records it.
    const tree = await call(agentStub(helper.id), "person", "GET", "/tree");
    expect(field(tree.body, "creatorId")).toBe(person);
    expect(field(tree.body, "chain")).toEqual([person]);
    // Its home was told the new chain on its stream (account/chain): who may read its pages there.
    const chains = (await sentTo(env.TenantDomain, "t" + String(person)))
      .filter((sent) => sent.path === "/replication/deliver")
      .flatMap((sent) => {
        const events: unknown = field(sent.body, "events");
        return Array.isArray(events)
          ? events.map((e: unknown): unknown => e)
          : [];
      })
      .filter(
        (e) =>
          field(e, "type") === "account/chain" &&
          field(e, "accountId") === helper.id,
      )
      .map((e) => field(e, "chain"));
    expect(chains.at(-1)).toEqual([person]);
    const recorded = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec("SELECT childId FROM TreeChild WHERE childId = ?", helper.id)
        .toArray(),
    );
    expect(recorded.length).toBe(1);

    // The lead's two repositories went to the person, each once, as a retirement; the person's own
    // wasn't touched.
    for (const repoId of [11, 13]) {
      const transfers = (await sentTo(env.RepoDomain, "r" + String(repoId)))
        .filter((t) => t.path === "/transfer")
        .map((t) => t.body);
      expect(transfers.length).toBeGreaterThan(0);
      expect(transfers[0]).toMatchObject({
        from: lead.id,
        to: person,
        toTenant: person,
        reason: "retire",
      });
    }
    expect(await sentTo(env.RepoDomain, "r12")).toEqual([]);

    // Then its work went to the person, naming the lead as where it came from: the page's
    // repositories visited again until none had more.
    const visits = async (repoId: number) =>
      (await sentTo(env.RepoDomain, "r" + String(repoId)))
        .filter((t) => t.path === "/hand-back")
        .map((t) => t.body);
    const handBack = {
      agentId: lead.id,
      ownerId: person,
      to: { accountId: person, ownerId: null, chain: [] },
    };
    expect(await visits(21)).toEqual([handBack, handBack]);
    expect(await visits(22)).toEqual([handBack, handBack]);

    // And the person heard once what came to them, and what couldn't.
    const told = (await sentTo(env.InboxDomain, "i" + String(person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      "mona/lead was retired: 2 open items were handed to you; 1 item in a " +
        "repository you can't reach was left unassigned; 1 agent it made reports to you now",
    );
    // Ready for them, opening the work.
    expect(told[0]).toContain('"reason":"account"');
    expect(told[0]).toContain('"url":"/search?type=issues&q=is%3Aopen"');

    // The hand-back is done: GET /tree shows nothing running.
    const after = await call(agentStub(lead.id), "person", "GET", "/tree");
    expect(field(after.body, "cascade")).toBeNull();
    // It says it's retired, when and by whom, and that it had no budget to give back.
    const gone = field(after.body, "retired");
    expect(typeof field(gone, "at")).toBe("number");
    expect(typeof field(gone, "by")).toBe("string");
    expect(field(gone, "returned")).toBeNull();
    // A retired agent's reads still answer: its budget and ledger, its sessions and its tree.
    for (const path of ["/budget", "/session/list", "/tree"])
      expect(
        (await call(agentStub(lead.id), "person", "GET", path)).status,
        path,
      ).toBe(200);
  });

  it("backs off a hand-back that keeps failing, and passes over its repository in the end", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(lead.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [{ repoId: 31, key: "1" }]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r31"),
      async (_instance, state) => {
        await state.storage.put("failing", true);
      },
    );
    const retired = await call(
      agentStub(lead.id),
      "person",
      "POST",
      "/retire",
      {
        reason: null,
      },
    );
    expect(retired.status).toBe(202);
    await settle(lead.id);
    const state = () =>
      runInDurableObject(agentStub(lead.id), (_instance, s) => ({
        tree: TreeSql.selectState(s.storage.sql),
        due: s.storage.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'tree/step'",
          )
          .toArray()
          .map((r) => r.scheduled),
      }));
    // It failed, and its next try waits: never at once, which ran it about once a second live.
    const failed = await state();
    expect(failed.tree.workPending).toBe(true);
    expect(failed.tree.attempt).toBeGreaterThan(0);
    expect(failed.due).toHaveLength(1);
    expect(failed.due[0]).toBeGreaterThan(Date.now());
    const tries = (await sentTo(env.RepoDomain, "r31")).filter(
      (t) => t.path === "/hand-back",
    ).length;
    expect(tries).toBe(failed.tree.attempt);
    // After enough failed steps in a row, the next passes the repository over and the retirement
    // settles.
    await runInDurableObject(agentStub(lead.id), (_instance, s) => {
      s.storage.sql
        .exec("UPDATE TreeState SET attempt = 12 WHERE id = 1 RETURNING id")
        .toArray();
      s.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'tree/step' RETURNING messageId",
        )
        .toArray();
    });
    await settle(lead.id);
    const settled = await state();
    expect(settled.tree.workPending).toBe(false);
    expect(settled.due).toEqual([]);
  });

  it("moves up a child that joins while a page of its children is being moved, whatever its id", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    // The interleaving, built in the order the step's awaits allow it: the page reads its children
    // (ids 105 and 110), and while it awaits their moves a child that keeps its own lower id (107)
    // joins the retired account and rewinds the cursor. The page's own write must keep that.
    await runInDurableObject(agentStub(lead.id), (_instance, state) => {
      const sql = state.storage.sql;
      TreeSql.insertChild(sql, 105, 1);
      TreeSql.insertChild(sql, 110, 1);
      TreeSql.startRetire(sql);
      const page = TreeSql.selectState(sql);
      expect(TreeSql.pageChildren(sql, page.retireAfter, 10)).toEqual([
        105, 110,
      ]);

      TreeSql.insertChild(sql, 107, 2);
      TreeSql.rewindRetire(sql, 107);

      TreeSql.advanceRetireChildren(sql, {
        after: 110,
        gen: page.retireGen,
        moved: 2,
      });
      const after = TreeSql.selectState(sql);
      expect(after.retirePhase).toBe("children");
      expect(TreeSql.pageChildren(sql, after.retireAfter, 10)).toContain(107);
    });
  });
});

describe("an organization's agent", () => {
  it("is revoked, restored and retired by an owner of the organization, and no other member", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");

    // The stranger isn't an owner yet: refused.
    expect(
      (await call(agentStub(id), "stranger", "POST", "/revoke")).status,
    ).toBe(403);
    // Once the organization's Tenant says they own it, they may.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        const owners = (await state.storage.get<number[]>("owners")) ?? [];
        await state.storage.put("owners", [...owners, ACCOUNTS.stranger]);
      },
    );
    expect(
      (await call(agentStub(id), "stranger", "POST", "/revoke")).status,
    ).toBe(200);
    expect(
      (await call(agentStub(id), "stranger", "POST", "/restore")).status,
    ).toBe(200);
    expect(
      (
        await call(agentStub(id), "stranger", "POST", "/retire", {
          reason: null,
        })
      ).status,
    ).toBe(202);
  });

  it("answers its creator only while they're still a member of the organization", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const org = env.TenantDomain.getByName("t" + String(ACCOUNTS.org));
    const membership = async (owners: number[], members: number[]) =>
      await runInDurableObject(org, async (_instance, state) => {
        await state.storage.put("owners", owners);
        await state.storage.put("members", members);
      });

    // A member who made it, no longer an owner: their chain still answers.
    await membership([], [ACCOUNTS.person]);
    expect((await call(agentStub(id), "person", "GET", "/budget")).status).toBe(
      200,
    );
    expect(
      field(
        (await call(agentStub(id), "person", "GET", "/tree")).body,
        "grant",
      ),
    ).not.toBeUndefined();

    // Removed from the organization: nothing over it, read or write.
    await membership([], []);
    expect((await call(agentStub(id), "person", "GET", "/budget")).status).toBe(
      403,
    );
    // Nor through a connector acting for them, which carries their id.
    const connector = await agentStub(id).fetch("https://auth/budget", {
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "session", true)),
      },
    });
    await connector.body?.cancel();
    expect(connector.status).toBe(403);
    expect(
      field(
        (await call(agentStub(id), "person", "GET", "/tree")).body,
        "grant",
      ),
    ).toBeUndefined();
    expect(
      (
        await call(agentStub(id), "person", "POST", "/retire", {
          reason: null,
        })
      ).status,
    ).toBe(403);
  });
});

describe("an organization's agents, by creator", () => {
  it("are listed to the organization's members, and to the member who made them by creator", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);

    const own = await call(
      stubOf("org"),
      "person",
      "GET",
      "/agents?creator=" + String(ACCOUNTS.person),
    );
    expect(own.status).toBe(200);
    expect(field(own.body, "total")).toBe(1);
    const agents = field(own.body, "agents");
    expect(Array.isArray(agents) ? agents.length : 0).toBe(1);

    // A member reads the whole list; someone who isn't one reads neither it nor a creator's.
    expect((await call(stubOf("org"), "person", "GET", "/agents")).status).toBe(
      200,
    );
    expect(
      (await call(stubOf("org"), "stranger", "GET", "/agents")).status,
    ).toBe(403);
    expect(
      (
        await call(
          stubOf("org"),
          "stranger",
          "GET",
          "/agents?creator=" + String(ACCOUNTS.person),
        )
      ).status,
    ).toBe(403);
  });
});

describe("an organization's agent's tokens", () => {
  it("covers with no grant what Repo gives it: read, so it makes and starts nothing", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "reader",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const read = await call(agentStub(id), "person", "GET", "/grant");
    expect(read.status).toBe(200);
    expect([field(read.body, "grant"), field(read.body, "covers")]).toEqual([
      null,
      {
        scopes: { metadata: "read", contents: "read" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
    ]);
    // A person's agent with none keeps none: the person's role limits it.
    const own = await call(stubOf("person"), "person", "POST", "/agents", {
      name: "helper",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(own.status).toBe(201);
    const ownId = field(own.body, "agent", "accountId");
    if (typeof ownId !== "number") throw new Error("no agent");
    const ownRead = await call(agentStub(ownId), "person", "GET", "/grant");
    expect(field(ownRead.body, "covers")).toBeNull();
  });

  it("are an owner of the organization's to list, make and revoke, and no other member's", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");

    const listed = await call(agentStub(id), "person", "GET", "/tokens");
    expect(listed.status).toBe(200);
    // An owner makes the agent fine-grained tokens, never a full-access one (as main).
    const full = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "ci",
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(full.status).toBe(403);
    const token = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "ci",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(token.status).toBe(201);
    // An agent's token may last until it's revoked, as main's did; its first one does.
    const lasting = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "supervisor",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "never" },
    });
    expect(lasting.status).toBe(201);
    expect(field(lasting.body, "view", "expiresAt")).toBeNull();
    const all = await call(agentStub(id), "person", "GET", "/tokens");
    const tokens = field(all.body, "tokens");
    const listedTokens: readonly unknown[] = Array.isArray(tokens)
      ? tokens
      : [];
    const first = listedTokens.find((t) => field(t, "name") === "first");
    expect(first).toBeDefined();
    expect(field(first, "expiresAt")).toBeNull();
    const tokenId = field(token.body, "view", "tokenId");
    expect(
      (
        await call(
          agentStub(id),
          "person",
          "DELETE",
          "/tokens/" + String(tokenId),
        )
      ).status,
    ).toBe(204);
    // A member who isn't an owner reads none of it.
    expect(
      (await call(agentStub(id), "stranger", "GET", "/tokens")).status,
    ).toBe(403);
  });
});

describe("an organization's profile", () => {
  it("is its owners' to change, its description bounded, and its Tenant hears a new name", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const changed = await call(stubOf("org"), "person", "PATCH", "/", {
      name: "Octo Org",
      bio: "Where the octopuses work.",
    });
    expect(changed.status).toBe(200);
    expect(field(changed.body, "bio")).toBe("Where the octopuses work.");
    const facts = (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org)))
      .filter((s) => s.path === "/replication/deliver")
      .flatMap((s) => {
        const events = field(s.body, "events");
        if (!Array.isArray(events)) return [];
        const list: unknown[] = events;
        return list;
      })
      .filter((e) => field(e, "type") === "account/profile");
    expect(facts.map((e) => field(e, "name"))).toEqual(["Octo Org"]);
    expect(
      (
        await call(stubOf("org"), "person", "PATCH", "/", {
          bio: "x".repeat(Account.MAX_BIO + 1),
        })
      ).status,
    ).toBe(422);
    // A member who isn't an owner can't.
    expect(
      (await call(stubOf("org"), "stranger", "PATCH", "/", { bio: "mine" }))
        .status,
    ).toBe(403);
  });
});

describe("a member who left an organization", () => {
  it("loses the tokens they made for its agents; another owner's stay", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    // The person makes the org's agent (its first token is theirs) and a second token for it.
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    const first = field(made.body, "token", "token");
    if (typeof id !== "number" || typeof first !== "string")
      throw new Error("no agent");
    const body = {
      name: "ci",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    const mintAs = async (as: "person" | "stranger"): Promise<string> => {
      const minted = await call(agentStub(id), as, "POST", "/tokens", body);
      expect(minted.status).toBe(201);
      const token = field(minted.body, "token");
      if (typeof token !== "string") throw new Error("no token");
      return token;
    };
    const second = await mintAs("person");
    const others = await mintAs("stranger");

    // The person leaves: githost-member-left reaches the org's Account, whose walk ends theirs.
    const left = await stubOf("org").fetch("https://auth/agents/member-left", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "member-left", {
            for: ACCOUNTS.person,
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ memberId: ACCOUNTS.person, at: Date.now() }),
    });
    expect(left.status).toBe(204);
    expect(await verifies(id, first)).toBe(true);
    await runDurableObjectAlarm(stubOf("org"));
    expect(await verifies(id, first)).toBe(false);
    expect(await verifies(id, second)).toBe(false);
    expect(await verifies(id, others)).toBe(true);
    // The walk is done: nothing left queued for it.
    expect(
      await runInDurableObject(
        stubOf("org"),
        (_instance, state) =>
          state.storage.sql.exec("SELECT memberId FROM MemberLeft").toArray()
            .length,
      ),
    ).toBe(0);
  });
});

describe("an organization's agents whose creator leaves", () => {
  async function leave(at: number): Promise<void> {
    const left = await stubOf("org").fetch("https://auth/agents/member-left", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "member-left", { for: ACCOUNTS.person })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ memberId: ACCOUNTS.person, at }),
    });
    expect(left.status).toBe(204);
    await runDurableObjectAlarm(stubOf("org"));
  }

  it("are stopped, with the agents those made, until one is adopted; its owners are told once", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    // Each may make agents: an org's agent with no grant only reads (AgentsOps.coverOf).
    const make = async (as: "person" | "stranger", name: string) => {
      const made = await call(stubOf("org"), as, "POST", "/agents", {
        name,
        displayName: null,
        budget: null,
        grant: {
          scopes: { contents: "read", agents: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
        },
      });
      const id = field(made.body, "agent", "accountId");
      if (typeof id !== "number") throw new Error("no agent");
      return { id, token: String(field(made.body, "token", "token")) };
    };
    const lead = await make("person", "lead");
    await make("stranger", "theirs");
    // The lead makes one below it.
    const verified = await agentStub(lead.id).fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + lead.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["auth"], rid: "t", meter: null }),
    });
    const seal = field(await verified.json<unknown>(), "seal");
    const below = await stubOf("org").fetch("https://auth/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + String(seal),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "worker",
        displayName: null,
        budget: null,
        grant: {
          scopes: { contents: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
        },
      }),
    });
    const workerId = field(await below.json<unknown>(), "agent", "accountId");
    if (typeof workerId !== "number") throw new Error("no worker");

    const tree = async (id: number): Promise<unknown> =>
      field(
        (await call(agentStub(id), "stranger", "GET", "/tree")).body,
        "stopped",
      );
    const notices = async (): Promise<unknown> => {
      const list = await call(stubOf("org"), "stranger", "GET", "/notices");
      const rows = field(list.body, "notices");
      return Array.isArray(rows)
        ? rows.map((n: unknown) => [field(n, "title"), field(n, "url")])
        : undefined;
    };
    expect(await tree(workerId)).toBeNull();

    await setMembers("org", ["stranger"], []);
    await leave(1_000);
    const why = { reason: "creator_left", orgId: ACCOUNTS.org };
    expect([await tree(lead.id), await tree(workerId)]).toEqual([why, why]);
    const org = "octo-org";
    const told = [
      [
        "mona" +
          ` left ${org}, so 2 agents there stopped: ${org}/lead, ${org}/worker. An owner can adopt them to bring them back.`,
        `/orgs/${org}/agents`,
      ],
    ];
    expect(await notices()).toEqual(told);
    await leave(1_000);
    expect(await notices()).toEqual(told);

    // An owner adopts the lead: it works again, and the one it made with it.
    const adopted = await call(
      agentStub(lead.id),
      "stranger",
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.stranger },
    );
    expect(adopted.status).toBeLessThan(300);
    for (const id of [lead.id, lead.id, workerId, ACCOUNTS.org])
      await runDurableObjectAlarm(agentStub(id));
    expect([await tree(lead.id), await tree(workerId)]).toEqual([null, null]);
    // Nobody's agent stops when someone who headed none leaves.
    await leave(2_000);
    expect(await notices()).toEqual(told);
  });
});

describe("an organization's agent's rate caps", () => {
  it("are its org's owners' to set, and not a member's who made it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "limited",
      displayName: null,
      budget: null,
      grant: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    // The stranger who made it is a member now, no longer an owner.
    await setMembers("org", ["person"], ["stranger"]);
    const caps = {
      caps: {
        core: 1000,
        graphql: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
    };
    expect(
      (await call(agentStub(id), "stranger", "PUT", "/rate", caps)).status,
    ).toBe(403);
    const set = await call(agentStub(id), "person", "PUT", "/rate", caps);
    expect(set.status).toBe(200);
    expect(field(set.body, "caps", "core")).toBe(1000);
  });
});
