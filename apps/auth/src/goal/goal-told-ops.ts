// The agent's goal as its home Tenant hears it (account/goal, MECHANISMS.md §1's listing row): what it
// is, where it stands, the claim on it and the last call. Its brief stays here, and a long sentence or reason
// is cut to a line.
import type * as Account from "../account/account.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as Goal from "./goal.ts";
import * as GoalSql from "./goal-sql.ts";

/** Its goal changed: its home hears it as it stands. In the transaction of the change; never set, nothing. */
function changed(context: Account.Context, now: number): void {
  const { accountId, type } = context.entity;
  const goal = GoalSql.select(context.sql, accountId);
  if (type !== "Bot" || goal === undefined) return;
  const call = goal.lastCall;
  StreamOps.record(
    context,
    {
      type: "account/goal",
      accountId,
      state: goal.state,
      sentence: Goal.leadOf(goal.sentence),
      setBy: goal.setBy,
      setAt: goal.setAt,
      claim: goal.claim,
      lastCall:
        call === null
          ? null
          : {
              verdict: call.verdict,
              by: call.by,
              at: call.at,
              reason: Goal.leadOf(call.reason),
              evidence: call.evidence,
            },
      version: goal.version,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

export { changed };
