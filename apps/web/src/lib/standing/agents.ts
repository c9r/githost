// What each agent last said it's on, for the agents whose statuses this viewer may read: the
// repository owner's and their own. Statuses sit with the account an agent belongs to, so an agent
// of anyone else's isn't seen here; where an issue file assigns it a card, the page still names it.
//
// Statuses themselves are repo's status aspect, which isn't on this branch yet: until it is, no
// agent has said anything, which is also how every repository begins.

import type { Services } from "../services/request";
import type { AgentNow } from "./standing";

export interface AgentsNow {
  readonly agents: readonly AgentNow[];
  /** There are agents past the page read. */
  readonly more: boolean;
}

export async function agentsNow(
  _s: Services,
  _repoId: number,
): Promise<AgentsNow> {
  return { agents: [], more: false };
}
