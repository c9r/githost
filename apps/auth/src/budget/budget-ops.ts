// The budget aspect's ops (program projects/runner/notebooks/server.md, "Spend (V9)"): who may read and
// fund an agent's budget, what its page says, and what its Inbox hears of it. What a budget is and how
// it adds up is ledger.ts's; asking it before a call and writing what the call cost, budget-spend-ops.ts;
// moving money, budget-money-ops.ts; saying it's running low or spent, budget-low-ops.ts.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as DeputyOps from "../agents/deputy-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as Session from "../session/session.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notAnAgent = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not an agent" });

const forbidden = (message = "Not allowed"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** An amount of micro-dollars a body gives: a whole number, more than 0, at most MAX_AMOUNT. */
function isAmount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= Budget.MAX_AMOUNT
  );
}

const AMOUNT =
  "a whole number of micro-dollars, more than 0, at most " +
  String(Budget.MAX_AMOUNT);

/** auth's own claim on another account's budget, acting for `as`. */
async function budgetAccess(context: Account.Context, as: number, rid: string) {
  return {
    AccountDomain: context.env.AccountDomain,
    token: await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "budget",
      aud: ["auth"],
      acting: { for: as },
      rid,
    }),
  };
}

/** Only auth's own word, acting for `id`, about its budget. */
function requireBudgetOf(access: Account.ContextAccess, id: number): void {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "budget" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== id
  )
    throw forbidden("Only auth says what an agent did with a budget");
}

/** Parse a positive whole number query parameter; null when absent. */
function positiveParam(params: URLSearchParams, name: string): number | null {
  const text = params.get(name);
  if (text === null) return null;
  const value = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(value))
    throw invalid(name + ": a whole number more than 0");
  return value;
}

/** GET /budget's page: `limit` lines from before the time `before`; 0: none, only how it stands. */
function parsePage(params: URLSearchParams): {
  readonly before: number | null;
  readonly limit: number;
} {
  const limit =
    params.get("limit") === "0"
      ? 0
      : (positiveParam(params, "limit") ?? Budget.LEDGER_PAGE);
  if (limit > Budget.MAX_LEDGER_PAGE)
    throw invalid("limit: 0 to " + String(Budget.MAX_LEDGER_PAGE));
  return { before: positiveParam(params, "before"), limit };
}

