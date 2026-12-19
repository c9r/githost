// The Claude key an account's agents run on, and the container runner it turns on: the key is sealed
// to the engine and answered to nobody; who may give, see and remove it; a start's pick becoming the
// agent's own container; and the engine's claim, which opens that one agent's runner and no other's.
import { importIssuerKeys, getAuthClaims } from "@githost/lib/claims";
import { devcontainerStart } from "@githost/lib/devcontainer";
import { openBox } from "@githost/lib/sealed-box";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as Money from "./money.ts";
import * as Claude from "../../src/claude/claude.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

/** A stand-in, never a real key. */
const KEY = "sk-ant-stand-in-a-for-tests";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const) {
    const made = await construct(other);
    if (made.status !== 201) throw new Error(await made.text());
  }
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");

/** The engine's claim for one agent's container. */
const container = (agentId: number = ACCOUNTS.agent): Promise<string> =>
  serviceSeal("engine", "container", { for: agentId });

async function call(
  account: Named,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
    text,
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const give = async (account: Named, as: Named, key = KEY) =>
  await call(account, await seal(as), "PUT", "/claude-key", { key });

const spend = async (bearer: string, account: Named = "person") =>
  await call(account, bearer, "POST", "/claude/spend");

async function pick(): Promise<unknown> {
  const answer = await call(
    "person",
    await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
    "POST",
    "/runners/pick",
    { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  );
  expect(answer.status).toBe(200);
  return answer.body;
}

describe("a Claude key", () => {
  it("is kept sealed to the engine, and answered to nobody", async () => {
    await world();
    const none = await call(
      "person",
      await seal("person"),
      "GET",
      "/claude-key",
    );
    expect(none.body).toEqual({ key: null, containers: true, tokens: false });

    const given = await give("person", "person", "  " + KEY + "\n");
    expect(given.status).toBe(200);
    const read = await call(
      "person",
      await seal("person"),
      "GET",
      "/claude-key",
    );
    expect(read.body).toEqual(given.body);
    expect(read.body).toEqual({
      key: {
        kind: "key",
        addedBy: ACCOUNTS.person,
        addedAt: expect.any(Number) as number,
      },
      containers: true,
      tokens: false,
    });

    const rows = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql.exec("SELECT * FROM ClaudeKey").toArray(),
    );
    expect(rows).toHaveLength(1);
    for (const text of [given.text, read.text, JSON.stringify(rows)])
      expect(text).not.toContain(KEY);

    // The engine opens it, for this account's use and no other's.
    const box = rows[0]?.["box"] as string;
    const keys = inject("claudeKeys");
    const here = Claude.boxContext(ACCOUNTS.person);
    expect(await openBox(keys, here, box)).toBe(KEY);
    expect(
      await openBox(keys, Claude.boxContext(ACCOUNTS.org), box),
    ).toBeUndefined();
  });

  it("is refused when it isn't one, without repeating it", async () => {
    await world();
    for (const bad of [
      "",
      "sk-proj-something-else",
      "sk-ant-api03 with a space",
      "sk-ant-" + "x".repeat(Claude.MAX_CLAUDE_KEY),
      "sk-ant-oat01-a-subscription",
    ]) {
      const answer = await give("person", "person", bad);
      expect(answer.status, bad).toBe(422);
      if (bad !== "") expect(answer.text).not.toContain(bad);
    }
    expect(
      (await call("person", await seal("person"), "PUT", "/claude-key", {}))
        .status,
    ).toBe(422);
  });

  it("is checked with Anthropic as it's given, and kept only when Anthropic takes it", async () => {
    await world();
    const refused = await give("person", "person", "sk-ant-stand-in-refused");
    expect(refused.status).toBe(422);
    expect(refused.body).toEqual({
      type: "key-refused",
      message: "key: Anthropic refused it: invalid x-api-key",
    });
    const away = await give("person", "person", "sk-ant-stand-in-away");
    expect(away.status).toBe(503);
    expect(field(away.body, "type")).toBe("anthropic-away");
    const subscription = await give(
      "person",
      "person",
      "sk-ant-oat01-stand-in",
    );
    expect(field(subscription.body, "type")).toBe("subscription-token");
    expect(subscription.text).not.toContain("sk-ant-oat01");
    // A stand-in for Claude is never sent a key that could be real.
    const real = await give("person", "person", "sk-ant-api03-looks-real");
    expect(real.status).toBe(422);
    expect(real.text).toContain("stand-in");
    const read = await call(
      "person",
      await seal("person"),
      "GET",
      "/claude-key",
    );
    expect(field(read.body, "key")).toBeNull();
    expect((await give("person", "person")).status).toBe(200);
  });

  it("takes a subscription's token from a site administrator alone, unchecked, and says which kind it is", async () => {
    await world();
    const token = "sk-ant-oat01-stand-in-mine";
    const refused = await give("person", "person", token);
    expect(refused.status).toBe(422);
    expect(field(refused.body, "type")).toBe("subscription-token");
    expect(refused.text).toContain("Anthropic asks");
    expect(refused.text).not.toContain(token);

    const given = await give("admin", "admin", token);
    expect(given.status).toBe(200);
    expect(field(field(given.body, "key"), "kind")).toBe("token");
    expect(field(given.body, "tokens")).toBe(true);
    const rows = await runInDurableObject(stubOf("admin"), (_i, state) =>
      state.storage.sql.exec("SELECT box, kind FROM ClaudeKey").toArray(),
    );
    expect(rows).toMatchObject([{ kind: "token" }]);
    expect(
      await openBox(
        inject("claudeKeys"),
        Claude.boxContext(ACCOUNTS.admin),
        rows[0]?.["box"] as string,
      ),
    ).toBe(token);
    // A stand-in for Claude is never sent a token that could be real, an administrator's either.
    const real = await give("admin", "admin", "sk-ant-oat01-looks-real");
    expect(real.status).toBe(422);
    expect(real.text).toContain("made-up token");
  });

  it("is the person's own, and an organization's owners'", async () => {
    await world();
    expect((await give("person", "stranger")).status).toBe(403);
    expect((await give("person", "agent")).status).toBe(403);
    expect((await give("org", "stranger")).status).toBe(403);
    expect((await give("org", "person")).status).toBe(200);
    for (const bearer of [
      await principalSeal("person", "fine-grained"),
      await principalSeal("person", "session", true),
    ])
      for (const method of ["PUT", "DELETE"])
        expect(
          (
            await call(
              "person",
              bearer,
              method,
              "/claude-key",
              method === "PUT" ? { key: KEY } : null,
            )
          ).status,
        ).toBe(403);
    const peek = await call(
      "person",
      await seal("stranger"),
      "GET",
      "/claude-key",
    );
    expect(peek.status).toBe(403);
  });
});

describe("an instance whose operator hasn't turned containers on", () => {
  /** Run `f` with AGENT_CONTAINERS set to `to` at the person's object, and put it back. */
  async function with_(to: string, f: () => Promise<void>): Promise<void> {
    const set = (v: string) =>
      runInDurableObject(stubOf("person"), (instance) => {
        Reflect.set(
          Reflect.get(instance, "env") as object,
          "AGENT_CONTAINERS",
          v,
        );
      });
    await set(to);
    try {
      await f();
    } finally {
      await set("on");
    }
  }

  it("takes no key, picks no container, and lets none call Claude, a key given before included", async () => {
    await world();
    await give("person", "person");
    await storeRunner("person", false);
    const bearer = await container();
    await pick();
    expect(field((await spend(bearer)).body, "may")).toBe(true);
    for (const off of ["", "off", "true"])
      await with_(off, async () => {
        const read = await call(
          "person",
          await seal("person"),
          "GET",
          "/claude-key",
        );
        expect(field(read.body, "containers"), off).toBe(false);
        const again = await give("person", "person");
        expect(again.status, off).toBe(501);
        expect(field(again.body, "type")).toBe("no-containers");
        expect(await pick()).toMatchObject({ id: "r1", container: null });
        expect((await spend(bearer)).body).toMatchObject({
          may: false,
          why: "off",
        });
      });
    expect(field((await spend(bearer)).body, "may")).toBe(true);
  });
});

describe("what the start form asks", () => {
  it("says what an agent could run on: its secret, the old key, one that isn't for it, or none", async () => {
    await world();
    const keys = env.KeysDomain.getByName("a" + String(ACCOUNTS.person));
    const answers = (value: object, down = false) =>
      runInDurableObject(keys, async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", down);
      });
    const ask = async (as: Named = "person", agent: number = ACCOUNTS.agent) =>
      await call(
        "person",
        await seal(as),
        "GET",
        "/claude?agent=" + String(agent),
      );
    const credential = async () => field((await ask()).body, "credential");

    await answers({ kept: false });
    expect(await credential()).toEqual({ state: "none" });
    await answers({ kept: true });
    expect(await credential()).toEqual({ state: "kept" });
    const notFor = { kept: false, notChosen: "CLAUDE_CODE_OAUTH_TOKEN" };
    await answers(notFor);
    const said = { state: "not-chosen", secret: "CLAUDE_CODE_OAUTH_TOKEN" };
    expect(await credential()).toEqual(said);

    // An old key is a credential too, but not past a secret that leaves this agent out.
    expect((await give("person", "person")).status).toBe(200);
    expect(await credential()).toEqual(said);
    await answers({ kept: false });
    expect(await credential()).toEqual({ state: "kept" });

    // The keys object not answering isn't "there's none", and nobody else is told.
    await answers({ kept: true }, true);
    expect((await ask()).status).toBe(503);
    await answers({ kept: true });
    expect((await ask("stranger")).status).toBe(403);
    expect((await ask("person", ACCOUNTS.stranger)).status).toBe(404);
  });
});

