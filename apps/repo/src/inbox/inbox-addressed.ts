// What a line's reason says of who it's for: a retired agent's go to its heir (heir/), and one the
// account can't read yet waits for it to gain access (slots/).
import type * as Inbox from "./inbox.ts";

/**
 * Whether each reason says the line was addressed to the agent, by someone who'd want it heard. The
 * rest are what it followed, and its own affairs, which end with it.
 */
const ADDRESSED: Readonly<Record<Inbox.Reason, boolean>> = {
  assign: true,
  review_requested: true,
  mention: true,
  team_mention: true,
  delegated: true,
  next: true,
  goal_closed: true,
  message: true,
  key_ask: true,
  author: false,
  comment: false,
  state_change: false,
  ci_activity: false,
  manual: false,
  account: false,
  invitation: false,
  subscribed: false,
  watch: false,
  watch_done: false,
  hook: false,
  goal: false,
  budget: false,
  // About the agent, not to it: it ends with the agent it's about.
  stalled: false,
};

export { ADDRESSED };
