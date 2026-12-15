// An agent's budget (V9, program projects/runner/notebooks/server.md "Spend"): notional USD at
// list prices, what its sessions reported spending, and what it handed down (budget-sql.ts).
//
//   GET  /users/:agent/budget?per_page&before  → its budget, and its ledger, newest first
//   POST /users/:agent/budget {amount_usd}     → its budget, funded: more to spend, and an
//                                                exhausted one goes on
//
// Reading: whoever may run it (its person, anyone in its chain, an administrator) and the agent
// itself; the verify and the agent: 2 subrequests. Funding: its creator, anyone in its chain, its
// owner, an owner of the org that owns it, or an administrator; an agent funds only the agents it
// made, out of its own headroom when it has a budget (allotted first, released if the fund is
// refused). The verify, the funder's allot, the agent (which tells its owner's list and, when it
// was exhausted, its own Inbox, in its own invocation), for an org's owner not in its chain the
// org's ownerView and the agent again, and the release: ≤ 6 subrequests.
import { parseBudget } from "../accounts/grant";
import { ghBody, ghFail, ghJson, type Route, type V3Ctx } from "../api/v3";
import { accountStub, accountStubByLogin } from "../env";
import { budgetOut, entryOut } from "./budget-sql";
import { usd } from "./prices";

/** Ledger rows per page. */
const MAX_PAGE = 100;

async function read(c: V3Ctx): Promise<Response> {
  const a = c.auth?.account ?? null;
  if (a === null && !c.subject.siteAdmin)
    return ghFail(401, "Requires authentication");
  const limit = Number(c.url.searchParams.get("per_page") ?? "30");
  const before = Number(c.url.searchParams.get("before") ?? "");
  const out = await accountStubByLogin(c.env, c.params.agent ?? "").budgetView(
    {
      login: a?.login ?? "",
      id: a?.id ?? null,
      siteAdmin: c.subject.siteAdmin,
    },
    Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE) : 30,
    Number.isInteger(before) && before > 0 ? before : null,
  );
  if (out === null) return ghFail(404, "Not Found");
  return ghJson({
    ...budgetOut(out.state),
    ledger: out.ledger.map(entryOut),
  });
}

async function fund(c: V3Ctx): Promise<Response> {
  const me = c.auth?.account ?? null;
  if (me === null && !c.subject.siteAdmin)
    return ghFail(401, "Requires authentication");
  const login = c.params.agent ?? "";
  const b = await ghBody(c.req);
  const amount = parseBudget(b.amount_usd, "amount_usd");
  if (amount === null || typeof amount === "string" || amount <= 0)
    return ghFail(
      422,
      typeof amount === "string"
        ? amount
        : "amount_usd is the US dollars to add, more than 0",
    );
  const by = {
    login: me?.login ?? "admin",
    type: me?.type === "Bot" ? ("Bot" as const) : ("User" as const),
  };
  if (me !== null && me.login.toLowerCase() === login.toLowerCase())
    return ghFail(403, "an agent's budget is funded from above it");
  // An agent funds out of its own headroom: allotted first.
  let allotted = false;
  if (me?.type === "Bot") {
    const r = await accountStub(c.env, me).allotBudget(login, amount, me.login);
    if ("short" in r)
      return ghFail(
        422,
        `amount_usd exceeds this agent's headroom ($${usd(r.short)})`,
      );
    allotted = "state" in r;
  }
  try {
    const stub = accountStubByLogin(c.env, login);
    const who = {
      id: me?.id ?? null,
      siteAdmin: c.subject.siteAdmin,
      orgOwner: false,
    };
    let r = await stub.fundBudget(by, who, amount);
    if ("check" in r) {
      const view = await accountStubByLogin(c.env, r.check).ownerView(
        c.subject.login === "" ? null : c.subject.login,
      );
      r =
        view?.type === "Organization" && view.membership?.role === "owner"
          ? await stub.fundBudget(by, { ...who, orgOwner: true }, amount)
          : { denied: true };
    }
    if ("missing" in r) return ghFail(404, "Not Found");
    if ("denied" in r || "check" in r)
      return ghFail(
        403,
        me?.type === "Bot"
          ? "an agent funds only the agents it made"
          : "only its creator, someone above it in its chain, its owner, or an owner of the org that owns it may fund an agent",
      );
    if ("retired" in r) return ghFail(422, "this agent is retired");
    return ghJson({ ...budgetOut(r.state), resumed: r.resumed });
  } catch (e) {
    if (allotted && me !== null)
      await accountStub(c.env, me).releaseBudget(login, amount, me.login);
    throw e;
  }
}

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/users/:agent/budget",
    action: "user",
    handler: read,
  },
  {
    method: "POST",
    pattern: "/users/:agent/budget",
    action: "user",
    handler: fund,
  },
];
