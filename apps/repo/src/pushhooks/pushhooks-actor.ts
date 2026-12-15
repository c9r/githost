// register.ts's hooks' messages, in this Domain's actor queue: what happened, for the hooks that
// react to it (pushhooks-events.ts), and what each asked for (pushhooks-effects.ts). Nothing here runs inside the write that set a hook off.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksEvents from "./pushhooks-events.ts";

type PushHooksMessage =
  | PushHooksEffects.CommentFileMessage
  | PushHooksEffects.EffectsMessage
  | PushHooksEvents.EventMessage;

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
  }
}

const pushHooksPolicies: Queue.Policies<PushHooksMessage> = {
  ...PushHooksEvents.policies,
  ...PushHooksEffects.policies,
};

export type { PushHooksMessage as Message };
export { pushHooksPolicies as policies, receivePushHooksMessage as receive };
