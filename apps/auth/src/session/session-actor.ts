// The session aspect's queued work: telling the agent's owner its compact state, and the runner its
// live session is on (session/listed), so the owner's agents list shows it and pick counts it. One
// message at a time per agent, under SessionState's listed mark (session-ops.ts recompact), which
// stays set until the owner has the generation told (session-ops.ts tellListed). And telling the
// agent's own Inbox that its goal or role was set anew (session/line), after the request that set
// it, so the request's calls stay its own. And the stop of a revoked or retired agent's session, to its
// runner (session/stop), and a retired agent's folder reclaimed there when no session was open to stop
// (session/retire).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import type * as Session from "./session.ts";
import * as SessionOps from "./session-ops.ts";

/** Tell the owner the agent's compact state as it stands when this runs; `attempt`: failures before it. */
interface SessionListedMessage {
  readonly type: "session/listed";
  readonly attempt?: number | undefined;
}

/** Tell the agent's Inbox its goal or role was set anew; `attempt`: failures before it. */
interface SessionLineMessage {
  readonly type: "session/line";
  readonly line: Session.Line;
  readonly attempt?: number | undefined;
}

/**
 * Tell its runner to stop a session whose agent was revoked or retired, by the login `by` (absent: a
 * cascade's); `attempt`: failures before it.
 */
interface SessionStopMessage {
  readonly type: "session/stop";
  readonly session: string;
  readonly by?: string | undefined;
  readonly attempt?: number | undefined;
}

/** Wake a session that slept on its owner's Claude limit, now that it's reset; `attempt`: failures before it. */
interface SessionWaitedMessage {
  readonly type: "session/waited";
  readonly session: string;
  readonly attempt?: number | undefined;
}

/**
 * Wake a session its machine stopped under, in the middle of its turn, to carry on, unless something
 * holds the agent; `how`: what its runner said; `attempt`: failures before it.
 */
interface SessionCutMessage {
  readonly type: "session/cut";
  readonly session: string;
  readonly how: string;
  readonly attempt?: number | undefined;
}

/** Wake a session at the time it asked for as it rested; `attempt`: failures before it. */
interface SessionRestedMessage {
  readonly type: "session/rested";
  readonly session: string;
  /** The rest's own, so one asked for before a newer rest wakes nothing. */
  readonly wakeAt: number;
  readonly attempt?: number | undefined;
}

/**
 * Tell the runner of a retired agent's newest session, ended already, that the agent is retired, so
 * it reclaims the agent's folder there once its work is kept; `attempt`: failures before it.
 */
interface SessionRetireMessage {
  readonly type: "session/retire";
  readonly session: string;
  readonly by?: string | undefined;
  readonly attempt?: number | undefined;
}

/**
 * Prepare a start or recast: read its role's guide, then queue a start's job on its runner
 * (SessionPrepare holds what's left); `attempt`: failures before it.
 */
interface SessionPrepareMessage {
  readonly type: "session/prepare";
  readonly session: string;
  readonly attempt?: number | undefined;
}

/**
 * Look again at a session marked unheard at `at`: still so, whoever answers for it hears; `attempt`:
 * failures before it.
 */
interface SessionUnheardMessage {
  readonly type: "session/unheard";
  readonly session: string;
  readonly at: number;
  readonly attempt?: number | undefined;
}

type SessionMessage =
  | SessionPrepareMessage
  | SessionUnheardMessage
  | SessionListedMessage
  | SessionLineMessage
  | SessionStopMessage
  | SessionWaitedMessage
  | SessionCutMessage
  | SessionRestedMessage
  | SessionRetireMessage;

