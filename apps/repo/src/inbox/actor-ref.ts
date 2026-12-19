// Who caused a notification, as the Inbox keeps it. The one place that says whether an account is an
// agent, for every sender of a delivery and for the Inbox as it reads one.
import { isAgentId, isBuiltinBot } from "@githost/directory/read";
import type * as Inbox from "./inbox.ts";

/**
 * The account `accountId` as a notification's actor. An agent's ids have a range of their own, so its
 * id says what it is; `ownerId` only adds who made it. A sender that knows just the id (a commit's
 * author) passes null: an unknown owner, never a person. A front names the owner with the agent.
 */
function actorRef(accountId: number, ownerId: number | null): Inbox.ActorRef {
  return {
    accountId,
    kind:
      isAgentId(accountId) || isBuiltinBot(accountId) || ownerId !== null
        ? "Bot"
        : "User",
    ownerId,
  };
}

export { actorRef };
