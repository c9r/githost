// The claude aspect's contract fixtures: giving, seeing and removing the Claude key an account's
// agents run on, and the engine asking to spend on it. The key here is a stand-in.
import type * as Claude from "../../src/claude/claude.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const give = {
  name: "a person gives a Claude key, and isn't shown it back",
  method: "PUT",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { key: "sk-ant-stand-in-a" },
  status: 200,
  answer: {
    key: { kind: "key", addedBy: ACCOUNTS.person, addedAt: 0 },
    containers: true,
    tokens: false,
  },
  match: [],
} satisfies Fixture<Claude.KeyBody, Claude.KeyAnswer>;

const giveElsewhere = {
  name: "someone else can't give my agents a Claude key",
  method: "PUT",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { key: "sk-ant-stand-in-a" },
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<Claude.KeyBody, Claude.KeyAnswer>;

const none = {
  name: "a person with no Claude key is told there's none",
  method: "GET",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { key: null, containers: true, tokens: false },
  match: ["key", "containers"],
} satisfies Fixture<null, Claude.KeyAnswer>;

const remove = {
  name: "removing a Claude key that isn't there is no error",
  method: "DELETE",
  route: "/claude-key",
  path: "/claude-key",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const spend = {
  name: "an agent with no container here spends nothing",
  method: "POST",
  route: "/claude/spend",
  path: "/claude/spend",
  account: "person",
  caller: {
    kind: "service",
    iss: "engine",
    purpose: "container",
    for: "agent",
  },
  body: null,
  status: 200,
  answer: {
    may: false,
    why: "agent",
    message: "This agent is revoked, or has no container here",
  },
  match: ["may", "why"],
} satisfies Fixture<null, Claude.Spend>;

/** The engine's claim for the person's agent, which has no container runner in the replay. */
const ENGINE = {
  kind: "service",
  iss: "engine",
  purpose: "container",
  for: "agent",
} as const;

const loginStanding = {
  name: "an agent with no container here may not hold its person's login",
  method: "POST",
  route: "/claude-login/standing",
  path: "/claude-login/standing",
  account: "person",
  caller: ENGINE,
  body: null,
  status: 200,
  answer: { may: false, agent: null },
  match: ["may", "agent"],
} satisfies Fixture<null, Claude.LoginStanding>;

const CLAUDE_FIXTURES = {
  give,
  giveElsewhere,
  none,
  remove,
  spend,
  loginStanding,
};

export { CLAUDE_FIXTURES };