describe("a start's pick", () => {
  it("is the agent's own container once there's a key, and a computer again without one", async () => {
    await world();
    await storeRunner("person", false);
    expect(await pick()).toMatchObject({ id: "r1", container: null });

    await give("person", "person");
    const first = await pick();
    expect(first).toMatchObject({
      picked: true,
      capacity: 1,
      container: { ownerType: "User", name: "githost container" },
    });
    expect(field(first, "id")).toMatch(/^[0-9a-f]{16}$/);
    expect(field(field(first, "container"), "runnerId")).toBe(
      field(first, "id"),
    );
    // The same one each time, and no computer of the person's.
    expect(field(await pick(), "id")).toBe(field(first, "id"));
    const listed = await call(
      "person",
      await seal("person"),
      "GET",
      "/runners",
    );
    expect(field(listed.body, "runners")).toMatchObject([{ id: "r1" }]);
    for (const [method, path, body] of [
      ["DELETE", "", null],
      ["PUT", "/capacity", { capacity: 2 }],
    ] as const)
      expect(
        (
          await call(
            "person",
            await seal("person"),
            method,
            "/runners/" + String(field(first, "id")) + path,
            body,
          )
        ).status,
      ).toBe(422);

    await call("person", await seal("person"), "DELETE", "/claude-key");
    expect(await pick()).toMatchObject({ id: "r1", container: null });
  });

  it("sends the start to that container's queue, saying whose it is", async () => {
    await world();
    await give("person", "person");
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        role: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    // Its calls to Claude are counted at the engine's door: that's its spend.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT id AS session FROM Session WHERE accountId = ? AND metered = 1",
            ACCOUNTS.agent,
          )
          .toArray(),
      ).toEqual([{ session: field(started.body, "id") }]);
    });
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      {
        body: {
          agentId: ACCOUNTS.agent,
          ownerId: ACCOUNTS.person,
          container: {
            runnerId,
            ownerType: "User",
            name: "githost container",
          },
        },
      },
    ]);
  });

  it("passes a size on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      size: "standard-4",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-size");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      size: "basic",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("standard-4");

    await give("person", "person");
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, size: "standard-4" } } },
    ]);
  });

  it("reads the goal repository's devcontainer.json into the container's start: its config on the job, its size at least", async () => {
    await world();
    const SITE = 902;
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
          "VALUES (?, ?, 'site', 'site', 0, 'ready', 0)",
      )
      .bind(SITE, ACCOUNTS.person)
      .run();
    const made = await devcontainerStart(
      ".devcontainer/devcontainer.json",
      "c".repeat(40),
      '{"postCreateCommand": "make", "hostRequirements": {"cpus": 2}}',
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(SITE)),
      async (_instance, state) => state.storage.put("devcontainer", made),
    );
    await give("person", "person");
    const body = {
      goal: { repo: "mona/site", number: 1 },
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
    };
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      {
        body: {
          spec: { devcontainer: made.devcontainer },
          container: { runnerId, sizeAtLeast: "standard-3" },
        },
      },
    ]);
    // Read as the starter may (a person, so no owner), for the agent that starts.
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(SITE)),
      async (_instance, state) =>
        expect(await state.storage.get("devcontainerFor")).toEqual({
          owner: null,
          agent: String(ACCOUNTS.agent),
          agentOwner: String(ACCOUNTS.person),
        }),
    );
  });

  it("passes an image on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      image: "web",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-image");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      image: "safari",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("web");

    await give("person", "person");
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, image: "web" } } },
    ]);
  });

  it("runs an agent under Remote Control only at the word of the person whose login it is, until a person turns it off", async () => {
    await world();
    await storeRunner("person", false);
    // The administrator may start agents on the person's laptop, as the person would allow.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.changeAllowed(
        state.storage.sql,
        { accountId: ACCOUNTS.person, id: "r1" },
        {
          allowedId: ACCOUNTS.admin,
          change: "added",
          changedBy: ACCOUNTS.person,
          through: "session",
          at: Date.now(),
        },
      );
    });
    const body = {
      goal: null,
      message: null,
      role: null,
      runner: null,
      fresh: false,
      resume: false,
      remoteControl: true,
    };
    // The agent answers to its owner, so the login is theirs. The administrator
    // may start it, on its runner's list, but the login isn't theirs to put on it.
    const byOwner = await call(
      "agent",
      await seal("admin"),
      "POST",
      "/session",
      body,
    );
    expect(byOwner.status).toBe(403);
    expect(field(byOwner.body, "type")).toBe(
      "remote-control-login-person-only",
    );
    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      remoteControl: "yes",
    });
    expect(bad.status).toBe(422);

    const jobs = async (): Promise<unknown[]> => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (await sentTo(env.RunnerQueueDomain, "rr1")).map((s): unknown => {
        const spec: unknown = Reflect.get(
          Object(Reflect.get(Object(s), "body")),
          "spec",
        );
        return spec;
      });
    };
    const ends = async (): Promise<unknown> =>
      (
        await call(
          "agent",
          await runnerSeal("r1", "person"),
          "GET",
          "/session/ends",
        )
      ).body;
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    expect(await jobs()).toMatchObject([
      { kind: "start", agent: { login: "mona/scout", remote_control: true } },
    ]);
    // Who turned it on, for the Claude login store's check on every call.
    expect(await ends()).toMatchObject({
      remoteControl: true,
      remoteControlBy: ACCOUNTS.person,
    });
    // A renew that says nothing keeps it, whoever asks.
    const kept = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: undefined,
    });
    expect(kept.status).toBe(202);
    expect((await jobs())[1]).toMatchObject({
      kind: "fresh",
      agent: { remote_control: true },
    });
    // Off spends nothing: another person who may start it turns it off.
    const off = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: false,
    });
    expect(off.status).toBe(202);
    const ended = (await jobs())[2];
    expect(ended).toMatchObject({ kind: "fresh" });
    expect(
      Reflect.get(
        Object(Reflect.get(Object(ended), "agent")),
        "remote_control",
      ),
    ).toBe(undefined);
    expect(await ends()).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });
  });

  it("says what to do when there's neither", async () => {
    await world();
    const refused = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        role: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    expect(refused.status).toBe(422);
    expect(field(refused.body, "type")).toBe("no-runner");
    expect(refused.text).toContain("ANTHROPIC_API_KEY");
    expect(refused.text).toContain("githostd register");
  });
});

