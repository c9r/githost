// The budget routes' bodies, as each is read: one that isn't one is 422.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as Budget from "./budget.ts";
import type * as Ledger from "./ledger.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const record = (body: unknown): Record<string, unknown> => {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return body;
};

const isMicros = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isWhole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const isId = (value: unknown): value is number => isWhole(value) && value > 0;

function agentId(value: unknown, name: string): number {
  if (typeof value !== "number" || !isAgentId(value))
    throw invalid(name + ": an agent's account id");
  return value;
}

/** A body's `key`: a client's Idempotency-Key, or absent. */
function parseKey(key: unknown): string | undefined {
  if (key === undefined) return undefined;
  if (typeof key !== "string" || !Budget.IDEMPOTENCY_KEY.test(key))
    throw invalid("key: 1 to 255 printable ASCII characters");
  return key;
}

/** A body's `was`: the budget as its sender saw it, null for none, or absent. */
function parseWas(was: unknown): number | null | undefined {
  if (was === undefined || was === null) return was;
  if (!isMicros(was))
    throw invalid("was: the budget as you saw it, in micro-dollars, or null");
  return was;
}

/** POST /budget/fund's body, and PUT /budget/children/:id's. */
function parseFund(body: unknown): Budget.FundBody & Budget.AllotBody {
  const { amount, was, key } = record(body);
  if (!BudgetOps.isAmount(amount)) throw invalid("amount: " + BudgetOps.AMOUNT);
  return { amount, was: parseWas(was), key: parseKey(key) };
}

/** PUT /budget's body. */
function parseSet(body: unknown): Budget.SetBody {
  const { budget, was } = record(body);
  if (!isMicros(budget) || budget > Budget.MAX_AMOUNT)
    throw invalid(
      "budget: whole micro-dollars, at most " + Budget.usd(Budget.MAX_AMOUNT),
    );
  if (was !== null && !isMicros(was))
    throw invalid(
      "was: the budget as you saw it, in micro-dollars, or null for none",
    );
  return { budget, was };
}

/** The child's id in PUT /budget/children/:id. */
function parseChildId(text: string): number {
  const id = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return id;
}

/** The longest name an entry carries: a goal's, a repository's full name and an issue file's path. */
const MAX_NAME = 1024;

/** One ledger entry. */
function parseEntry(value: unknown): Ledger.Entry {
  const e = record(value);
  const text = (name: string): string | null => {
    const v = e[name];
    if (v === null) return null;
    if (typeof v !== "string" || v.length > MAX_NAME)
      throw invalid("entry." + name + ": text, or null");
    return v;
  };
  const account = (name: string): number | null => {
    const v = e[name];
    if (v !== null && !isId(v))
      throw invalid("entry." + name + ": an account id, or null");
    return v;
  };
  const count = (name: string): number => {
    const v = e[name];
    if (!isMicros(v)) throw invalid("entry." + name + ": a whole number");
    return v;
  };
  const { id, kind, microUsd } = e;
  if (typeof id !== "string" || id === "" || id.length > MAX_NAME)
    throw invalid("entry.id: what it names");
  if (
    kind !== "open" &&
    kind !== "transfer" &&
    kind !== "close" &&
    kind !== "spend"
  )
    throw invalid("entry.kind: open, transfer, close or spend");
  if (!isWhole(microUsd)) throw invalid("entry.microUsd: micro-dollars");
  return {
    id,
    kind,
    microUsd,
    at: count("at"),
    agentId: agentId(e["agentId"], "entry.agentId"),
    otherId: account("otherId"),
    byId: account("byId"),
    session: text("session"),
    goal: text("goal"),
    rule: text("rule"),
    model: text("model"),
    uncached: count("uncached"),
    cached: count("cached"),
    output: count("output"),
  };
}

const parseChain = (value: unknown): readonly number[] => {
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const ids = list.filter(isId);
  if (!Array.isArray(value) || ids.length !== list.length)
    throw invalid("chain: account ids");
  return ids;
};

/** POST /budget/below/ask's body. */
function parseBelow(body: unknown): Budget.BelowBody {
  const b = record(body);
  return {
    agentId: agentId(b["agentId"], "agentId"),
    chain: parseChain(b["chain"]),
  };
}

/** POST /budget/below/spend's body: the agent's own spends. */
function parseBelowSpend(body: unknown): Budget.BelowSpendBody {
  const b = record(body);
  const below = parseBelow(body);
  const { letGo, entries } = b;
  if (typeof letGo !== "boolean")
    throw invalid("letGo: whether it let them go");
  if (!Array.isArray(entries)) throw invalid("entries: a list");
  const parsed = entries.map(parseEntry);
  if (
    parsed.some(
      (e) =>
        e.kind !== "spend" || e.agentId !== below.agentId || e.microUsd > 0,
    )
  )
    throw invalid("entries: what this agent spent");
  return { ...below, letGo, entries: parsed };
}

/** POST /budget/give's body. */
function parseGive(body: unknown): Budget.GiveBody {
  const { giver, chain, entry, land } = record(body);
  const parsed = parseEntry(entry);
  if (parsed.kind === "spend" || parsed.microUsd <= 0)
    throw invalid("entry: money in, for the agent it's for");
  if (typeof land !== "boolean") throw invalid("land: true or false");
  return {
    giver: agentId(giver, "giver"),
    chain: parseChain(chain),
    entry: parsed,
    land,
  };
}

/** POST /budget/land's body. */
function parseLand(body: unknown): Budget.LandBody {
  const { entry, undoes } = record(body);
  const parsed = parseEntry(entry);
  if (parsed.kind === "spend") throw invalid("entry: a movement of money");
  if (undoes !== undefined && typeof undoes !== "string")
    throw invalid("undoes: an entry's id, or absent");
  return { entry: parsed, ...(undoes === undefined ? {} : { undoes }) };
}

/** POST /budget/fundable's body. */
function parseFundable(body: unknown): Budget.FundableBody {
  const { id, was } = record(body);
  if (typeof id !== "string" || id === "") throw invalid("id: the funding's");
  return { id, was: parseWas(was) };
}

/** POST /budget/above's body. */
function parseAbove(body: unknown): Budget.AboveBody {
  const { budgetId, left } = record(body);
  if (left !== null && !isWhole(left)) throw invalid("left: micro-dollars");
  return { budgetId: agentId(budgetId, "budgetId"), left };
}

export {
  parseAbove,
  parseBelow,
  parseBelowSpend,
  parseChildId,
  parseFund,
  parseFundable,
  parseGive,
  parseLand,
  parseSet,
};
