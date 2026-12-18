// The claude aspect's wire types: what a container's agent may do with its owner's Claude credential. The
// credential is the account's Codespaces secret (CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY), in its keys
// object (repo's codespaces-claude aspect), sealed to the engine: auth neither keeps it nor reads it.

/**
 * POST /claude-login/standing's answer: whether the container's agent may hold its person's login now. `agent` on a
 * refusal names the agent and its person when it's this account's, so its lease there can be let go.
 */
type ClaudeLoginStanding =
  | {
      readonly may: true;
      readonly agentId: number;
      readonly personId: number;
    }
  | {
      readonly may: false;
      readonly agent: {
        readonly agentId: number;
        readonly personId: number;
      } | null;
    };

/**
 * Whether this instance runs agents in its containers (AGENT_CONTAINERS). Off, no
 * start picks a container, and no container may call Claude.
 */
function containersOn(setting: string): boolean {
  return setting === "on";
}

/**
 * GET /claude, for the account's own people: whether this instance runs agents in its containers and, with `?agent=`,
 * whether that agent could run there now. Never anything of the credential but the name of one that isn't for it.
 */
interface ClaudeHere {
  readonly containers: boolean;
  /** null: no agent was named, or this instance runs no containers. */
  readonly credential:
    | { readonly state: "kept" | "none" }
    | { readonly state: "not-chosen"; readonly secret: string }
    | null;
}

/**
 * POST /claude/spend's answer: may this agent call Claude now, as auth sees it. It's asked for
 * every call, so an agent revoked stops at its next. A refusal's `message` is what
 * the agent's session shows. A spent budget is refused here too, once containers' spend is counted.
 */
type ClaudeSpend =
  | {
      readonly may: true;
      readonly ownerId: number;
      /** The agent the claim names: which of its owner's credentials are for it is the keys object's to say. */
      readonly agentId: number;
      /** What the agent hears if its owner keeps no credential, which api asks the keys object. */
      readonly noKey: string;
      /** The budget that let the call go, and takes what it costs; null: no call was named. */
      readonly budgetId: number | null;
    }
  | { readonly may: false; readonly why: string; readonly message: string };

/**
 * POST /claude/spend's body, for a message call: the id its use is counted under. Without one (a
 * container's start, a token count) nothing will be spent.
 */
interface ClaudeCall {
  readonly call: string;
}

export type {
  ClaudeHere as Here,
  ClaudeSpend as Spend,
  ClaudeCall as Call,
  ClaudeLoginStanding as LoginStanding,
};
export { containersOn };