describe("the engine's claim for a container", () => {
  it("stops calling Claude once its container is removed", async () => {
    await world();
    await give("person", "person");
    await pick();
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Runner SET revokedAt = 1");
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
  });

  it("opens its own agent's runner, and no other", async () => {
    await world();
    await give("person", "person");
    // Before its first start there is no runner to speak for.
    const early = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(early.status).toBe(401);

    const id = field(await pick(), "id");
    const answer = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(answer.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.person });
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: {
          Authorization: "Bearer " + String(field(answer.body, "seal")),
        },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(opened?.claims).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });

    for (const [account, bearer] of [
      ["person", await container(ACCOUNTS.agent + 1)],
      ["org", await container()],
      ["stranger", await container()],
    ] as const) {
      const other = await call(account, bearer, "POST", "/runner/container");
      expect(other.status).toBe(401);
      expect((await spend(bearer, account)).body).toMatchObject({ may: false });
    }
    // Only the engine states it, and only for this.
    for (const bearer of [
      await serviceSeal("repo", "container", { for: ACCOUNTS.agent }),
      await serviceSeal("engine", "members", { for: ACCOUNTS.agent }),
      await seal("person"),
      await seal("agent"),
    ])
      for (const path of ["/runner/container", "/claude/spend"])
        expect((await call("person", bearer, "POST", path)).status).toBe(403);
  });

  it("may spend while there's a key and the agent stands, asked each time", async () => {
    await world();
    await give("person", "person");
    await pick();
    const may = await spend(await container());
    expect(may.body).toMatchObject({
      may: true,
      ownerId: ACCOUNTS.person,
      agentId: ACCOUNTS.agent,
    });
    expect(may.text).not.toContain(KEY);
    expect(
      await openBox(
        inject("claudeKeys"),
        Claude.boxContext(ACCOUNTS.person),
        String(field(may.body, "box")),
      ),
    ).toBe(KEY);

    await call("person", await seal("person"), "DELETE", "/claude-key");
    // No old key: may, but with nothing of its own to sign with. api reads the owner's codespace secret beside
    // this, and refuses with `noKey` only when there's none.
    const gone = await spend(await container());
    expect(gone.body).toMatchObject({ may: true, box: null });
    expect(String(field(gone.body, "noKey"))).toContain("mona");
    expect(String(field(gone.body, "noKey"))).toContain(
      "CLAUDE_CODE_OAUTH_TOKEN",
    );

    await give("person", "person");
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE OwnedAgent SET revokedAt = 1 WHERE accountId = ?",
        ACCOUNTS.agent,
      );
      expect(
        AgentsSql.selectOwned(state.storage.sql, ACCOUNTS.agent)?.revokedAt,
      ).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
    // Its runner still answers for it, so the engine hears it's revoked and ends the container.
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(200);
  });

  it("stops when the agent's budget is spent, its own or the one above it spends from", async () => {
    await world();
    await give("person", "person");
    await pick();
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.given(context, 1_000_000);
      Money.spent(context, 500_000);
    });
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spent(context, 500_000);
    });
    const own = await spend(await container());
    expect(own.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(own.body, "message"))).toMatch(/budget is spent/);
    // None of its own, and the one above it that it spends from is spent.
    const HOLDER = 1_099_511_730_001;
    await Money.holder(HOLDER, 5_000_000);
    await Money.inAccount(HOLDER, (context) => {
      Money.spent(context, 5_000_000);
    });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spendsFrom(context, HOLDER);
    });
    const above = await spend(await container());
    expect(above.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(above.body, "message"))).toMatch(/budget is spent/);
    // Stopped, it's being let finish and keep its work, as the engine starts its container for that.
    const stop = await call("agent", await seal("person"), "PUT", "/stop");
    expect(stop.status).toBe(200);
    expect((await spend(await container())).body).toMatchObject({ may: true });
  });

  it("stops with the agent's own stop, at its next call, though its container may start to save its work", async () => {
    await world();
    await give("person", "person");
    await pick();
    const ask = { call: "c1", model: "claude-opus-5-5", maxTokens: 1000 };
    const calls = async (): Promise<unknown> =>
      (await call("person", await container(), "POST", "/claude/spend", ask))
        .body;
    const starts = async (): Promise<unknown> =>
      (await spend(await container())).body;
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const done = await call("agent", await seal("person"), method, "/stop");
      expect(done.status, done.text).toBeLessThan(300);
    };
    expect(await calls()).toMatchObject({ may: true });
    await stop("PUT");
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent was stopped/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
    await stop("DELETE");
    expect(await calls()).toMatchObject({ may: true });
    // A retired agent's session is being closed, its work saved by githostd: nothing more is asked.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
    });
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent has retired/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
  });

  it("stops with a retired owner", async () => {
    await world();
    await give("person", "person");
    await pick();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
      expect(AccountSql.select(state.storage.sql)?.retiredAt).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      why: "owner",
    });
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(401);
  });
});
