// register.ts's hooks' messages, in this Domain's actor queue: what happened, for the hooks that
// react to it (pushhooks-events.ts), the schedule hooks when they're due (pushhooks-schedule.ts),
// what each asked for (pushhooks-effects.ts), and the agents they start (pushhooks-start.ts). Nothing
// here runs inside the write that set a hook off.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksEvents from "./pushhooks-events.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import * as PushHooksStart from "./pushhooks-start.ts";

type PushHooksMessage =
  | PushHooksEffects.CommentFileMessage
  | PushHooksEffects.EffectsMessage
  | PushHooksEvents.EventMessage
  | PushHooksSchedule.ScheduleMessage
  | PushHooksSchedule.TickMessage
  | PushHooksStart.StartMessage;

function receivePushHooksMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: PushHooksMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "pushhooks/event":
      return PushHooksEvents.receiveEvent(access, message);
    case "pushhooks/effects":
      return PushHooksEffects.receiveEffects(access, message);
    case "pushhooks/comment-file":
      return PushHooksEffects.receiveCommentFile(access, message);
    case "pushhooks/start":
      return PushHooksStart.receiveStart(access, message);
    case "pushhooks/tick":
      PushHooksSchedule.receiveTick(access, message);
      return Promise.resolve();
    case "pushhooks/schedule":
      return PushHooksSchedule.receiveSchedule(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const pushHooksPolicies: Queue.Policies<PushHooksMessage> = {
  ...PushHooksEvents.policies,
  ...PushHooksEffects.policies,
  ...PushHooksStart.policies,
  ...PushHooksSchedule.policies,
};

export type { PushHooksMessage as Message };
export { pushHooksPolicies as policies, receivePushHooksMessage as receive };
