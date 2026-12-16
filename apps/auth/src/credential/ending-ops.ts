// The warning before agents' tokens run out. A token one with an end gives ends when it does
// (endGivenBy), and an agent left with none is paused. So a week before, and again the day before,
// the person it answers to hears, once for all the agents whose tokens end together.
//
// Each agent looks at its own tokens, so an agent that another agent made is counted too, and one
// that was carried on, or has a token that lasts longer, isn't. It tells its person's Account (1),
// which waits GATHER_MS for the others and writes one notice (notice-ops.ts delivers it).
//
// Not warned about: an agent in a session on githost, which needs no token of its own, and one
// stopped, revoked or retired. An agent given a token with less than a day left isn't either: the answer
// that gave it said when it ends.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as CredentialClient from "./credential-client.ts";
import type * as Credential from "./credential.ts";
import * as EndingSql from "./ending-sql.ts";

const DAY_MS = 24 * 3600_000;

/** How long before the end each warning comes, the first one first. */
const WARNINGS: readonly {
  readonly warning: Credential.EndingWarning;
  readonly before: number;
}[] = [
  { warning: "week", before: 7 * DAY_MS },
  { warning: "day", before: DAY_MS },
];

/** After the first agent of a group says its tokens end, how long the person's Account waits for the rest. */
const GATHER_MS = 10 * 60_000;

/** A person's Account that didn't answer is told again this much later. */
const RETRY_MS = 30 * 60_000;

/** A wake's subrequests at most: telling the person's Account. */
const WAKE_COST = 1;

/** When the next warning about tokens that end at `end` is due; null when none is left. */
function nextWarning(end: number, now: number): number | null {
  const next = WARNINGS.find(({ before }) => now < end - before);
  return next === undefined ? null : end - next.before;
}

/** Wake this agent at `dueAt`, unless it wakes as soon already. */
function wakeAt(context: Account.Context, dueAt: number, now: number): void {
  const { sql, entity } = context;
  const held = EndingSql.selectWake(sql, entity.accountId);
  if (held !== undefined && held.dueAt > now && held.dueAt <= dueAt) return;
  const generation = (held?.generation ?? 0) + 1;
  EndingSql.upsertWake(sql, {
    accountId: entity.accountId,
    dueAt,
    generation,
  });
  QueueSql.enqueue(
    sql,
    { type: "credential/ending", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** Schedule the next warning about an agent's tokens as they now stand, after any change to them. */
function schedule(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return;
  const end = EndingSql.selectLastEnd(sql, entity.accountId, now);
  const due = end === null ? null : nextWarning(end, now);
  if (due !== null) wakeAt(context, due, now);
}

/**
 * The wake: when the agent's last token ends within a week and it would be paused then, its person's
 * Account is told (1). A call that fails is made again later, until the token has ended. Never throws.
 */
async function wake(
  context: Account.Context,
  generation: number,
  now: number,
): Promise<void> {
  const { sql, entity, env } = context;
  if (EndingSql.selectWake(sql, entity.accountId)?.generation !== generation)
    return;
  if (
    entity.type !== "Bot" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null
  )
    return;
  const end = EndingSql.selectLastEnd(sql, entity.accountId, now);
  if (end === null) return;
  const passed = WARNINGS.filter(({ before }) => now >= end - before).at(-1);
  if (
    passed !== undefined &&
    SessionSql.selectOpen(sql, entity.accountId) === undefined &&
    StopOps.factOf(context) === null
  ) {
    const personId =
      AgentsSql.selectTree(sql, entity.accountId)?.chain.at(-1) ??
      entity.ownerId;
    try {
      await CredentialClient.tellEnding(
        {
          AccountDomain: env.AccountDomain,
          token: await signService({
            keys: env.SERVICE_KEYS,
            purpose: "tree",
            aud: ["auth"],
            acting: { for: personId },
            rid: crypto.randomUUID(),
          }),
        },
        { accountId: personId },
        {
          agentId: entity.accountId,
          login: entity.login,
          endsAt: end,
          warning: passed.warning,
        },
      );
    } catch (error) {
      console.error("tokens ending: the person wasn't told", personId, error);
      wakeAt(context, now + RETRY_MS, now);
      return;
    }
  }
  schedule(context, now);
}

/** At the person an agent answers to: its tokens end. The first of a group queues their one notice. */
function hear(
  context: Account.Context,
  body: Credential.EndingBody,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    EndingSql.pruneEnding(sql, now);
    if (body.endsAt <= now) return;
    const waiting = EndingSql.countUntold(sql, body.endsAt, body.warning).n > 0;
    if (!EndingSql.insertEnding(sql, body) || waiting) return;
    QueueSql.enqueue(
      sql,
      {
        type: "credential/ending-notice",
        endsAt: body.endsAt,
        warning: body.warning,
      },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Math.min(now + GATHER_MS, body.endsAt),
      },
    );
  });
}

/** The notice for the agents of one warning that none has counted yet. */
function tell(
  context: Account.Context,
  endsAt: number,
  warning: Credential.EndingWarning,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const { n, login } = EndingSql.countUntold(sql, endsAt, warning);
    if (n === 0 || login === null) return;
    EndingSql.markTold(sql, endsAt, warning);
    const on = new Date(endsAt).toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
    NoticeOps.record(
      context,
      "tokens-ending:" + [endsAt, warning, now].join(":"),
      n === 1
        ? "The token of " +
            login +
            " ends on " +
            on +
            ". It pauses then, with its work where it is."
        : "The tokens of " +
            String(n) +
            " agents end on " +
            on +
            ". They pause then, with their work where it is.",
      "/agents",
      now,
    );
  });
}

export { WAKE_COST, hear, schedule, tell, wake };
