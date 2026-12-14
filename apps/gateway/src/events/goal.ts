// A running session hears a new goal promptly (program projects/notify/issues/
// goal-line-for-running-session.md). When a live session's goal is set anew or cleared
// (runners/sessions-routes.ts setGoal), the agent's Inbox gets one delivery, reason `goal`, whose
// subject is the session itself (type Session, no repository: events/slots.ts NO_REPO). It
// settles like a comment (5 s), on facet `goal`: the goal's key now and before. So a goal
// corrected twice in a few seconds is one line, and a goal set and set back is none. Only the
// agent's own channel offers it (take, MCP); a person's list doesn't show it, and the agent
// setting its own goal is told nothing. The plugin re-reads its session before it speaks, so the
// line need only say that the goal changed.
import { agentPage } from "../accounts/names";
import type { Delivery } from "./inbox";
import type { Goal } from "../runners/runners";

/** A goal as one comparable string: `owner/name#12`, `owner/name:path`, or "" for none. */
export const goalKey = (g: Goal | null): string =>
  g === null
    ? ""
    : "number" in g
      ? `${g.repo}#${g.number}`
      : `${g.repo}:${g.path}`;

/** The agent's delivery for its session's goal set anew; undefined when the agent set it itself. */
export function goalDelivery(o: {
  agent: string;
  session: { id: string; goal: Goal | null; goalVersion: number };
  was: Goal | null;
  by: string;
  at: number;
}): Delivery | undefined {
  if (o.by.toLowerCase() === o.agent.toLowerCase()) return undefined;
  const now = goalKey(o.session.goal);
  return {
    login: o.agent,
    event: `goal:${o.session.id}:${o.session.goalVersion}`,
    subject: {
      type: "Session",
      title: now === "" ? "Goal cleared" : `Goal: ${now}`,
      url: agentPage(o.agent),
    },
    reason: "goal",
    actor: { login: o.by, type: "User" },
    state: {
      v: o.session.goalVersion,
      now: { goal: now },
      was: { goal: goalKey(o.was) },
    },
    at: o.at,
  };
}
