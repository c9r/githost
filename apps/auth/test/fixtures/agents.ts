// The agents, tree, runner and connector aspects' contract fixtures.

import type * as Agents from "../../src/agents/agents.ts";
import type * as Connector from "../../src/connector/connector.ts";
import type * as Runner from "../../src/runner/runner.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const agentKey: Agents.Key = {
  accountId: ACCOUNTS.agent,
  ownerId: ACCOUNTS.person,
  name: "scout",
  login: "mona/scout",
  revoked: false,
};

const create = {
  name: "a person creates an agent",
  method: "POST",
  route: "/agents",
  path: "/agents",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "builder", displayName: null, budget: null, grant: null },
  status: 201,
  answer: {
    agent: {
      accountId: ACCOUNTS.agent + 1,
      ownerId: ACCOUNTS.person,
      name: "builder",
      login: "mona/builder",
      revoked: false,
    },
    token: {
      token: "ghp_",
      view: {
        accountId: ACCOUNTS.agent + 1,
        tokenId: "t1",
        kind: "p",
        name: "first",
        full: true,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: 0,
      },
    },
  },
  match: [],
} satisfies Fixture<Agents.CreateBody, Agents.Created>;

const createTaken = {
  name: "an agent's name taken among its owner's live agents is refused",
  method: "POST",
  route: "/agents",
  path: "/agents",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "scout", displayName: null, budget: null, grant: null },
  status: 422,
  answer: { type: "already_exists", message: "mona/scout already exists" },
  match: ["type"],
} satisfies Fixture<Agents.CreateBody, Agents.Created>;

const createElsewhere = {
  name: "someone else can't create an agent of mine",
  method: "POST",
  route: "/agents",
  path: "/agents",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { name: "spy", displayName: null, budget: null, grant: null },
  status: 403,
  answer: { message: "Forbidden" },
  match: ["message"],
} satisfies Fixture<Agents.CreateBody, Agents.Created>;

const list = {
  name: "a person lists their agents",
  method: "GET",
  route: "/agents",
  path: "/agents?limit=30",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    agents: [
      {
        key: agentKey,
        displayName: "scout",
        createdAt: 0,
        creatorId: ACCOUNTS.person,
        creatorLeft: false,
        session: { state: "none", since: null, session: null },
        usage: null,
        budget: null,
      },
    ],
    next: null,
    total: 1,
  },
  match: ["next", "total"],
} satisfies Fixture<null, Agents.Page>;

const retire = {
  name: "an agent's person owner retires it",
  method: "POST",
  route: "/retire",
  path: "/retire",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { reason: null },
  status: 202,
  answer: null,
  match: [],
} satisfies Fixture<Agents.RetireBody, null>;

const child = {
  name: "auth records a child at its creator",
  method: "POST",
  route: "/tree/children",
  path: "/tree/children",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "person" },
  body: { childId: ACCOUNTS.agent },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Agents.ChildBody, null>;

const runnerView: Runner.View = {
  id: "r1",
  name: "laptop",
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: ACCOUNTS.person,
  lastUsedAt: null,
  revokedAt: null,
};

const register = {
  name: "a person registers a runner",
  method: "POST",
  route: "/runners",
  path: "/runners",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "laptop", kind: "local", capacity: null },
  status: 201,
  answer: { runner: runnerView, token: "ghn_" },
  match: [],
} satisfies Fixture<Runner.CreateBody, Runner.Created>;

const capacity = {
  name: "a capacity past 64 is refused",
  method: "PUT",
  route: "/runners/:id/capacity",
  path: "/runners/r1/capacity",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { capacity: 65 },
  status: 422,
  answer: { type: "invalid", message: "capacity is 1 to 64" },
  match: ["type"],
} satisfies Fixture<Runner.Capacity, Runner.View>;

const verifyRunner = {
  name: "a runner's credential verifies to runner claims",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: null,
  status: 200,
  answer: { seal: "", runner: "r1", ownerId: ACCOUNTS.person },
  match: ["runner", "ownerId"],
} satisfies Fixture<null, Runner.Verified>;

const pick = {
  name: "the owner picks a runner for its agent's session",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: { agentId: ACCOUNTS.agent, runner: null },
  status: 200,
  answer: { picked: false, why: "none" },
  match: ["picked", "why"],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const code = {
  name: "auth's consent makes a code at the person",
  method: "POST",
  route: "/connector/codes",
  path: "/connector/codes",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "consent", for: "person" },
  body: {
    clientId: "https://client.example/metadata.json",
    clientName: "Client",
    redirectUri: "http://127.0.0.1:33418/callback",
    scopes: ["mcp"],
    resource: "http://127.0.0.1:8787/mcp",
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  },
  status: 201,
  answer: { code: "", expiresAt: 0 },
  match: [],
} satisfies Fixture<Connector.CodeBody, Connector.Code>;

const narrowed: Agents.Grant = {
  scopes: { contents: "read" },
  repos: [7],
  refs: null,
  paths: null,
  expiresAt: null,
};

const narrowGrant = {
  name: "an agent's person owner narrows its grant: the version goes up",
  method: "PUT",
  route: "/grant",
  path: "/grant",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { grant: narrowed },
  status: 200,
  answer: { grant: narrowed, version: 1 },
  match: ["grant", "version"],
} satisfies Fixture<Agents.GrantBody, Agents.GrantView>;

const widenGrant = {
  name: "a grant wider than the one it replaces is refused, naming the excess",
  method: "PUT",
  route: "/grant",
  path: "/grant",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { grant: { ...narrowed, scopes: { contents: "write" } } },
  status: 422,
  answer: {
    type: "invalid",
    message: "grant: wider than the agent's (contents: write)",
  },
  match: ["type"],
} satisfies Fixture<Agents.GrantBody, Agents.GrantView>;

const treeNear = {
  name: "an agent's tree, to its person owner: its chain, and its grant because the owner is near",
  method: "GET",
  route: "/tree",
  path: "/tree",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    accountId: ACCOUNTS.agent,
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    retiredAt: null,
    cascade: null,
    stopped: null,
    grant: {
      grant: {
        scopes: { contents: "read" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
      },
      version: 0,
    },
    narrowed: [],
    narrowedMore: false,
  },
  match: ["accountId", "creatorId", "chain", "grant", "narrowed"],
} satisfies Fixture<null, Agents.Tree>;

const treeFar = {
  name: "an agent's tree, to someone not near: no grant and no narrowings",
  method: "GET",
  route: "/tree",
  path: "/tree",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: null,
  status: 200,
  answer: {
    accountId: ACCOUNTS.agent,
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    retiredAt: null,
    cascade: null,
    stopped: null,
  },
  match: ["accountId", "creatorId", "chain", "grant", "narrowed"],
} satisfies Fixture<null, Agents.Tree>;

const AGENTS_FIXTURES = {
  treeNear,
  treeFar,
  narrowGrant,
  widenGrant,
  create,
  createTaken,
  createElsewhere,
  list,
  retire,
  child,
  register,
  capacity,
  verifyRunner,
  pick,
  code,
};

export { AGENTS_FIXTURES };
