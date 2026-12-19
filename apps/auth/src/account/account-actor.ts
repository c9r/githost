// The Account Domain's actor queue, composed (backend-actor): every aspect's message union and
// policies, and the receiver that dispatches by type prefix to the owning aspect.
import * as Queue from "@githost/lib/queue";
import * as AgentsActor from "../agents/agents-actor.ts";
import * as AuditActor from "../audit/audit-actor.ts";
import * as BillingActor from "../billing/billing-actor.ts";
import * as BudgetActor from "../budget/budget-actor.ts";
import * as GoalActor from "../goal/goal-actor.ts";
import * as NoticeActor from "../notice/notice-actor.ts";
import * as RunnerActor from "../runner/runner-actor.ts";
import * as CredentialActor from "../credential/credential-actor.ts";
import * as SessionActor from "../session/session-actor.ts";
import * as StreamActor from "../stream/stream-actor.ts";
import * as TranscriptActor from "../transcript/transcript-actor.ts";
import * as TreeActor from "../tree/tree-actor.ts";
import * as UsageActor from "../usage/usage-actor.ts";
import type * as Account from "./account.ts";

type AccountMessage =
  | AgentsActor.Message
  | AuditActor.Message
  | BillingActor.Message
  | BudgetActor.Message
  | GoalActor.Message
  | NoticeActor.Message
  | RunnerActor.Message
  | CredentialActor.Message
  | SessionActor.Message
  | StreamActor.Message
  | TranscriptActor.Message
  | TreeActor.Message
  | UsageActor.Message;

const accountPolicies: Queue.Policies<AccountMessage> = {
  ...AgentsActor.policies,
  ...AuditActor.policies,
  ...BillingActor.policies,
  ...BudgetActor.policies,
  ...GoalActor.policies,
  ...NoticeActor.policies,
  ...RunnerActor.policies,
  ...CredentialActor.policies,
  ...SessionActor.policies,
  ...StreamActor.policies,
  ...TranscriptActor.policies,
  ...TreeActor.policies,
  ...UsageActor.policies,
};

async function receiveAccountMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AccountMessage,
): Promise<void> {
  switch (message.type) {
    case "agents/member-left":
    case "agents/repath":
    case "agents/retell":
      return await AgentsActor.receive(access, message);
    case "audit/deliver":
      return await AuditActor.receive(access, message);
    case "billing/stripe":
      return await BillingActor.receive(access, message);
    case "budget/close":
    case "budget/land":
    case "budget/low":
    case "budget/raised":
    case "budget/spend":
    case "budget/spent":
    case "budget/tell":
    case "budget/told":
      return await BudgetActor.receive(access, message);
    case "goal/message":
      return await GoalActor.receive(access, message);
    case "notice/page":
      return await NoticeActor.receive(access, message);
    case "runner/removed":
      return await RunnerActor.receive(access, message);
    case "credential/retention":
    case "credential/carry":
    case "credential/ending":
    case "credential/ending-notice":
      return await CredentialActor.receive(access, message);
    case "session/prepare":
    case "session/unheard":
    case "session/listed":
    case "session/line":
    case "session/stop":
    case "session/waited":
    case "session/cut":
    case "session/rested":
    case "session/retire":
      return await SessionActor.receive(access, message);
    case "stream/deliver":
      return await StreamActor.receive(access, message);
    case "tree/step":
    case "tree/notice":
      return await TreeActor.receive(access, message);
    case "usage/goal":
    case "usage/cause":
      return await UsageActor.receive(access, message);
    case "transcript/retention":
    case "transcript/merge":
    case "transcript/whole":
    case "transcript/leaked":
      return await TranscriptActor.receive(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { AccountMessage as Message };
export { accountPolicies as policies, receiveAccountMessage as receive };
