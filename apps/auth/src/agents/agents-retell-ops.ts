// The owner asks the agents its list shows that have never told their listing row (listedGeneration
// 0) to tell it again: each one's own Account holds its run, spend, usage, goal and stop, and pushes
// them as it does on any change (session/listed). The list's read makes no call for it: it claims
// those agents (OwnedAgent.retoldAt, at most once an hour each) and queues agents/retell, RETELL_PAGE
// agents a message, one call each. A failed or lost ask is asked again by the next view after the
// hour, so the message may be dropped.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents one agents/retell message asks: each one call. */
const RETELL_PAGE = 8;

/** An agent is asked again no sooner than this after the last ask. */
const RETELL_EVERY_MS = 60 * 60_000;

/** agents/retell: ask these agents (at most RETELL_PAGE) to tell their owner their row again. */
interface AgentsRetellMessage {
  readonly type: "agents/retell";
  readonly ids: readonly number[];
}

/**
 * The agents of a page the owner's list shows that have never told their row, and weren't asked
 * within the hour: claimed now, and asked on the queue. Writes only for those; no call.
 */
function askUnheard(context: Account.Context, ids: readonly number[]): void {
  if (ids.length === 0) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const claimed = AgentsSql.claimRetell(
      context.sql,
      ids,
      now,
      now - RETELL_EVERY_MS,
    );
    for (let i = 0; i < claimed.length; i += RETELL_PAGE)
      QueueSql.enqueue(
        context.sql,
        { type: "agents/retell", ids: claimed.slice(i, i + RETELL_PAGE) },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** The agents/retell message, at the owner: ask each agent (POST /session/retell, 1 each). Never throws. */
async function retell(
  context: Account.Context,
  message: AgentsRetellMessage,
): Promise<void> {
  const owner = context.entity.accountId;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "retell",
    aud: ["auth"],
    acting: { for: owner },
    rid: crypto.randomUUID(),
  });
  for (const id of message.ids.slice(0, RETELL_PAGE))
    try {
      await SessionClient.retell(
        { AccountDomain: context.env.AccountDomain, token },
        { accountId: id },
      );
    } catch (error) {
      // Asked again by the next view after the hour.
      console.error("agents/retell: an agent didn't answer", id, error);
    }
}

export type { AgentsRetellMessage as RetellMessage };
export { RETELL_EVERY_MS, RETELL_PAGE, askUnheard, retell };
