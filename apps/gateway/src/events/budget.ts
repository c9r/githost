// A budget's news (V9, program projects/runner/notebooks/server.md "Spend"): one delivery, reason
// `budget`. When an agent's reported spend uses up its budget, its supervisor (its creator) is
// told; when a fund gives it headroom again, the agent is told, so its session goes on. To an
// agent, the subject is a Session (no repository: events/slots.ts NO_REPO), settled on facet
// `budget` and offered on its own channel, so a sleeping supervisor wakes: the author is the
// spent agent, inside its tree. To a person, an account notice, which their inbox shows.
import type { Delivery } from "./inbox";

export function budgetDelivery(o: {
  /** Who's told: the supervisor (exhausted) or the agent itself (funded). */
  to: { login: string; type: "User" | "Bot" };
  /** The agent whose budget it is. */
  agent: string;
  news: "exhausted" | "funded";
  /** Who caused it: the agent (its spend) or its funder. */
  by: { login: string; type: "User" | "Bot" };
  /** Its headroom now, USD (funded), or its budget (exhausted). */
  usd: number | null;
  at: number;
}): Delivery {
  const title =
    o.news === "exhausted"
      ? `${o.agent} spent its budget${o.usd !== null ? ` of $${o.usd.toFixed(2)}` : ""}: fund it to let it go on`
      : `Budget: funded by ${o.by.login}${o.usd !== null ? `, $${o.usd.toFixed(2)} to spend` : ""}`;
  const url = `/agents/${o.agent}#budget`;
  const event = `budget:${o.agent.toLowerCase()}:${o.news}:${o.at}`;
  if (o.to.type === "User")
    return {
      login: o.to.login,
      event,
      subject: { type: "AccountNotice", title, url },
      reason: "budget",
      actor: { login: o.by.login, type: o.by.type },
      at: o.at,
    };
  return {
    login: o.to.login,
    event,
    subject: { type: "Session", title, url },
    reason: "budget",
    actor: { login: o.by.login, type: o.by.type },
    state: {
      v: o.at,
      now: { budget: o.news },
      was: { budget: o.news === "exhausted" ? "funded" : "exhausted" },
    },
    at: o.at,
  };
}
