// The owner asks each agent it has, once, to tell its home Tenant what the listing row keeps of it:
// its run, its spend and why it's stopped, which the agent's own Account holds and otherwise sends only
// as they change (agents/0012). The owner's next wake queues agents/retell, which asks RETELL_PAGE agents, one call
// each, and queues itself for the rest. Asking twice is harmless: the same facts say the same thing.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents one agents/retell message asks: each one call. */
const RETELL_PAGE = 8;

/** agents/retell: ask the next page. Where it stands is AgentsRetell's. */
interface AgentsRetellMessage {
  readonly type: "agents/retell";
}

function enqueue(context: Account.Context): void {
  QueueSql.enqueue(
    context.sql,
    { type: "agents/retell" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** At a wake: queue the asking where it's due and not queued yet. */
function resume(context: Account.Context): void {
  if (AgentsSql.selectRetell(context.sql)?.queued !== false) return;
  context.storage.transactionSync(() => {
    AgentsSql.setRetellQueued(context.sql);
    enqueue(context);
  });
}

/**
 * The agents/retell message, at the owner: ask the next page (POST /session/retell, 1 each), then
 * queue the next. An agent that refuses (it's gone) is passed over; one that can't answer now throws,
 * and the queue asks the page again.
 */
async function retell(context: Account.Context): Promise<void> {
  const { sql } = context;
  const state = AgentsSql.selectRetell(sql);
  if (state === undefined) return;
  const ids = AgentsSql.selectMadeAfter(sql, state.after, RETELL_PAGE);
  if (ids.length > 0) {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "retell",
      aud: ["auth"],
      acting: { for: context.entity.accountId },
      rid: crypto.randomUUID(),
    });
    for (const id of ids)
      try {
        await SessionClient.retell(
          { AccountDomain: context.env.AccountDomain, token },
          { accountId: id },
        );
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) throw error;
        console.error("agents/retell: an agent refused", id, error);
      }
  }
  const last = ids.at(-1);
  context.storage.transactionSync(() => {
    AgentsSql.setRetellAfter(
      sql,
      last === undefined || ids.length < RETELL_PAGE ? null : last,
    );
    if (ids.length === RETELL_PAGE) enqueue(context);
  });
}

export type { AgentsRetellMessage as RetellMessage };
export { RETELL_PAGE, resume, retell };