/** The agent's tree row: its creator and chain. */
function treeOf(context: Account.Context): AgentsSql.Tree {
  const { entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  const tree = AgentsSql.selectTree(context.sql, entity.accountId);
  if (tree === undefined) throw notAnAgent();
  return tree;
}

/**
 * Is the caller in the agent's chain, or an owner of the organization that owns it? Its Tenant is
 * asked once (1 call): whether someone in the chain is still a member, or whether anyone else is an
 * owner. Someone in the chain who isn't a member isn't an owner either.
 */
async function isInChainOrOrgOwner(
  access: Account.ContextAccess,
  tree: AgentsSql.Tree,
): Promise<boolean> {
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return false;
  return tree.chain.includes(principal.id)
    ? await AccountOps.isChainMember(access, tree.chain)
    : await AccountOps.isOrgOwner(access);
}

/**
 * Who may read an agent's budget: the agent itself, its person owner, an
 * account in its chain (its creator and those above), or an owner of its organization, who may fund
 * it (1 call); or a deputy, another agent of its owner that may fund it too (DeputyOps, 2). An
 * administrator would cost one more, so isn't asked about.
 */
async function requireBudgetReader(
  access: Account.ContextAccess,
): Promise<void> {
  const tree = treeOf(access.context);
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  // auth finishing a half-made agent, to compare what it was made with (agents-ops requireMadeWith).
  const { caller } = access;
  if (
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service"
  )
    return;
  if (await isInChainOrOrgOwner(access, tree)) return;
  // A deputy may fund it, so it reads what its funding changes: whether a top-up was made already.
  if ((await DeputyOps.deputyOf(access, Date.now())) !== undefined) return;
  throw forbidden();
}

/**
 * GET /budget/reader: whether the caller may read this agent's budget, by requireBudgetReader itself,
 * so a page showing agents' spend shows exactly what GET /budget would (program #389, rev-auth).
 */
async function readerOf(access: Account.ContextAccess): Promise<Budget.Reader> {
  try {
    await requireBudgetReader(access);
    return { reader: true };
  } catch (error) {
    if (error instanceof HttpError && error.status === 403)
      return { reader: false };
    throw error;
  }
}

/**
 * GET /budget/readers?ids=: which of this owner's agents the caller may read the budget of, as
 * requireBudgetReader would answer at each agent's own Account, asked once at the owner for up to
 * Budget.MAX_READERS of them (program #389; rev-auth's cases on githost#51). OwnedAgent decides whose
 * agents they are: an id this owner doesn't hold, or a half-made one, answers false. For each agent:
 * - (a) the agent itself; (b) its person owner;
 * - (c) the caller in its chain, read from this owner's record (AgentsSql.selectChains), entitled as
 *   isChainMember says: an agent or the owner at once, a person while a member of the organization;
 * - (d) otherwise, a person who owns the organization;
 * - (e) failing those, a deputy (DeputyOps.deputyOf), whose standing doesn't depend on the agent but
 *   for the two chains: never one in the agent's chain, nor one the agent is above.
 * The organization's Tenant is asked once, for the caller and a deputy's person together, and only
 * when some agent needs it (1); a deputy's grant at its own Account once (1). Two calls in all.
 * The auth-service bypass of requireBudgetReader isn't reachable here: the route takes a principal
 * or the fronts.
 */
async function readersOf(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Budget.Readers> {
  const ids = readerIds(params);
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || entity.type === "Bot") return { readers: [] };
  const owner = entity.accountId;
  const isOrg = entity.type === "Organization";
  const chains = AgentsSql.selectChains(context.sql, ids);
  // The person a deputy is rooted in (deputyOf): this owner, for a person's agents (#105); for an
  // organization's, one who must own the organization still.
  const deputyPerson =
    principal.kind === "agent" && principal.owner === owner
      ? principal.chain.find((id) => !isAgentId(id))
      : undefined;
  let standings:
    | {
        readonly owners: ReadonlySet<number>;
        readonly members: ReadonlySet<number>;
      }
    | undefined;
  const standing = async (): Promise<{
    readonly owners: ReadonlySet<number>;
    readonly members: ReadonlySet<number>;
  }> => {
    standings ??= await AccountOps.orgStandingsOf(
      access,
      owner,
      deputyPerson === undefined
        ? [principal.id]
        : [...new Set([principal.id, deputyPerson])],
    );
    return standings;
  };
  let deputyGrant: boolean | undefined;
  const deputyCovers = async (): Promise<boolean> => {
    if (deputyGrant === undefined) {
      const { covers: grant } = await AgentsOps.grantAt(access, principal.id);
      deputyGrant =
        grant === null ||
        (grant.scopes["agents"] === "write" &&
          (grant.expiresAt === null || grant.expiresAt > Date.now()));
    }
    return deputyGrant;
  };
  const readers: number[] = [];
  for (const id of ids) {
    const chain = chains.get(id);
    if (chain === undefined) continue;
    if (await isReaderOf(id, chain)) readers.push(id);
  }
  return { readers };

  async function isReaderOf(
    id: number,
    chain: readonly number[],
  ): Promise<boolean> {
    if (principal === undefined) return false;
    // (a) and (b).
    if (principal.id === id) return true;
    if (principal.kind === "user" && principal.id === owner) return true;
    // (c): isChainMember; a chain member who isn't entitled is no owner either.
    if (chain.includes(principal.id)) {
      if (principal.kind === "agent" || principal.id === owner) return true;
      if (isOrg && (await standing()).members.has(principal.id)) return true;
    } else if (isOrg && principal.kind === "user") {
      // (d): isOrgOwner.
      if ((await standing()).owners.has(principal.id)) return true;
    }
    // (e): deputyOf.
    if (
      deputyPerson === undefined ||
      principal.kind !== "agent" ||
      principal.chain.includes(id) ||
      chain.includes(principal.id)
    )
      return false;
    if (deputyPerson !== owner && !(await standing()).owners.has(deputyPerson))
      return false;
    return await deputyCovers();
  }
}

/** The `ids` a readers check asks about: 1 to Budget.MAX_READERS account ids, comma-separated. */
function readerIds(params: URLSearchParams): readonly number[] {
  const text = params.get("ids") ?? "";
  const ids = text === "" ? [] : text.split(",").map(Number);
  if (
    ids.length === 0 ||
    ids.length > Budget.MAX_READERS ||
    ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
  )
    throw invalid("ids: 1 to " + String(Budget.MAX_READERS) + " account ids");
  return [...new Set(ids)];
}

/**
 * The budget as its agent's own pages say it: its own ledger's; or, for an agent that spends from one
 * above it, no budget, and what it has spent (`used`, BudgetSpendOps.usedOf).
 */
function shownState(
  context: Account.Context,
  used: readonly Budget.Used[],
): Budget.State {
  const own = ownBooks(context);
  return own === undefined
    ? {
        ...Budget.NONE,
        spent: used.reduce((sum, u) => sum + u.microUsd, 0),
      }
    : Ledger.stateOf(own);
}

/** As shownState, asking what it needs (1 call for each budget the agent has spent from but its own). */
async function askShownState(
  context: Account.Context,
  rid: string,
): Promise<Budget.State> {
  return shownState(
    context,
    ownBooks(context) === undefined
      ? await BudgetSpendOps.usedOf(context, rid, { by: "total" })
      : [],
  );
}

/** Its own ledger, when it has its own budget, or had when it retired; undefined: it spends from another's. */
function ownBooks(context: Account.Context): Ledger.Books | undefined {
  const books = LedgerSql.booksOf(context);
  return LedgerSql.from(context) === context.entity.accountId ||
    books.closedAt !== null
    ? books
    : undefined;
}

/** GET /budget: how it stands, and a page of its ledger, newest first. */
async function getBudget(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Budget.View> {
  await requireBudgetReader(access);
  const page = parsePage(params);
  const { context } = access;
  const now = Date.now();
  const state = await askShownState(context, access.rid);
  const books = LedgerSql.booksOf(context);
  const pace = Ledger.paceOf(books, now);
  const lines =
    page.limit === 0
      ? []
      : Ledger.linesOf(books)
          .reverse()
          .filter((l) => page.before === null || l.at < page.before);
  // Whole instants, so the next page can start from a time.
  let end = Math.min(page.limit, lines.length);
  while (end > 0 && lines[end]?.at === lines[end - 1]?.at) end++;
  const ledger = lines.slice(0, end);
  return {
    state,
    pace,
    lowAt: Budget.lowOf(state, pace).soon ? now : null,
    ledger,
    next: end < lines.length ? (ledger.at(-1)?.at ?? null) : null,
    funded: Ledger.partsOf(books)
      .filter((p) => p.microUsd !== 0)
      .map((p) => ({ by: p.by, part: p.microUsd })),
    spendsFrom: LedgerSql.from(context),
  };
}

/**
 * Whether somebody cut it off: retired, revoked or stopped. Its last calls are still counted, and
 * nobody should be asked for money for it. Started again, its next spend finds it low as before.
 */
function isHalted(context: Account.Context): boolean {
  const { retiredAt, revokedAt } = context.entity;
  return (
    retiredAt !== null ||
    revokedAt !== null ||
    StopOps.markOf(context) !== undefined
  );
}

/** A tell's tries before it's passed over, the wait doubling from TELL_RETRY_MS. */
const TELL_TRIES = 6;
const TELL_RETRY_MS = 5_000;

/**
 * Whether the agent's live session is asleep for want of budget, as its last turn was refused so: a
 * funding resumes it, its tell waking it (githost#126).
 */
function waitsOnBudget(context: Account.Context): boolean {
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return live !== undefined && Session.waitsOnBudget(live);
}

/** Whether the agent's session is up (starting or running): spending, or held by its plugin. */
function isUp(context: Account.Context): boolean {
  const state = SessionSql.selectState(
    context.sql,
    context.entity.accountId,
  )?.state;
  return state === "running" || state === "starting";
}

/** Queue a budget's news for its Inbox (budget/tell), in the caller's transaction. */
function noteTell(
  context: Account.Context,
  news: BudgetNews & { readonly news: Budget.TellMessage["news"] },
): void {
  QueueSql.enqueue<Budget.TellMessage>(
    context.sql,
    { type: "budget/tell", ...news },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The budget/tell message: tell its Inbox (1 call); a failure queues its own successor, then is passed over. */
async function receiveTell(
  context: Account.Context,
  message: Budget.TellMessage,
): Promise<void> {
  const { to, news: what, by, title, at } = message;
  const news: BudgetNews = { to, news: what, by, title, at };
  if (await tell({ context, rid: crypto.randomUUID() }, news)) return;
  const tries = (message.tries ?? 0) + 1;
  if (tries < TELL_TRIES)
    QueueSql.enqueue<Budget.TellMessage>(
      context.sql,
      { ...message, tries },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + TELL_RETRY_MS * 2 ** (tries - 1),
      },
    );
}

/** What a budget delivery says. */
interface BudgetNews {
  /** Who's told: the agent's creator (exhausted), the agent itself (funded), or either (low). */
  readonly to: number;
  readonly news: "exhausted" | "funded" | "low" | "lowered";
  /** Who caused it: the agent (its spend) or its funder; null: githost says so. */
  readonly by: number | null;
  readonly title: string;
  readonly at: number;
  /** What it's said once for: when money last came in. Absent: each time is news. */
  readonly once?: number | undefined;
}

type TellAccess = Pick<Account.ContextAccess, "context" | "rid">;

/**
 * Tell an Inbox a budget's news (1 call): to a person, an account notice; to an agent, a Session
 * subject that settles on facet `budget` (its url never collides with the goal's), which wakes an
 * asleep one. A courtesy: a failure is logged and answered false, not thrown.
 */
async function tell(access: TellAccess, news: BudgetNews): Promise<boolean> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Bot") return true;
  // A person opens its fund box (program#393: the line's one act); the agent itself, its budget.
  const url =
    "/agents/" +
    entity.login +
    (isAgentId(news.to) ? "#budget" : "?tab=sessions&fund=1#fund");
  const delivery: InboxClient.Delivery = {
    event:
      "budget:" +
      String(entity.accountId) +
      ":" +
      news.news +
      ":" +
      String(news.once ?? news.at),
    repo: null,
    subject: isAgentId(news.to)
      ? { type: "Session", title: news.title, url }
      : { type: "AccountNotice", title: news.title, url },
    reason: "budget",
    involved: null,
    actor:
      news.by === null
        ? null
        : {
            accountId: news.by,
            kind: isAgentId(news.by) ? "Bot" : "User",
            ownerId: isAgentId(news.by) ? entity.ownerId : null,
          },
    retiredMentionId: null,
    watch: null,
    state: isAgentId(news.to)
      ? {
          v: news.at,
          // Each time is news: an Inbox drops what's as it last saw it, and the last was "funded" too.
          now: { budget: news.news + "@" + String(news.at) },
          was: { budget: "" },
        }
      : null,
    look: false,
    admin: false,
    at: news.at,
  };
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: news.to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: news.to },
      delivery,
    );
    return true;
  } catch (error) {
    console.error("budget: news for " + String(news.to) + ": " + String(error));
    return false;
  }
}

