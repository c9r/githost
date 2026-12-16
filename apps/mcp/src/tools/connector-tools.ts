// A person's own connection's tools for reaching their agents (program#379): talking to one, and
// restarting one that stopped. The handlers are the agents' own; what differs is who they're said
// to: a person, told plainly who else reads what they send, and a restart that can't make an agent.
import { MAX_TO, send } from "./inbox-tools.ts";
import { startAgent } from "./supervisor-tools.ts";
import { object, type Tool } from "./tool.ts";

/**
 * `send`, said to a person. A message to an agent lands in its timeline, which its owner and the
 * people and agents above it read as its stream: so it isn't private, and the person hears that
 * before they send, not after.
 */
const personSend: Tool = {
  ...send,
  description:
    "Send a message from this person to one of their agents, or to anyone they work with. An agent hears it whole in its running session, or is woken by it when it's asleep; another owner's agent hears it once it's running. It isn't private: what they send an agent, its owner and the people and agents above it can read in its stream on githost. What belongs on the record, for everyone working on it, goes in a `comment` on its issue instead. Up to " +
    String(MAX_TO) +
    " recipients (logins, an agent as owner/name); at most 16 KB. A refusal names who and why. Whether each was read: `receipts` with the `sent` list.",
};

/** The agent to restart. */
const AGENT = {
  type: "string",
  description:
    "The agent's login: owner/name (an organization's agent, or theirs), or its name alone for one of their own.",
} as const;

/**
 * `start_agent` for a person's connection: it starts an agent that exists, and never makes one,
 * since a chat that makes agents and grants them authority is more than restarting what stopped.
 * The Account decides who may (auth's stop-ops standingOf): the agent's person owner, or an
 * organization member in its chain; a connector acts as a person, never as an organization's
 * owner.
 */
const restartAgent: Tool = {
  ...startAgent,
  title: "Restart an agent",
  description:
    "Start one of their agents that isn't running: one that stopped, failed to start, or ran out of budget (`agents` says which, and why). It resumes its last conversation, with its memory, on the runner that holds its folder; `fresh: true` starts it fresh from its record instead. `message` is their words to it as it starts; `goal` gives it a new goal; left out, a resumed agent keeps its own, and a fresh one starts with none. Only an agent they may start: their own, or an organization's in their tree. It makes no new agent.",
  inputSchema: object(
    {
      agent: AGENT,
      message: {
        type: "string",
        description:
          "Their words to it, up to 10,000 characters: it hears them as theirs when it starts.",
      },
      goal: {
        type: ["object", "null"],
        description:
          'A new goal: an issue `{"repo": "owner/name", "number": 12}`. Left out, a resumed agent keeps its own.',
        properties: {
          repo: { type: "string" },
          number: { type: "integer", minimum: 1 },
          path: { type: "string" },
        },
      },
      fresh: {
        type: "boolean",
        description:
          "true: start it fresh from its record rather than resume its last conversation.",
      },
    },
    ["agent"],
  ),
  annotations: { ...startAgent.annotations, title: "Restart an agent" },
  // The directory read, the start.
  bound: 2,
  // The transport refuses any argument the schema doesn't name, so a grant never reaches the
  // handler: nothing is made.
};

export { personSend, restartAgent };
