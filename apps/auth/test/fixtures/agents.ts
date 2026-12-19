// The agents, tree and connector aspects' contract fixtures (the runner's are runner.ts).

import type * as Agents from "../../src/agents/agents.ts";
import type * as Connector from "../../src/connector/connector.ts";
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
    chain: [ACCOUNTS.person],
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
        agentsOrg: null,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: 0,
        madeBy: ACCOUNTS.person,
        madeWith: "signed-in",
        ownHands: false,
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
        goal: null,
        stop: null,
        changedAt: 0,
        readyForYou: false,
        path: "",
        depth: 0,
        created: 0,
      },
    ],
    next: null,
    total: 1,
  },
  match: ["next", "total"],
} satisfies Fixture<null, Agents.Page>;

const tree = {
  name: "a person lists their agents as a tree, each with its depth and how many it made",
  method: "GET",
  route: "/agents",
  path: "/agents?tree=1&depth=2",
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
        goal: null,
        stop: null,
        changedAt: 0,
        readyForYou: false,
        path: "",
        created: 0,
        depth: 1,
        children: 0,
        mayStart: true,
      },
    ],
    next: null,
  },
  match: ["next"],
} satisfies Fixture<null, Agents.TreePage>;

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

const replaceTokens = {
  name: "an agent's person owner replaces its every token with one",
  method: "POST",
  route: "/tokens/replace",
  path: "/tokens/replace",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 201,
  answer: {
    agent: agentKey,
    token: {
      token: "ghp_",
      view: {
        ...create.answer.token.view,
        accountId: ACCOUNTS.agent,
        name: "replacement",
      },
    },
  },
  match: ["agent"],
} satisfies Fixture<null, Agents.Replaced>;

const child = {
  name: "auth records a child at its creator",
  method: "POST",
  route: "/tree/children",
  path: "/tree/children",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "person" },
  body: { childId: ACCOUNTS.agent, tokenId: null },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Agents.ChildBody, null>;

const narrow = {
  name: "only an agent's own creator narrows it with its grant",
  method: "POST",
  route: "/tree/narrow",
  path: "/tree/narrow",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "stranger" },
  body: {
    chosen: {
      by: ACCOUNTS.person,
      at: 1_700_000_000_000,
      grant: {
        scopes: {},
        repos: [],
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
    },
    version: 1,
  },
  status: 403,
  answer: {
    type: "forbidden",
    message: "Only the agent's creator narrows it with its own grant",
  },
  match: [],
} satisfies Fixture<Agents.NarrowBody, unknown>;

const making = {
  name: "only an agent makes a child at its own object",
  method: "POST",
  route: "/tree/making",
  path: "/tree/making",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "person" },
  body: {
    childId: ACCOUNTS.agent,
    grant: {
      scopes: {},
      repos: [],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    },
    budget: null,
  },
  status: 403,
  answer: { type: "forbidden", message: "Only an agent makes an agent here" },
  match: [],
} satisfies Fixture<Agents.MakingBody, unknown>;

const rechain = {
  name: "only an agent's own creator moves it up its tree",
  method: "POST",
  route: "/tree/rechain",
  path: "/tree/rechain",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "stranger" },
  body: { to: ACCOUNTS.org, chain: [ACCOUNTS.org] },
  status: 403,
  answer: {
    type: "forbidden",
    message: "Only the agent's creator moves it up",
  },
  match: [],
} satisfies Fixture<Agents.RechainBody, unknown>;

const markListed = {
  name: "an agent marks its row in its owner's list, which must have made it",
  method: "PUT",
  route: "/agents/listed",
  path: "/agents/listed",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "tree", for: "agent" },
  body: {
    revoked: true,
    retired: false,
    creatorId: ACCOUNTS.person,
    at: 1_700_000_000_000,
  },
  status: 404,
  answer: { type: "not-found", message: "Not Found" },
  match: [],
} satisfies Fixture<Agents.ListedMark, unknown>;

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
  makesRepos: false,
};

