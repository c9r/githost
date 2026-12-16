// The stop aspect's types: an agent's stop, at its own object. It applies to the agent, so it holds
// for every token of its own, with a session or without one, until someone who may lifts it.

/**
 * What someone stops or starts an agent as, weakest first: an agent above it in its chain; a person
 * who may run it (its person owner, one in its chain, a site administrator); an owner of the
 * organization that owns it.
 */
type StopRank = "agent" | "person" | "owner";

/** Who acts on an agent, and as what. */
interface StopStanding {
  readonly id: number;
  readonly login: string;
  readonly rank: StopRank;
}

/** A stop: when, and by whom. */
interface StopMark {
  readonly at: number;
  readonly by: StopStanding;
}

/** A stop as the agent's seal, its home Tenant and its page have it. */
interface StopFact {
  readonly at: number;
  /** The login of who stopped it, as it was then. */
  readonly by: string;
}

export type {
  StopFact as Fact,
  StopMark as Mark,
  StopRank as Rank,
  StopStanding as Standing,
};
