// The warning before agents' tokens run out, and carrying them on. A token one with an end gives ends when it does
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
//
// Carrying one on moves the end of the tokens it already has (carryOn), so there's nothing to copy. A
// person does it, signed in: a token that could would keep its own agents going.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import type * as Client from "../client.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as CredentialClient from "./credential-client.ts";
import * as CredentialSql from "./credential-sql.ts";
import * as Credential from "./credential.ts";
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

/** Most agents GET /tokens/ending names. */
const LISTED = 200;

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

/** The person an agent answers to: the one its chain starts from. */
const personOf = (context: Account.Context, agent: Account.BotDef): number =>
  AgentsSql.selectTree(context.sql, agent.accountId)?.chain.at(-1) ??
  agent.ownerId;

/** auth's own claim at that person's Account. */
async function personAccess(
  { env }: Account.Context,
  personId: number,
): Promise<Client.AccountAccess> {
  return {
    AccountDomain: env.AccountDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose: "tree",
      aud: ["auth"],
      acting: { for: personId },
      rid: crypto.randomUUID(),
    }),
  };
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
  const { sql, entity } = context;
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
    const personId = personOf(context, entity);
    try {
      await CredentialClient.tellEnding(
        await personAccess(context, personId),
        { accountId: personId },
        {
          agentId: entity.accountId,
          login: entity.login,
          endsAt: end,
          madeAt: entity.createdAt,
          usedAt: EndingSql.selectLastUsed(sql, entity.accountId, now),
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
    EndingSql.pruneEnding(sql, now - CredentialSql.ENDED_TOKEN_KEEP_MS);
    if (body.endsAt <= now) return;
    const waiting = EndingSql.countUntold(sql, body.endsAt, body.warning).n > 0;
    if (!EndingSql.upsertEnding(sql, body) || waiting) return;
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

/** GET /tokens/ending: the person's agents whose tokens end within a week, or have ended. */
function list(context: Account.Context): Credential.EndingList {
  const rows = EndingSql.selectEnding(context.sql, LISTED + 1);
  return { agents: rows.slice(0, LISTED), more: rows.length > LISTED };
}

/**
 * PUT /tokens/end: the agent's tokens that end last go on until `expiresAt`, run out or not; one that
 * was revoked or replaced never does. Its person owner, or an owner of its organization (its Tenant
 * says, 1), in a session they signed in to: never a token, nor a session one opened, or a stolen token
 * could keep its own agents going. 409 when no token of it can: it's revoked or retired, or none ends
 * sooner. Then the person it answers to forgets it (1); unheard, their list names it until it ends.
 */
async function carryOn(
  access: Account.ContextAccess,
  { expiresAt }: Credential.EndBody,
): Promise<Credential.EndBody> {
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    principal.credential.kind !== "signed-in" ||
    (!AccountOps.isPersonOwner(access) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only an agent's owner carries it on, in a session they signed in to",
    });
  const { entity, sql } = context;
  const now = Date.now();
  if (expiresAt <= now || expiresAt > now + Credential.MAX_TOKEN_MS)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "expiresAt: a time within a year",
    });
  if (entity.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "not-an-agent",
      message: "Only an agent is carried on",
    });
  if (
    entity.revokedAt !== null ||
    entity.retiredAt !== null ||
    EndingSql.moveLastEnd(sql, entity.accountId, expiresAt) === 0
  )
    throw new HttpError({
      status: 409,
      type: "nothing-to-carry-on",
      message:
        "It has no token to carry on until then: they're revoked, or last longer already. Give it a new one",
    });
  schedule(context, now);
  const personId = personOf(context, entity);
  await CredentialClient.forgetEnding(
    await personAccess(context, personId),
    { accountId: personId },
    entity.accountId,
  ).catch((error: unknown) => {
    console.error("carried on; its person's list still names it", error);
  });
  return { expiresAt };
}

export { WAKE_COST, carryOn, list, hear, schedule, tell, wake };