const narrowGrant = {
  name: "an agent's person owner narrows its grant: the version goes up",
  method: "PUT",
  route: "/grant",
  path: "/grant",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { grant: narrowed, version: 0 },
  status: 200,
  answer: { grant: narrowed, version: 1 },
  match: ["grant", "version"],
} satisfies Fixture<Agents.GrantBody, Agents.GrantView>;

const staleGrant = {
  name: "a grant set on a version that has changed is refused",
  method: "PUT",
  route: "/grant",
  path: "/grant",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { grant: { ...narrowed, scopes: { contents: "write" } }, version: 7 },
  status: 409,
  answer: {
    type: "grant-changed",
    message:
      "This agent's grant changed since you read it (version 0 now, not 7): read it again",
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
    ownerId: ACCOUNTS.person,
    retired: null,
    cascade: null,
    stopped: null,
    grant: {
      grant: {
        scopes: { contents: "read" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
      version: 0,
    },
    narrowed: [],
    narrowedMore: false,
  },
  match: ["accountId", "creatorId", "chain", "ownerId", "grant", "narrowed"],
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
    ownerId: ACCOUNTS.person,
    retired: null,
    cascade: null,
    stopped: null,
  },
  match: ["accountId", "creatorId", "chain", "ownerId", "grant", "narrowed"],
} satisfies Fixture<null, Agents.Tree>;

const adopt = {
  name: "its owner adopts an agent: its creator and the chain it heads",
  method: "PUT",
  route: "/creator",
  path: "/creator",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { creatorId: ACCOUNTS.person },
  status: 200,
  answer: {
    accountId: ACCOUNTS.agent,
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
  },
  match: ["accountId", "creatorId", "chain"],
} satisfies Fixture<Agents.CreatorBody, Agents.Adopted>;

const memberLeft = {
  name: "a member left the organization: its walk of their tokens starts",
  method: "POST",
  route: "/agents/member-left",
  path: "/agents/member-left",
  account: "org",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "member-left",
    for: "person",
  },
  body: { memberId: ACCOUNTS.person, at: 1_000 },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Agents.MemberLeftBody, null>;

const rebuild = {
  name: "a site administrator restores a person's agent from a backup, its grant to come",
  method: "POST",
  route: "/agents/restore",
  path: "/agents/restore",
  account: "person",
  caller: { kind: "service", iss: "api", purpose: "admin", for: "admin" },
  body: {
    name: "builder",
    displayName: "Builder",
    creator: "mona",
    grant: "pending",
    token: false,
  },
  status: 201,
  answer: {
    agent: {
      accountId: ACCOUNTS.agent + 1,
      ownerId: ACCOUNTS.person,
      name: "builder",
      login: "mona/builder",
      revoked: false,
    },
    token: null,
    report: { creator: "ok", grant: "pending" },
  },
  match: ["token", "report"],
} satisfies Fixture<Agents.RebuildBody, Agents.Rebuilt>;

const placeholder = {
  name: "an owner makes a placeholder for an identity from before githost",
  method: "POST",
  route: "/agents/placeholders",
  path: "/agents/placeholders",
  account: "org",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "sweep-account", createdAt: Date.UTC(2025, 5, 1) },
  status: 201,
  answer: {
    agent: {
      accountId: ACCOUNTS.agent + 1,
      ownerId: ACCOUNTS.org,
      name: "sweep-account",
      login: "octo-org/sweep-account",
      revoked: false,
    },
    created: true,
  },
  match: ["created"],
} satisfies Fixture<Agents.PlaceholderBody, Agents.PlaceholderMade>;

const AGENTS_FIXTURES = {
  replaceTokens,
  adopt,
  memberLeft,
  treeNear,
  treeFar,
  narrowGrant,
  staleGrant,
  create,
  createTaken,
  createElsewhere,
  rebuild,
  placeholder,
  list,
  tree,
  retire,
  child,
  making,
  narrow,
  rechain,
  markListed,
  code,
};

export { AGENTS_FIXTURES };