/** What whoever can fund it is told when its budget is spent (budget-low-ops.ts, `spent`). */
function spentTitle(login: string, state: Budget.State): string {
  return (
    login +
    " used up its budget" +
    (state.budget === null ? "" : " of " + Budget.usd(state.budget)) +
    (state.allotted === 0
      ? ""
      : ", " + Budget.usd(state.allotted) + " of it handed on to its agents")
  );
}

/**
 * Who funds this agent by hand, by id: its person owner, a person in its chain, an owner of the
 * organization that owns it, or a site administrator (1 call). Never itself, and never another agent:
 * an agent funds out of its own budget (PUT /budget/children/:id at it).
 */
async function requireFunder(access: Account.ContextAccess): Promise<number> {
  const { caller, context } = access;
  const tree = treeOf(context);
  // A front's bug can't fund as an agent with no principal judged.
  if (
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
  )
    throw forbidden("An agent funds only the agents it made");
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) throw forbidden();
  if (AccountOps.isSelf(access))
    throw forbidden("An agent's budget is funded from above it");
  // Funding spends its funder's money: never on a fine-grained token (rev-authority A1b).
  AccountOps.requireFullCredential(access);
  if (principal.kind === "agent")
    throw forbidden(
      "An agent funds an agent out of its own budget: PUT /budget/children/:id",
    );
  if (
    AccountOps.isPersonOwner(access) ||
    (await isInChainOrOrgOwner(access, tree)) ||
    (await AccountOps.isSiteAdmin(access))
  )
    return principal.id;
  throw forbidden();
}

