// The agents aspect: an owner's agents, kept in the owner's own object. An owned agent has no
// directory row: its name is UNIQUE among the owner's live agents, and its id comes from a block
// the owner takes from the directory (design/directory.md). This file holds the aspect's wire types;
// the agent pages and creation join it with their contract group.

/** GET /agents/:name's answer: the live agent `owner/name` names. */
interface AgentsKey {
  readonly accountId: number;
  readonly ownerId: number;
  /** The name within its owner. */
  readonly name: string;
  /** `owner/name`, as mentions and URLs write it. */
  readonly login: string;
  readonly revoked: boolean;
}

export type { AgentsKey as Key };
