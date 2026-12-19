// An owner's agent with agents: write administering the owner's other agents (DeputyOps), an
// organization's or, since #105, a person's: it stops, starts, wakes, steers and retires any not above
// it, saying why it stops one, whatever its own grant holds. rev-authority's case: A (agents: write,
// repository 501) and B (repositories 501 and 502, from a person) outside each other's chains. A
// starts, steers and retires B; B, without agents: write, does nothing to A; A stops B, recorded with
// who and why. A grant it narrows freely, and widens past its own, but never past what a person chose
// for the agent, or for A itself (403 `chosen`).
import { env, runInDurableObject } from "cloudflare:test";
import * as AuditSql from "@githost/lib/audit-sql";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as StopOps from "../../src/stop/stop-ops.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
} from "./replay.ts";

const A_GRANT: Agents.Grant = {
  scopes: { contents: "write", agents: "write" },
  repos: [501],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const B_GRANT: Agents.Grant = {
  ...A_GRANT,
  scopes: { contents: "write" },
  repos: [501, 502],
};
/** Within A's: contents read in repository 501. */
const C_GRANT: Agents.Grant = {
  ...A_GRANT,
  scopes: { contents: "read" },
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Agent {
  readonly id: number;
  readonly token: string;
}

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stub(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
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

/** The seal auth gives for `agent`'s token at its own Account. */
async function sealOf(agent: Agent): Promise<string> {
  const answer = await send(agent.id, agent.token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(answer.body, "seal");
  if (typeof seal !== "string")
    throw new Error("not verified: " + JSON.stringify(answer));
  return seal;
}

function madeOf(answer: Answer): Agent {
  expect([answer.status, field(answer.body, "message")]).toEqual([
    201,
    undefined,
  ]);
  const id = field(answer.body, "agent", "accountId");
  const token = field(answer.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** `seal` makes an agent of `owner`. */
async function make(
  owner: number,
  seal: string,
  name: string,
  grant: Agents.Grant,
): Promise<Agent> {
  return madeOf(
    await send(owner, seal, "POST", "/agents", {
      name,
      displayName: null,
      budget: null,
      grant,
    }),
  );
}

/** The organization's person makes an agent of it. */
const ofOrg = async (name: string, grant: Agents.Grant): Promise<Agent> =>
  await make(
    ACCOUNTS.org,
    await principalSeal("person", "session"),
    name,
    grant,
  );

function markAt(id: number) {
  return runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return StopOps.markOf(context);
  });
}

const START = {
  runner: "r-none",
  goal: null,
  message: null,
  role: null,
  fresh: true,
  resume: false,
};

/** What a deputy does to any agent not above it, whatever either one's grant holds (#105). */
const STARTS: readonly (readonly [string, string, unknown])[] = [
  ["POST", "/session", START],
  ["PUT", "/session/goal", { goal: null, message: "add repository 502 to A" }],
  ["PUT", "/session/role", { role: null }],
  ["POST", "/session/wake", null],
  ["POST", "/retire", { reason: null }],
];

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
});

describe("an organization's agent with agents: write", () => {
  it("starts, steers, wakes and retires a sibling with more than it has, but widens none past a person's choice", async () => {
    const a = await ofOrg("a", A_GRANT);
    const b = await ofOrg("b", B_GRANT);
    const seal = await sealOf(a);
    // (1) A widens B past what the person chose for it: refused, naming what's beyond.
    const widen = await send(b.id, seal, "PUT", "/grant", {
      version: 0,
      grant: { ...B_GRANT, scopes: { contents: "write", agents: "write" } },
    });
    expect([widen.status, field(widen.body, "type")]).toEqual([403, "chosen"]);
    expect(String(field(widen.body, "message"))).toContain(
      "(agents: write (yours: none))",
    );
    // (2) A starts, steers and wakes B, though B holds repository 502 and A doesn't: past who may,
    // nothing here to renew, steer or wake. And it retires it.
    for (const [method, path, body] of STARTS) {
      const answer = await send(b.id, seal, method, path, body);
      if (path === "/retire") expect(answer.status, path).toBe(202);
      else expect(field(answer.body, "type"), path).toBe("no-session");
    }
    // (3) C, as B was, widens A, or acts on it at all: C has no agents: write.
    const c = await ofOrg("c", B_GRANT);
    const cSeal = await sealOf(c);
    expect(
      (
        await send(a.id, cSeal, "PUT", "/grant", {
          version: 0,
          grant: { ...A_GRANT, repos: [501, 502] },
        })
      ).status,
    ).toBe(403);
    for (const [method, path, body] of [
      ...STARTS,
      ["PUT", "/stop", null] as const,
    ])
      // A retire is refused in words (403), as for anyone outside its chain; the rest as if there were no such agent.
      expect((await send(a.id, cSeal, method, path, body)).status, path).toBe(
        path === "/retire" ? 403 : 404,
      );
  });

  it("stops a wider sibling, recorded with who and why, and lifts it; not a person's stop, which the person lifts", async () => {
    const a = await ofOrg("a", A_GRANT);
    const b = await ofOrg("b", B_GRANT);
    const seal = await sealOf(a);
    const why = "It's pushing to the wrong branch";
    const stop = await send(b.id, seal, "PUT", "/stop", { why });
    expect([stop.status, field(stop.body, "stopped", "why")]).toEqual([
      200,
      why,
    ]);
    expect(field(stop.body, "stopped", "by")).toBe("octo-org/a");
    const mark = await markAt(b.id);
    expect(typeof mark?.at).toBe("number");
    expect([mark?.by, mark?.why]).toEqual([
      { id: a.id, login: "octo-org/a", rank: "agent" },
      why,
    ]);
    const person = await principalSeal("person", "session");
    const page = await send(b.id, person, "GET", "/tree");
    expect(field(page.body, "stopped")).toMatchObject({
      reason: "stopped",
      by: "octo-org/a",
      why,
    });
    // Its own stop it lifts, B's grant notwithstanding (#105).
    expect((await send(b.id, seal, "DELETE", "/stop")).status).toBe(204);
    // A person's stop outranks it.
    expect((await send(b.id, person, "PUT", "/stop", null)).status).toBe(200);
    expect((await send(b.id, seal, "DELETE", "/stop")).status).toBe(403);
    expect((await send(b.id, person, "DELETE", "/stop")).status).toBe(204);
  });

  it("starts, steers and lifts the stop of one within its grant too", async () => {
    const a = await ofOrg("a", A_GRANT);
    const c = await ofOrg("c", C_GRANT);
    const seal = await sealOf(a);
    expect((await send(c.id, seal, "PUT", "/stop", null)).status).toBe(200);
    expect((await send(c.id, seal, "DELETE", "/stop")).status).toBe(204);
    // Past who may: nothing here to renew, wake or steer.
    for (const [method, path, body] of STARTS.filter(
      ([, p]) => p !== "/retire",
    ))
      expect(
        field((await send(c.id, seal, method, path, body)).body, "type"),
        path,
      ).toBe("no-session");
    expect(
      (await send(c.id, seal, "POST", "/retire", { reason: null })).status,
    ).toBe(202);
  });

  it("is told how a sibling stands, as an owner of the organization is; another agent, a member or a stranger isn't", async () => {
    const a = await ofOrg("a", A_GRANT);
    const c = await ofOrg("c", C_GRANT);
    const sees = async (id: number, on: string): Promise<unknown> =>
      field(
        (
          await send(
            id,
            await serviceSeal("web", "reach", { on }),
            "GET",
            "/session/reach",
          )
        ).body,
        "sees",
      );
    expect(await sees(c.id, await sealOf(a))).toBe(true);
    expect(await sees(a.id, await sealOf(c))).toBe(false);
    const stranger = await principalSeal("stranger", "session");
    expect(await sees(c.id, stranger)).toBe(false);
    await setMembers("org", ["person"], ["person", "stranger"]);
    expect(await sees(c.id, stranger)).toBe(false);
    // An owner who made none of them.
    await setMembers("org", ["person", "stranger"], ["person", "stranger"]);
    expect(await sees(c.id, stranger)).toBe(true);
  });

  it("reads what it may change: a sibling's budget and its sessions; one that isn't a deputy reads neither", async () => {
    const a = await ofOrg("a", A_GRANT);
    const c = await ofOrg("c", C_GRANT);
    // lead, live: it could fund an agent but not see whether a top-up was already made, and doubled one.
    const deputy = await sealOf(a);
    expect((await send(c.id, deputy, "GET", "/budget")).status).toBe(200);
    // Its sessions, without what one was told as it started: that's its chain's to read, as its
    // transcript is, and whoever said it.
    await runInDurableObject(stub(c.id), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO Session (accountId, id, runner, runnerOwnerId, harness, state, since, " +
          "startedAt, startedBy, goalSetAt, goalSetBy, goalVersion, lastMoveSeq, message) " +
          "VALUES (?, 's-told', 'r', 1, 'h', 'ended', 7, 5, ?, 5, ?, 0, 3, 'the words it began with')",
        c.id,
        // Started by the other owner, who may not read what the maker told it since.
        ACCOUNTS.stranger,
        ACCOUNTS.person,
      );
    });
    await setMembers("org", ["person", "stranger"], ["person", "stranger"]);
    for (const [who, bearer, message] of [
      [
        "its maker",
        await principalSeal("person", "session"),
        "the words it began with",
      ],
      ["a deputy", deputy, null],
      [
        "another owner of its organization",
        await principalSeal("stranger", "session"),
        null,
      ],
    ] as const) {
      const list = await send(c.id, bearer, "GET", "/session/list");
      expect(list.status, who).toBe(200);
      expect(list.body, who).toMatchObject({
        sessions: [{ id: "s-told", message }],
      });
    }
    await setMembers("org", ["person"], ["person"]);
    // c has no agents: write, so it's no deputy of a.
    const other = await sealOf(c);
    expect((await send(a.id, other, "GET", "/budget")).status).toBe(403);
    expect((await send(a.id, other, "GET", "/session/list")).status).toBe(404);
    // GET /budget/reader says the same, rather than refusing: a page of agents' spend asks it (program #389).
    const reader = async (id: number, seal: string): Promise<unknown> =>
      (await send(id, seal, "GET", "/budget/reader")).body;
    expect(await reader(c.id, deputy)).toEqual({ reader: true });
    expect(await reader(a.id, other)).toEqual({ reader: false });
    // Nor once its person no longer owns the organization.
    await setMembers("org", ["stranger"], ["person"]);
    expect((await send(c.id, deputy, "GET", "/budget")).status).toBe(403);
    expect(await reader(c.id, deputy)).toEqual({ reader: false });
  });

  it("reads a sibling's grant it may set, and widens it as far as a person's choice: lead's case, live", async () => {
    // lead: every repository with agents: write and making repositories; back-word: two repositories.
    const lead = await ofOrg("lead", {
      ...A_GRANT,
      scopes: { contents: "write", agents: "write", administration: "write" },
      repos: "all",
      makesRepos: true,
    });
    const word = await ofOrg("word", B_GRANT);
    const seal = await sealOf(lead);
    const read = await send(word.id, seal, "GET", "/grant");
    expect([read.status, field(read.body, "version")]).toEqual([200, 0]);
    // What the person chose for it is in the answer: what holds the lead's widening.
    expect(field(read.body, "chosen", "grant")).toEqual(B_GRANT);
    expect(field(read.body, "chosen", "by")).toBe(ACCOUNTS.person);
    const narrowed = await send(word.id, seal, "PUT", "/grant", {
      version: 0,
      grant: { ...B_GRANT, repos: [501] },
    });
    expect([narrowed.status, field(narrowed.body, "version")]).toEqual([
      200, 1,
    ]);
    const widened = await send(word.id, seal, "PUT", "/grant", {
      version: 1,
      grant: B_GRANT,
    });
    expect([widened.status, field(widened.body, "version")]).toEqual([200, 2]);
    const past = await send(word.id, seal, "PUT", "/grant", {
      version: 2,
      grant: { ...B_GRANT, repos: [501, 502, 503, 504], makesRepos: true },
    });
    expect([past.status, field(past.body, "type")]).toEqual([403, "chosen"]);
    expect(String(field(past.body, "message"))).toContain(
      "(repos: 503, repos: 504, makesRepos: true)",
    );
    // An agent's change isn't a choice: the person's stands.
    expect(
      field(
        (await send(word.id, seal, "GET", "/grant")).body,
        "chosen",
        "grant",
      ),
    ).toEqual(B_GRANT);
  });

  it("reads no grant it may not set, and says why", async () => {
    const a = await ofOrg("a", A_GRANT);
    const c = await ofOrg("c", C_GRANT);
    // C has no agents: write: it's no deputy of A.
    const none = await send(a.id, await sealOf(c), "GET", "/grant");
    expect([none.status, field(none.body, "type")]).toEqual([403, "forbidden"]);
    expect(String(field(none.body, "message"))).toContain("agents: write");
    // A person's own agent is outside the organization: A is no deputy of it.
    const own = await make(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "own",
      C_GRANT,
    );
    expect((await send(own.id, await sealOf(a), "GET", "/grant")).status).toBe(
      403,
    );
  });

  it("sets a sibling's grant: narrower freely, wider past its own, never past a person's choice", async () => {
    const a = await ofOrg("a", A_GRANT);
    const b = await ofOrg("b", B_GRANT);
    const c = await ofOrg("c", C_GRANT);
    const seal = await sealOf(a);
    // B holds more than A, and A narrows it all the same.
    const narrowed = await send(b.id, seal, "PUT", "/grant", {
      version: 0,
      grant: { ...B_GRANT, repos: [502] },
    });
    expect([narrowed.status, field(narrowed.body, "version")]).toEqual([
      200, 1,
    ]);
    // And widens it back, with 501 beside the 502 that A's own grant never held: within the person's
    // choice for B, and what's beyond A's choice for itself, 502, B holds already.
    const back = await send(b.id, seal, "PUT", "/grant", {
      version: 1,
      grant: B_GRANT,
    });
    expect([back.status, field(back.body, "version")]).toEqual([200, 2]);
    // C's choice is C_GRANT: A widens it no further, even within its own.
    const past = await send(c.id, seal, "PUT", "/grant", {
      version: 0,
      grant: A_GRANT,
    });
    expect([past.status, field(past.body, "type")]).toEqual([403, "chosen"]);
    expect(String(field(past.body, "message"))).toContain(
      "(contents: write (yours: read), agents: write (yours: none))",
    );
    // An organization's agent with no grant covers what Repo gives it, without agents: write.
    const e = await make(
      ACCOUNTS.org,
      await principalSeal("person", "session"),
      "e",
      { ...C_GRANT, repos: "all" },
    );
    const noGrant = await send(
      e.id,
      await principalSeal("person", "session"),
      "PUT",
      "/grant",
      { version: 0, grant: null },
    );
    expect(noGrant.status).toBe(200);
    expect(
      (
        await send(c.id, await sealOf(e), "PUT", "/grant", {
          version: 0,
          grant: { ...C_GRANT, repos: [] },
        })
      ).status,
    ).toBe(403);
  });

  it("sets the grant of one it made within its own, never its own grant", async () => {
    const a = await ofOrg("a", A_GRANT);
    const seal = await sealOf(a);
    const d = await make(ACCOUNTS.org, seal, "d", C_GRANT);
    const widened = await send(d.id, seal, "PUT", "/grant", {
      version: 0,
      grant: { ...C_GRANT, scopes: { contents: "write" } },
    });
    expect([widened.status, field(widened.body, "version")]).toEqual([200, 1]);
    expect(
      (
        await send(d.id, seal, "PUT", "/grant", {
          version: 1,
          grant: { ...C_GRANT, repos: [501, 502] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(a.id, seal, "PUT", "/grant", {
          version: 0,
          grant: { ...A_GRANT, repos: [501, 502] },
        })
      ).status,
    ).toBe(403);
    // D's log says who widened it: A, not D nor the person.
    const entries = await runInDurableObject(stub(d.id), (_instance, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 50).map((r) => r.entry),
    );
    expect(
      entries.filter((e) => e.what === "grant").map((e) => e.by?.id),
    ).toEqual([a.id, a.id]);
    // An end its person set stays: A brings it sooner, and can't put it off or lift it.
    const person = await principalSeal("person", "session");
    const hour = Date.now() + 3_600_000;
    expect(
      (
        await send(d.id, person, "PUT", "/grant", {
          version: 1,
          grant: { ...C_GRANT, expiresAt: hour },
        })
      ).status,
    ).toBe(200);
    for (const expiresAt of [null, hour + 60_000]) {
      const lifted = await send(d.id, seal, "PUT", "/grant", {
        version: 2,
        grant: { ...C_GRANT, expiresAt },
      });
      expect([lifted.status, field(lifted.body, "type")]).toEqual([
        403,
        "end-kept",
      ]);
    }
    expect(
      (
        await send(d.id, seal, "PUT", "/grant", {
          version: 2,
          grant: { ...C_GRANT, expiresAt: hour - 60_000 },
        })
      ).status,
    ).toBe(200);
    // And D does nothing to the grant of the one above it.
    expect(
      (
        await send(a.id, await sealOf(d), "PUT", "/grant", {
          version: 0,
          grant: C_GRANT,
        })
      ).status,
    ).toBe(403);
  });

  it("does nothing to an agent above it, nor once its person no longer owns the organization", async () => {
    const a = await ofOrg("a", A_GRANT);
    const d = await make(ACCOUNTS.org, await sealOf(a), "d", A_GRANT);
    const below = await sealOf(d);
    for (const [method, path, body] of [
      ...STARTS,
      ["PUT", "/stop", null] as const,
    ])
      expect((await send(a.id, below, method, path, body)).status, path).toBe(
        path === "/retire" ? 403 : 404,
      );
    const c = await ofOrg("c", C_GRANT);
    await setMembers("org", ["stranger"], ["person"]);
    expect((await send(c.id, await sealOf(a), "PUT", "/stop")).status).toBe(
      404,
    );
  });

  it("adopts a sibling a person made as its own report, never one above it (#105)", async () => {
    const a = await ofOrg("a", A_GRANT);
    const b = await ofOrg("b", B_GRANT);
    const aSeal = await sealOf(a);
    const adopted = await send(b.id, aSeal, "PUT", "/creator", {
      creatorId: a.id,
    });
    expect([adopted.status, field(adopted.body, "chain")]).toEqual([
      200,
      [a.id, ACCOUNTS.person],
    ]);
    // Again, nothing changes.
    expect(
      (await send(b.id, aSeal, "PUT", "/creator", { creatorId: a.id })).status,
    ).toBe(200);
    // b, under a now and without agents: write, adopts nothing; nor does a adopt itself.
    expect(
      (
        await send(a.id, await sealOf(b), "PUT", "/creator", {
          creatorId: b.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (await send(a.id, aSeal, "PUT", "/creator", { creatorId: a.id })).status,
    ).toBe(403);
    // One it made can't take it from above.
    const d = await make(ACCOUNTS.org, aSeal, "d", A_GRANT);
    expect(
      (
        await send(a.id, await sealOf(d), "PUT", "/creator", {
          creatorId: d.id,
        })
      ).status,
    ).toBe(403);
  });

  it("adopting keeps the ceiling a person set on the adopted, under a wider adopter (#105)", async () => {
    // The person gives the adopter everything, and b only B_GRANT: b's ceiling.
    const a = await ofOrg("a", {
      ...A_GRANT,
      scopes: { contents: "write", issues: "write", agents: "write" },
      repos: "all",
    });
    const b = await ofOrg("b", B_GRANT);
    const aSeal = await sealOf(a);
    expect(
      (await send(b.id, aSeal, "PUT", "/creator", { creatorId: a.id })).status,
    ).toBe(200);
    const person = await principalSeal("person", "session");
    const held = await send(b.id, person, "GET", "/grant");
    expect([
      field(held.body, "grant"),
      field(held.body, "chosen", "grant"),
      field(held.body, "chosen", "by"),
    ]).toEqual([B_GRANT, B_GRANT, ACCOUNTS.person]);
    // Its new creator widens it past the person's choice: refused; within it, fine.
    const wider = await send(b.id, aSeal, "PUT", "/grant", {
      version: 0,
      grant: { ...B_GRANT, repos: [501, 502, 503] },
    });
    expect([wider.status, field(wider.body, "type")]).toEqual([403, "chosen"]);
    const narrower = await send(b.id, aSeal, "PUT", "/grant", {
      version: 0,
      grant: { ...B_GRANT, repos: [501] },
    });
    expect(narrower.status).toBe(200);
  });

  it("is one among a person's own agents too (#105)", async () => {
    const seal = await principalSeal("person", "session");
    const a = await make(ACCOUNTS.person, seal, "a", A_GRANT);
    const c = await make(ACCOUNTS.person, seal, "c", C_GRANT);
    // c has no agents: write: it's no deputy of a.
    expect((await send(a.id, await sealOf(c), "PUT", "/stop")).status).toBe(
      404,
    );
    expect((await send(c.id, await sealOf(a), "PUT", "/stop")).status).toBe(
      200,
    );
  });

  it("among a person's own agents, sets a sibling's grant wider than its own (#105)", async () => {
    // The person makes m, then sets its grant to none: no choice holds what m, or the agents it
    // makes, give.
    const person = await principalSeal("person", "session");
    const m = await make(ACCOUNTS.person, person, "m", {
      ...A_GRANT,
      repos: "all",
    });
    const unchosen = await send(m.id, person, "PUT", "/grant", {
      version: 0,
      grant: null,
    });
    expect(unchosen.status).toBe(200);
    const mSeal = await sealOf(m);
    // d, the deputy: agents: write in 501 alone; s, its sibling, reads 501.
    const d = await make(ACCOUNTS.person, mSeal, "d", A_GRANT);
    const s = await make(ACCOUNTS.person, mSeal, "s", C_GRANT);
    const wider: Agents.Grant = {
      ...A_GRANT,
      scopes: { contents: "write", issues: "write" },
      repos: [501, 502, 503],
      makesRepos: true,
    };
    const widened = await send(s.id, await sealOf(d), "PUT", "/grant", {
      version: 0,
      grant: wider,
    });
    expect([widened.status, field(widened.body, "version")]).toEqual([200, 1]);
    const held = await send(s.id, person, "GET", "/grant");
    expect([field(held.body, "grant"), field(held.body, "chosen")]).toEqual([
      wider,
      null,
    ]);
  });
});

describe("which of an organization's agents a viewer may read the budget of, asked in bulk at the organization", () => {
  // rev-auth's cases on githost#51: the bulk answer must be requireBudgetReader's at each agent.
  it("answers as GET /budget/reader does at each agent, for (a)–(e), one who left and a lapsed deputy", async () => {
    // The stranger makes s while an owner (only owners make an organization's agents), then is a
    // member only.
    const a = await ofOrg("a", A_GRANT);
    const c = await ofOrg("c", C_GRANT);
    const sub = await make(ACCOUNTS.org, await sealOf(a), "sub", C_GRANT);
    expect((await construct("stranger")).status).toBe(201);
    await setMembers("org", ["person", "stranger"], ["person", "stranger"]);
    const s = await make(
      ACCOUNTS.org,
      await principalSeal("stranger", "session"),
      "s",
      C_GRANT,
    );
    await setMembers("org", ["person"], ["person", "stranger"]);
    const own = await make(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "own",
      C_GRANT,
    );
    const org = [a.id, c.id, sub.id, s.id];
    const asked = [...org, own.id, 2 ** 40 + 999_999];
    const bulk = async (seal: string): Promise<unknown> => {
      const answer = await send(
        ACCOUNTS.org,
        seal,
        "GET",
        "/budget/readers?ids=" + asked.join(","),
      );
      expect(answer.status).toBe(200);
      return field(answer.body, "readers");
    };
    // The same viewer asked at each of the organization's agents in turn.
    const oneByOne = async (seal: string): Promise<number[]> => {
      const readers: number[] = [];
      for (const id of org) {
        const answer = await send(id, seal, "GET", "/budget/reader");
        if (field(answer.body, "reader") === true) readers.push(id);
      }
      return readers;
    };
    const viewers = async () => ({
      person: await principalSeal("person", "session"),
      stranger: await principalSeal("stranger", "session"),
      a: await sealOf(a),
      c: await sealOf(c),
      sub: await sealOf(sub),
    });
    const expectAll = async (
      want: Record<keyof Awaited<ReturnType<typeof viewers>>, number[]>,
    ) => {
      for (const [who, seal] of Object.entries(await viewers())) {
        const expected = want[who as keyof typeof want];
        expect(await oneByOne(seal), who).toEqual(expected);
        expect(await bulk(seal), who).toEqual(expected);
      }
    };
    await expectAll({
      // (c) in the chain of all it made, (d) an owner of the rest; never its own agent here.
      person: org,
      // (c) a member who made s, and nothing else: no owner.
      stranger: [s.id],
      // (a) itself, (c) sub, which it made, (e) a deputy of c and s.
      a: org,
      // (a) only: no agents: write, so no deputy.
      c: [c.id],
      // (a) only: no deputy, and a is above it.
      sub: [sub.id],
    });
    // The stranger leaves the organization: nothing over the agent it made there.
    await setMembers("org", ["person"], ["person"]);
    await expectAll({
      person: org,
      stranger: [],
      a: org,
      c: [c.id],
      sub: [sub.id],
    });
    // The deputy lapses: its person no longer owns the organization. It keeps what it made (c),
    // and its person keeps the chains it heads, as a member, but no longer the stranger's s.
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    await expectAll({
      person: [a.id, c.id, sub.id],
      stranger: [s.id, a.id, c.id, sub.id].sort(
        (x, y) => org.indexOf(x) - org.indexOf(y),
      ),
      a: [a.id, sub.id],
      c: [c.id],
      sub: [sub.id],
    });
  });

  it("refuses an empty list, too many ids, and ids that aren't ids", async () => {
    const seal = await principalSeal("person", "session");
    const many = Array.from({ length: 101 }, (_, i) => String(i + 1)).join(",");
    for (const ids of ["", many, "1,x", "0"])
      expect(
        (await send(ACCOUNTS.org, seal, "GET", "/budget/readers?ids=" + ids))
          .status,
        ids.slice(0, 10),
      ).toBe(422);
  });
});