/**
 * Who funds an agent as one, on auth's word for what it handed on (POST /budget/fundable): the agent that
 * made this one, or an agent of its organization outside its chain with agents: write (DeputyOps, 2).
 */
async function requireAgentFunder(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const tree = treeOf(access.context);
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent" && principal.id === tree.creatorId) return;
  if ((await DeputyOps.deputyOf(access, now)) !== undefined) return;
  throw forbidden(
    "An agent funds the agents it made, and, with agents: write on their organization, its other agents not above it",
  );
}

/** What was left when the agent retired, given back then; null when it had no budget, or hasn't. */
function returnedOf(context: Account.Context): number | null {
  const close = LedgerSql.booksOf(context).money.findLast(
    (e) => e.kind === "close" && e.agentId === context.entity.accountId,
  );
  return close === undefined ? null : -close.microUsd;
}

/** The caller's own seal, as a front passed it on or as it came; undefined when it has none. */
function sealOf(access: Account.ContextAccess): string | undefined {
  const { caller } = access;
  if (caller.kind !== "claims") return undefined;
  const { claims } = caller.opened;
  return claims.kind === "service" && claims.acting.kind === "on"
    ? claims.acting.seal
    : caller.seal;
}

export type { BudgetNews as News, TellAccess };
export {
  AMOUNT,
  askShownState,
  budgetAccess,
  getBudget,
  isAmount,
  isHalted,
  isUp,
  noteTell,
  ownBooks,
  readerOf,
  readersOf,
  receiveTell,
  requireAgentFunder,
  requireBudgetOf,
  requireBudgetReader,
  requireFunder,
  returnedOf,
  sealOf,
  shownState,
  spentTitle,
  tell,
  treeOf,
  waitsOnBudget,
};