const sessionPolicies: Queue.Policies<SessionMessage> = {
  "session/unheard": {
    kind: "must-not-be-lost",
    why: "An agent that runs but takes none of its messages looks at work on every page, and only this tells anyone otherwise: lost, it can sit so for good. Scheduled for a while after the mark, so a session that was only slow to listen says nothing. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. Its event is the mark's own time, so a repeat lands once.",
    cost: 2,
    rows: { read: 6, written: 4 },
  },
  "session/prepare": {
    kind: "must-not-be-lost",
    why: "A start answers once its session is recorded, and only this reads its guide and queues its runner's job: if it's lost, the session stays starting for good and the agent never runs. Queued because a program's engine may take minutes to read a guide, longer than a request should wait, and so a failed read or enqueue is tried again with backoff. The receiver never throws: a try that may pass later queues its own successor, and one refused for good, or still failing after ten minutes, ends the start as failed, so none is left starting.",
    cost: 3,
  },
  "session/listed": {
    kind: "must-not-be-lost",
    why: "The owner's list and pick count the agent as it was last told, and nothing else tells it if this is lost: an agent whose last change was its end would count as running for good. So the mark stays set until the owner has the generation told. Queued because a failed push is tried again with backoff. The receiver never throws: a failed or overtaken push queues its own successor.",
    cost: 1,
    rows: { read: 40, written: 10 },
  },
  "session/line": {
    kind: "must-not-be-lost",
    why: "The line is how a running agent hears its goal or role changed, and how an asleep one's Inbox may wake it; nothing sends it again if this is lost. Queued so PUT /session/goal and /session/role make no call for it, and so a failed send is tried again with backoff. The receiver never throws: a send that may pass later (a 5xx, 408, 429, or no answer) queues its own successor; one refused for good is logged and let go. Its event id makes a repeat land once.",
    cost: 1,
  },
  "session/stop": {
    kind: "must-not-be-lost",
    why: "Queued with the revoke or retire: nothing else tells the runner, so if this is lost the session goes on working and spending on its computer, cut off from githost. The receiver never throws: a failed send queues its own successor with backoff until the session has ended.",
    cost: 1,
  },
  "session/waited": {
    kind: "must-not-be-lost",
    why: "Scheduled for when its owner's Claude limit resets: an agent asleep on it is woken only by this, since its Inbox's wakes are held until then. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good ends the wait.",
    cost: 1,
  },
  "session/cut": {
    kind: "must-not-be-lost",
    why: "Queued as a session its machine stopped under goes to sleep: nothing new waits for it, so nothing else wakes it, and its person sees an agent asleep mid-task. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good is let go.",
    cost: 2,
    // Its session, stop, goal and budget read, the wake's mark written, and a successor queued.
    rows: { read: 80, written: 12 },
  },
  "session/rested": {
    kind: "must-not-be-lost",
    why: "Scheduled for the wake-up an agent set itself before resting: once its process is put to sleep, the harness's timer is gone, and only this starts it again. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good is let go.",
    cost: 2,
  },
  "session/retire": {
    kind: "must-not-be-lost",
    why: "Queued with the retire of an agent with no open session: nothing else tells its runner, so if this is lost the agent's folder stays on its computer for good. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good (the runner removed, say) is logged and let go.",
    cost: 1,
  },
};

async function receiveSessionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: SessionMessage,
): Promise<void> {
  switch (message.type) {
    case "session/prepare":
      return await SessionOps.tellPrepare(access.context, message);
    case "session/unheard":
      return await SessionOps.tellUnheard(access.context, message);
    case "session/listed":
      return await SessionOps.tellListed(access.context, message.attempt ?? 0);
    case "session/line":
      return await SessionOps.tellLine(
        access.context,
        message.line,
        message.attempt ?? 0,
      );
    case "session/stop":
      return await SessionOps.tellStop(access.context, message);
    case "session/waited":
      return await SessionOps.tellWaited(access.context, message);
    case "session/cut":
      return await SessionOps.tellCut(access.context, message);
    case "session/rested":
      return await SessionOps.tellRested(access.context, message);
    case "session/retire":
      return await SessionOps.tellRetire(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  SessionMessage as Message,
  SessionPrepareMessage as PrepareMessage,
  SessionListedMessage as ListedMessage,
  SessionLineMessage as LineMessage,
  SessionStopMessage as StopMessage,
  SessionUnheardMessage as UnheardMessage,
  SessionWaitedMessage as WaitedMessage,
  SessionCutMessage as CutMessage,
  SessionRestedMessage as RestedMessage,
  SessionRetireMessage as RetireMessage,
};
export { sessionPolicies as policies, receiveSessionMessage as receive };
