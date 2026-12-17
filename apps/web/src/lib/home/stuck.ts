// Home's stuck agents: an agent the viewer answers for that has stopped and won't go on by itself,
// one line per cause on Ready for you, newest first (design-head, program#393 journey 6). Only the
// Tenant's answer carries a session's state (./agents.ts), so these are the viewer's own agents. A
// deliberate stop, a renewal, a revoke, and waiting for a usage limit aren't asks.

import type { AgentSaid } from "./agents.ts";

type Why = "budget" | "failed" | "start" | "wake-refused" | "runner-lost";

/** Each cause in a person's words, and the one act its line offers. */
const STUCK: Record<Why, { readonly words: string; readonly act: string }> = {
  budget: { words: "stopped: the budget ran out", act: "Fund" },
  failed: { words: "stopped: a turn failed", act: "Open" },
  start: { words: "couldn't start", act: "Open" },
  "wake-refused": { words: "couldn't be woken", act: "Open" },
  "runner-lost": {
    words: "stopped: the computer stopped answering",
    act: "Open",
  },
};

/** Why an agent is stuck, or null when it isn't. */
export function stuckOf(now: AgentSaid["now"]): Why | null {
  if (now === null) return null;
  if (now.moment === "failed")
    return now.why === "start" || now.why === "wake-refused"
      ? now.why
      : "failed";
  if (
    now.moment === "ended" &&
    (now.why === "budget" || now.why === "runner-lost")
  )
    return now.why;
  return null;
}

export interface StuckGroup {
  readonly why: Why;
  readonly words: string;
  readonly act: string;
  /** Its agents, the latest to stop first. */
  readonly agents: readonly { readonly login: string; readonly at: number }[];
  /** When the latest stopped. */
  readonly at: number;
}

/** The viewer's agents grouped by why they're stuck, the latest cause first. */
export function stuckGroups(
  agents: readonly { readonly login: string; readonly now: AgentSaid["now"] }[],
): StuckGroup[] {
  const by = new Map<Why, { login: string; at: number }[]>();
  for (const a of agents) {
    const why = stuckOf(a.now);
    if (why === null) continue;
    by.set(why, [
      ...(by.get(why) ?? []),
      { login: a.login, at: a.now?.at ?? 0 },
    ]);
  }
  return [...by]
    .map(([why, list]) => {
      const sorted = list.sort((x, y) => y.at - x.at);
      return { why, ...STUCK[why], agents: sorted, at: sorted[0]?.at ?? 0 };
    })
    .sort((x, y) => y.at - x.at);
}
