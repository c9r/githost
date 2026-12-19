// What an agent's page reads of its own Account, in one answer (GET /page).
import type * as Account from "../account/account.ts";
import type * as Agents from "../agents/agents.ts";
import type * as Budget from "../budget/budget.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Goal from "../goal/goal.ts";
import type * as Session from "../session/session.ts";

/**
 * One part of the answer: what its own route answers, or the status that route refuses this caller
 * with. One part refused leaves the others as they are.
 */
type PagePart<T> = { readonly value: T } | { readonly refused: 403 | 404 };

interface PageView {
  /** GET /. */
  readonly account: PagePart<Account.Val | Account.PublicView>;
  /** GET /tree. */
  readonly tree: PagePart<Agents.Tree>;
  /** GET /grant. */
  readonly grant: PagePart<Agents.GrantAnswer>;
  /** GET /goal. */
  readonly goal: PagePart<Goal.View>;
  /** GET /session/list, its newest page. */
  readonly sessions: PagePart<Session.List>;
  /** GET /budget, the newest of its ledger. */
  readonly budget: PagePart<Budget.View>;
  /** GET /tokens; null when not asked for. */
  readonly tokens: PagePart<Credential.TokenList> | null;
  /** What the caller may do to the agent. */
  readonly may: PageMay;
}

/**
 * Whether the caller may do each act to this agent, by the check the act's own route runs first: who
 * they are to it, never what it's doing. An act allowed here can still be refused for the agent's state
 * (retired, suspended, out of budget, already running), which the other parts show.
 */
interface PageMay {
  /** PUT /goal. */
  readonly goal: boolean;
  /** POST /session: for an agent, with agents: write on its grant too. */
  readonly start: boolean;
  /** POST /session/wake. */
  readonly wake: boolean;
  /** PUT /stop and DELETE /stop. */
  readonly stop: boolean;
  /** POST /budget/fund: a person, or someone above it, adds money. */
  readonly fund: boolean;
  /**
   * PUT /budget/children/:id at the caller: an agent hands it some of the budget it spends from (the
   * agent that made it, or a deputy of its organization).
   */
  readonly give: boolean;
  /** POST /revoke. */
  readonly revoke: boolean;
}

interface PageQuery {
  /** How many sessions; GET /session/list's own limits hold. */
  readonly sessions: number;
  /** How many lines of its ledger; GET /budget's own limits hold. */
  readonly ledger: number;
  readonly tokens: boolean;
}

export type {
  PageMay as May,
  PagePart as Part,
  PageQuery as Query,
  PageView as View,
};
