// The owner asks each agent it made, once, to tell its home Tenant what the listing row keeps of it:
// its run, its spend and why it's stopped, which the agent's own Account holds and otherwise sends only
// as they change (agents/0013). A retired one says only that it is (agents/0014). The owner's next wake queues agents/retell for FIRST_MS later, which
// asks RETELL_PAGE agents, one call each, and queues itself for the rest. Asking twice is harmless: the same facts say the same thing.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import type * as Client from "../client.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents one agents/retell message asks: each one call. */
const RETELL_PAGE = 8;

/**
 * How long after the owner wakes on this code the asking starts. A deploy reaches each object when it next
 * restarts, so for a few minutes an agent can tell its home something the home's older code can't read,
 * which the home refuses and nobody sends again.
 */
const FIRST_MS = 10 * 60_000;

/** How long until an agent that couldn't answer is asked again. */
const AGAIN_MS = 60_000;

/**
 * agents/retell: ask the next page, where it stands being AgentsRetell's; or, with `agentId`, the one
 * agent that couldn't answer with its page.
 */
interface AgentsRetellMessage {
  readonly type: "agents/retell";
  readonly agentId?: number;
}

function enqueue(context: Account.Context, scheduled: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "agents/retell" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/** At a wake: queue the asking where it's due and not queued yet. */
function resume(context: Account.Context): void {
  if (AgentsSql.selectRetell(context.sql)?.queued !== false) return;
  context.storage.transactionSync(() => {
    AgentsSql.setRetellQueued(context.sql);
    enqueue(context, Date.now() + FIRST_MS);
  });
}

/**
 * The agents/retell message, at the owner: ask the next page (POST /session/retell, 1 each), then
 * queue the next. An agent that refuses (it's gone) is passed over. One that can't answer now gets a
 * message of its own, so it's asked again without holding up those after it.
 */
async function retell(
  context: Account.Context,
  message: AgentsRetellMessage,
): Promise<void> {
  const { sql } = context;
  if (message.agentId !== undefined) {
    await ask(await askerOf(context), message.agentId);
    return;
  }
  const state = AgentsSql.selectRetell(sql);
  if (state === undefined) return;
  const ids = AgentsSql.selectMadeAfter(sql, state.after, RETELL_PAGE);
  const again: number[] = [];
  if (ids.length > 0) {
    const asker = await askerOf(context);
    for (const id of ids)
      try {
        await ask(asker, id);
      } catch (error) {
        console.error("agents/retell: an agent didn't answer", id, error);
        again.push(id);
      }
  }
  const last = ids.at(-1);
  context.storage.transactionSync(() => {
    AgentsSql.setRetellAfter(
      sql,
      last === undefined || ids.length < RETELL_PAGE ? null : last,
    );
    for (const agentId of again)
      QueueSql.enqueue(
        sql,
        { type: "agents/retell", agentId },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + AGAIN_MS,
        },
      );
    if (ids.length === RETELL_PAGE) enqueue(context, Date.now());
  });
}

async function askerOf(
  context: Account.Context,
): Promise<Client.AccountAccess> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "retell",
    aud: ["auth"],
    acting: { for: context.entity.accountId },
    rid: crypto.randomUUID(),
  });
  return { AccountDomain: context.env.AccountDomain, token };
}

/** Ask one agent (1 call); it throws when the agent can't answer now. */
async function ask(
  access: Client.AccountAccess,
  accountId: number,
): Promise<void> {
  try {
    await SessionClient.retell(access, { accountId });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    console.error("agents/retell: an agent refused", accountId, error);
  }
}

export type { AgentsRetellMessage as RetellMessage };
export { FIRST_MS, RETELL_PAGE, resume, retell };
