// The reach aspect's queued work: filling and refreshing members' logins (reach-logins-ops.ts),
// one bounded step at a time behind member_logins_state's mark; and telling auth a member left, so
// the credentials they made for the organization's agents end (rev-authority A2b); and an invitation's
// notice to the Inbox of whoever answers it (reach-invited-ops.ts).
import type { MemberLeftMessage } from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import { TOLD_AT_ONCE } from "./reach-askers.ts";
import * as AccessSetOps from "./access-set-ops.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as ReachInvitedOps from "./reach-invited-ops.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";

interface ReachLoginsMessage {
  readonly type: "reach/logins";
}

/** A member left at `at`: auth hears it on `githost-member-left`. Queued with the removal. */
interface ReachMemberLeftMessage {
  readonly type: "reach/member-left";
  readonly memberId: number;
  readonly at: number;
}

/** A role changed: the repositories holding an older answer are told, a page a message. */
interface ReachForgetMessage {
  readonly type: "reach/forget";
}

type ReachMessage =
  | ReachLoginsMessage
  | ReachMemberLeftMessage
  | ReachForgetMessage
  | AccessSetOps.WithdrawnMessage
  | AccessSetOps.MadeCopyMessage
  | ReachInvitedOps.InvitedMessage;

const reachPolicies: Queue.Policies<ReachMessage> = {
  "reach/logins": {
    kind: "must-not-be-lost",
    why: "Scheduled: a new member's login waits for it, and the daily sweep is how a rename reaches the order. The receiver never throws: a failed directory read queues its own successor a minute on, and a mark whose message was lost stops blocking after a day.",
    cost: 1,
  },
  "reach/member-left": {
    kind: "must-not-be-lost",
    why: "Queued in the removal's transaction: the only way auth hears that the tokens this member made for the organization's agents must end. A failed send throws, and the drain tries it again.",
    cost: 1,
  },
  "reach/forget": {
    kind: "must-not-be-lost",
    why: "Queued in the change's transaction, one page of repositories a message: until a repository is told, a removed member's reads of it go on for up to a minute. A failed call throws, and the drain tries it again.",
    cost: TOLD_AT_ONCE,
  },
  "reach/withdrawn": {
    kind: "must-not-be-lost",
    why: "Queued with the withdrawal mark, one page of its subtree a message: until the cascade clears the mark, the rows below it stay, refused by the mark but listed at their agents' homes. A step that throws leaves its cursor where it was, and the drain tries it again. Before the first page, it asks the directory for the paths of rows that lack one, at most PATHS_PAGE reads a message.",
    cost: AccessSetOps.PATHS_PAGE,
    // CASCADE_PAGE (50) rows a page: each row read with its mark, deleted with its indexes and audit entry.
    rows: { read: 200, written: 420 },
  },
  "reach/made-copy": {
    kind: "must-not-be-lost",
    why: "Queued as an agent another agent made first appears at its home, one page or one other owner's Tenant a message: lost, the agent lacks what its maker would have given it until someone gives it by hand. A failed call throws, and the drain tries it again.",
    cost: 1,
    // COPY_PAGE (25) rows a page, as POST /reach/agents/:accountId/like.
    rows: { read: 150, written: 220 },
  },
  "reach/invited": {
    kind: "must-not-be-lost",
    why: "Queued in the invitation's transaction: the only way the invitee, or an invited agent's person, hears of it in their Inbox (it still lists, unannounced, if lost). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    cost: 1,
  },
};

async function receiveReachMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ReachMessage,
): Promise<void> {
  switch (message.type) {
    case "reach/logins":
      await ReachLoginsOps.step(access.context, Date.now());
      return;
    case "reach/forget":
      await ReachAskersOps.tellQueued(access.context);
      return;
    case "reach/withdrawn":
      await AccessSetOps.withdrawn(access.context, message, Date.now());
      return;
    case "reach/made-copy":
      await AccessSetOps.copyStep(access.context, message, Date.now());
      return;
    case "reach/invited":
      await ReachInvitedOps.tell(access.context, message);
      return;
    case "reach/member-left": {
      const { context } = access;
      const sent: MemberLeftMessage = {
        kind: "member-left",
        orgId: context.entity.tenantId,
        memberId: message.memberId,
        at: message.at,
      };
      await context.env.MemberLeftQueue.send(sent);
      return;
    }
    default:
      return Queue.unknownMessage(message);
  }
}

export type { ReachMessage as Message };
export { reachPolicies as policies, receiveReachMessage as receive };
