// An agent's budget written straight into its ledger, for tests about something else that need one.
import { env, runInDurableObject } from "cloudflare:test";

import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { serviceSeal } from "./replay.ts";

/** A person gives the agent `microUsd`. */
function given(context: Account.Context, microUsd: number): void {
  context.storage.transactionSync(() => {
    const { self, limited, sum } = LedgerSql.booksOf(context);
    LedgerSql.setFrom(context.sql, self, self, Date.now());
    LedgerSql.append(
      context,
      Ledger.moneyEntry({
        id: "fund:" + crypto.randomUUID(),
        kind: limited ? "transfer" : "open",
        at: Date.now(),
        // A first limit starts where its spending stands, so this is what's left.
        microUsd: limited ? microUsd : microUsd - sum,
        agentId: self,
        byId: ACCOUNTS.person,
      }),
    );
  });
}

/** `microUsd` of the agent's own budget is spent, in `session`; `agentId`: by an agent below it. */
function spent(
  context: Account.Context,
  microUsd: number,
  {
    session = "s1",
    agentId = context.entity.accountId,
  }: {
    readonly session?: string;
    readonly agentId?: number;
  } = {},
): void {
  context.storage.transactionSync(() => {
    LedgerSql.append(context, {
      ...Ledger.moneyEntry({
        id: "call:" + crypto.randomUUID(),
        kind: "open",
        at: Date.now(),
        microUsd: -microUsd,
        agentId,
      }),
      kind: "spend",
      session,
      model: "claude-opus-5-5",
    });
  });
}

/** The agent has no budget of its own, and spends from `budgetId`'s. */
function spendsFrom(context: Account.Context, budgetId: number): void {
  LedgerSql.setFrom(
    context.sql,
    context.entity.accountId,
    budgetId,
    Date.now(),
  );
}

/** How the agent's own budget stands. */
const stateOf = (context: Account.Context) =>
  Ledger.stateOf(LedgerSql.booksOf(context));

/** Run `f` in the account `id`. */
async function inAccount<T>(
  id: number,
  f: (context: Account.Context) => T,
): Promise<T> {
  return await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return f(context);
    },
  );
}

/**
 * Another of the person's agents, `id`, made by `creatorId`, whose budget of `microUsd` agents below it
 * may spend from; 0: none of its own.
 */
async function holder(
  id: number,
  microUsd: number,
  creatorId: number = ACCOUNTS.person,
): Promise<void> {
  const stub = env.AccountDomain.getByName(
    Account.objectName({ accountId: id }),
  );
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.deleteAll();
    if (instance instanceof AccountDomain) {
      instance.context = undefined;
      instance.schema.forget();
    }
  });
  const made = await stub.fetch("https://auth/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal("auth", "create", { for: id })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      accountId: id,
      login: "mona/holder",
      type: "Bot",
      name: "holder",
      ownerId: ACCOUNTS.person,
      grant: null,
      creatorId,
      chain:
        creatorId === ACCOUNTS.person
          ? [ACCOUNTS.person]
          : [creatorId, ACCOUNTS.person],
    }),
  });
  if (made.status !== 201) throw new Error("not made: " + (await made.text()));
  if (microUsd > 0)
    await inAccount(id, (context) => {
      given(context, microUsd);
    });
}

export { given, holder, inAccount, spendsFrom, spent, stateOf };
