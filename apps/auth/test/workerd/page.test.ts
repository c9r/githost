// What an agent's page reads of its Account in one call (GET /page): for each kind of caller, every
// part is exactly what its own route answers them, or the status it refuses them with, and one part
// refused leaves the others. Who the caller is to the agent is asked of the organization's Tenant once.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type * as Agents from "../../src/agents/agents.ts";
import type * as Page from "../../src/page/page.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  setMembers,
} from "./replay.ts";

const GRANT: Agents.Grant = {
  scopes: { contents: "write" },
  repos: [501],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const DEPUTY: Agents.Grant = {
  ...GRANT,
  scopes: { contents: "write", agents: "write" },
};

/** Each part, and the route whose answer it is. */
const PARTS = {
  account: "/",
  tree: "/tree",
  grant: "/grant",
  goal: "/goal",
  sessions: "/session/list?limit=10",
  budget: "/budget?limit=1",
  tokens: "/tokens",
} as const satisfies Record<Exclude<keyof Page.View, "may">, string>;

interface Agent {
  readonly id: number;
  readonly token: string;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Response> {
  return await env.AccountDomain.getByName(
    Account.objectName({ accountId: id }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

/** The organization's person makes an agent of it. */
async function ofOrg(name: string, grant: Agents.Grant): Promise<Agent> {
  const response = await send(
    ACCOUNTS.org,
    await principalSeal("person", "session"),
    "POST",
    "/agents",
    { name, displayName: null, budget: null, grant },
  );
  expect(response.status).toBe(201);
  const made = await response.json<Agents.Created>();
  return { id: made.agent.accountId, token: made.token.token };
}

async function sealOf(agent: Agent): Promise<string> {
  const response = await send(agent.id, agent.token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  return (await response.json<{ readonly seal: string }>()).seal;
}

async function pageOf(
  id: number,
  seal: string,
  query = "?sessions=10&ledger=1&tokens=1",
): Promise<Page.View> {
  const response = await send(id, seal, "GET", "/page" + query);
  expect(response.status).toBe(200);
  return response.json<Page.View>();
}

/** The same parts, each from its own route. */
async function apart(
  id: number,
  seal: string,
): Promise<Record<string, unknown>> {
  const parts: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(PARTS)) {
    const response = await send(id, seal, "GET", path);
    const body = await response.json();
    parts[name] = response.ok ? { value: body } : { refused: response.status };
  }
  return parts;
}

const refusedOf = (page: Omit<Page.View, "may">): string[] =>
  Object.entries(page).flatMap(([name, part]: [string, unknown]) =>
    typeof part === "object" && part !== null && "refused" in part
      ? [name]
      : [],
  );

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
});

describe("GET /page", () => {
  it("answers each part as its own route does, to everyone who may ask", async () => {
    const agent = await ofOrg("worker", GRANT);
    const deputy = await ofOrg("deputy", DEPUTY);
    const sibling = await ofOrg("sibling", GRANT);
    // Whether someone is an administrator is asked of their own account.
    expect((await construct("stranger")).status).toBe(201);
    const callers: readonly (readonly [string, string, readonly string[]])[] = [
      [
        "its organization's owner",
        await principalSeal("person", "session"),
        [],
      ],
      ["itself", await sealOf(agent), []],
      ["a deputy", await sealOf(deputy), ["tokens"]],
      // Its organization's: the goal's sentence, as its status on the organization's Agents tab.
      [
        "an agent beside it",
        await sealOf(sibling),
        ["grant", "sessions", "budget", "tokens"],
      ],
      [
        "an administrator",
        await principalSeal("admin", "session"),
        ["goal", "sessions", "budget"],
      ],
      [
        "a stranger",
        await principalSeal("stranger", "session"),
        ["grant", "goal", "sessions", "budget", "tokens"],
      ],
    ];
    for (const [who, seal, refused] of callers) {
      const { may: _may, ...page } = await pageOf(agent.id, seal);
      expect(page, who).toEqual(await apart(agent.id, seal));
      expect(refusedOf(page), who).toEqual(refused);
    }
  });

  it("gives the goal's sentence to anyone in the agent's organization, and its brief only to those who answer for it", async () => {
    const agent = await ofOrg("worker", GRANT);
    const sibling = await ofOrg("sibling", GRANT);
    expect((await construct("stranger")).status).toBe(201);
    const owner = await principalSeal("person", "session");
    const set = await send(agent.id, owner, "PUT", "/goal", {
      goal: {
        sentence: "Ship the agents page",
        body: "The brief.",
        issue: { repository: "org/secret", number: 3 },
      },
    });
    expect(set.status, await set.text()).toBeLessThan(300);
    const goalOf = async (seal: string): Promise<unknown> => {
      const response = await send(agent.id, seal, "GET", "/goal");
      return response.ok ? await response.json() : response.status;
    };
    expect(await goalOf(owner)).toMatchObject({
      goal: {
        sentence: "Ship the agents page",
        body: "The brief.",
        issue: { number: 3 },
      },
    });
    // One of its organization's agents: the sentence alone; nothing about a repository it may not read.
    const beside = await sealOf(sibling);
    expect(await goalOf(beside)).toMatchObject({
      goal: {
        sentence: "Ship the agents page",
        body: null,
        issue: null,
        claim: null,
      },
      lastCall: null,
      mayCall: false,
    });
    expect((await pageOf(agent.id, beside)).goal).toMatchObject({
      value: { goal: { sentence: "Ship the agents page", body: null } },
    });
    // Anyone else, and the agent beside it once its person has left the organization: nothing.
    expect(await goalOf(await principalSeal("stranger", "session"))).toBe(404);
    await setMembers("org", [], []);
    expect(await goalOf(beside)).toBe(404);
  });

  it("gives a colleague no issue's reference in the sentence: none for an issue alone, the words after it otherwise", async () => {
    const agent = await ofOrg("worker", GRANT);
    const sibling = await ofOrg("sibling", GRANT);
    const owner = await principalSeal("person", "session");
    const beside = await sealOf(sibling);
    const issue = { repository: "org/secret", number: 3 };
    const sentenceFor = async (sentence: string): Promise<unknown> => {
      const set = await send(agent.id, owner, "PUT", "/goal", {
        goal: { sentence, body: "", issue },
      });
      expect(set.status, await set.text()).toBeLessThan(300);
      const read = await send(agent.id, beside, "GET", "/goal");
      expect(read.status).toBe(200);
      const { goal } = await read.json<{ goal: { sentence: unknown } }>();
      return goal.sentence;
    };
    // Set as the issue alone, as assigning it does (a session's goal of {repo, number} says its key).
    expect(await sentenceFor("org/secret#3")).toBeNull();
    expect(await sentenceFor("Org/Secret#3 — ")).toBeNull();
    expect(await sentenceFor("org/secret#3: fix the build")).toBe(
      "fix the build",
    );
    // Another issue's number, a mention further in, and the owner's own words: as written.
    expect(await sentenceFor("org/secret#34 first")).toBe(
      "org/secret#34 first",
    );
    expect(await sentenceFor("Fix org/secret#3 today")).toBe(
      "Fix org/secret#3 today",
    );
    expect(await sentenceFor("Fix the build")).toBe("Fix the build");
    // Whoever reads the issue reads the sentence as set.
    const whole = await send(agent.id, owner, "GET", "/goal");
    expect(await whole.json()).toMatchObject({
      goal: { sentence: "Fix the build", issue },
    });
    expect((await pageOf(agent.id, beside)).goal).toMatchObject({
      value: { goal: { sentence: "Fix the build", issue: null } },
    });
  });

  it("asks the organization who the caller is once, not once a part", async () => {
    const agent = await ofOrg("worker", GRANT);
    const asks = async () =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org))).filter(
        (s) => s.path === "/reach/members/which",
      ).length;
    const seal = await principalSeal("person", "session");
    const before = await asks();
    await pageOf(agent.id, seal);
    const once = await asks();
    // Who they are, and whether who made the agent is still there.
    expect(once - before).toBe(2);
    await apart(agent.id, seal);
    expect((await asks()) - once).toBeGreaterThan(2);
  });

  it("asks again at the next read: someone who left reads nothing more", async () => {
    const agent = await ofOrg("worker", GRANT);
    const seal = await principalSeal("person", "session");
    expect(refusedOf(await pageOf(agent.id, seal))).toEqual([]);
    await setMembers("org", [], []);
    expect(refusedOf(await pageOf(agent.id, seal))).toEqual([
      "grant",
      "goal",
      "sessions",
      "budget",
      "tokens",
    ]);
  });

  it("leaves the tokens out unless asked, and is refused whole for a person's account or a page past its limit", async () => {
    expect((await construct("agent")).status).toBe(201);
    const seal = await principalSeal("person", "session");
    expect((await pageOf(ACCOUNTS.agent, seal, "")).tokens).toBeNull();
    expect((await send(ACCOUNTS.person, seal, "GET", "/page")).status).toBe(
      404,
    );
    expect(
      (await send(ACCOUNTS.agent, seal, "GET", "/page?sessions=100000")).status,
    ).toBe(422);
  });

  it("says what each caller may do to the agent, by each act's own check", async () => {
    const agent = await ofOrg("worker", GRANT);
    const deputy = await ofOrg("deputy", DEPUTY);
    const sibling = await ofOrg("sibling", GRANT);
    expect((await construct("stranger")).status).toBe(201);
    const all = {
      goal: true,
      start: true,
      wake: true,
      stop: true,
      fund: true,
      give: false,
      revoke: true,
    };
    const none = {
      goal: false,
      start: false,
      wake: false,
      stop: false,
      fund: false,
      give: false,
      revoke: false,
    };
    const callers: readonly (readonly [string, string, Page.May])[] = [
      [
        "its organization's owner",
        await principalSeal("person", "session"),
        all,
      ],
      ["itself", await sealOf(agent), none],
      // A deputy runs it, and funds it out of its own budget, not from outside; it revokes none.
      [
        "a deputy",
        await sealOf(deputy),
        { ...all, fund: false, give: true, revoke: false },
      ],
      ["an agent beside it", await sealOf(sibling), none],
      ["an administrator", await principalSeal("admin", "session"), all],
      ["a stranger", await principalSeal("stranger", "session"), none],
    ];
    for (const [who, seal, may] of callers)
      expect((await pageOf(agent.id, seal)).may, who).toEqual(may);
    // As the act itself answers: refused where it says no, done where it says yes.
    const stop = async (seal: string) =>
      (await send(agent.id, seal, "PUT", "/stop", { why: "a test" })).status;
    expect(await stop(await sealOf(sibling))).toBe(404);
    expect(await stop(await principalSeal("person", "session"))).toBeLessThan(
      300,
    );
  });
});
