// The claude aspect's contract fixtures: the engine asking what an agent's container may do with its owner's Claude
// credential.
import type * as Claude from "../../src/claude/claude.ts";
import type { Fixture } from "./fixture.ts";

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
  spend,
  loginStanding,
};

export { CLAUDE_FIXTURES };
