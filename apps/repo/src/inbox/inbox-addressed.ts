// What a line's reason says of who it's for: a retired agent's go to its heir (heir/), and one the
// account can't read yet waits for it to gain access (slots/). Read from github-shapes' one reasons
// table, never decided here.
import { REASONS } from "@githost/github-shapes/notifications";
import type * as Inbox from "./inbox.ts";

/**
 * Whether a reason says the line was addressed to the agent, by someone who'd want it heard. The
 * rest are what it followed, and its own affairs, which end with it.
 */
const addressed = (reason: Inbox.Reason): boolean => REASONS[reason].addressed;

export { addressed };
