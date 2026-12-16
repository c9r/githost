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

/** Agents a step carries on. */
const CARRY_PAGE = 8;

/** A carry's subrequests at most: a call to each agent's Account. */
const CARRY_COST = CARRY_PAGE;

/** Agents whose Accounts didn't answer are asked again this much later, after the rest. */
const CARRY_RETRY_MS = 30_000;

/** A wake's subrequests at most: the person's Account forgets the old end, and hears the new one. */
const WAKE_COST = 2;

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
    toldEnd: held?.toldEnd ?? null,
  });
  QueueSql.enqueue(
    sql,
    { type: "credential/ending", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/**
 * Schedule what an agent's tokens as they now stand call for, after any change to them: the next
 * warning, or at once, telling its person that the end in their list isn't so any more.
 */
function schedule(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return;
  const end = EndingSql.selectLastEnd(sql, entity.accountId);
  const told = EndingSql.selectWake(sql, entity.accountId)?.toldEnd ?? null;
  const due =
    told !== null && told !== end
      ? now
      : end === null
        ? null
        : nextWarning(end, now);
  if (due !== null) wakeAt(context, due, now);
}

/** The person an agent answers to: the one its chain starts from. */
const personOf = (context: Account.Context, agent: Account.BotDef): number =>
  AgentsSql.selectTree(context.sql, agent.accountId)?.chain.at(-1) ??
  agent.ownerId;

/**
 * auth's own claim acting for that person: `tree` for what it records at their Account, `carry` at an
 * agent's for what they pressed, signed in, which no other claim may say.
 */
async function ownAccess(
  { env }: Account.Context,
  purpose: "tree" | "carry",
  personId: number,
): Promise<Client.AccountAccess> {
  return {
    AccountDomain: env.AccountDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose,
      aud: ["auth"],
      acting: { for: personId },
      rid: crypto.randomUUID(),
    }),
  };
}

/**
 * The wake. An end its person's list has that isn't so any more is taken out of it (1). Then, when the
 * agent's last token ends within a week and it would be paused, they're told (1). A call that fails is
 * made again later. Never throws.
 */
async function wake(
  context: Account.Context,
  generation: number,
  now: number,
): Promise<void> {
  const { sql, entity } = context;
  const held = EndingSql.selectWake(sql, entity.accountId);
  if (held?.generation !== generation) return;
  if (
    entity.type !== "Bot" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null
  )
    return;
  const end = EndingSql.selectLastEnd(sql, entity.accountId);
  const person = { accountId: personOf(context, entity) };
  const passed =
    end === null || end <= now
      ? undefined
      : WARNINGS.filter(({ before }) => now >= end - before).at(-1);
  const saysEnd =
    passed !== undefined &&
    SessionSql.selectOpen(sql, entity.accountId) === undefined &&
    StopOps.factOf(context) === null;
  /** What the person's list has for it now, kept with the wake as it stands after the call. */
  const told = (toldEnd: number | null): void => {
    const wake = EndingSql.selectWake(sql, entity.accountId);
    if (wake !== undefined) EndingSql.upsertWake(sql, { ...wake, toldEnd });
  };
  try {
    if (held.toldEnd !== null && held.toldEnd !== end) {
      await CredentialClient.forgetEnding(
        await ownAccess(context, "tree", person.accountId),
        person,
        entity.accountId,
      );
      told(null);
    }
    if (end !== null && passed !== undefined && saysEnd) {
      await CredentialClient.tellEnding(
        await ownAccess(context, "tree", person.accountId),
        person,
        {
          agentId: entity.accountId,
          login: entity.login,
          chain: (
            AgentsSql.selectTree(sql, entity.accountId)?.chain ?? []
          ).filter((id) => id !== person.accountId),
          endsAt: end,
          madeAt: entity.createdAt,
          usedAt: EndingSql.selectLastUsed(sql, entity.accountId, now),
          warning: passed.warning,
        },
      );
      told(end);
    }
  } catch (error) {
    console.error("tokens ending: the person wasn't told", person, error);
    wakeAt(context, now + RETRY_MS, now);
    return;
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
      "/settings/tokens/ending",
      now,
    );
  });
}

/** GET /tokens/ending: the person's agents whose tokens end within a week, or have ended. */
function list(context: Account.Context): Credential.EndingList {
  const rows = EndingSql.selectEnding(context.sql, Credential.MAX_ENDING + 1);
  return {
    agents: rows.slice(0, Credential.MAX_ENDING),
    more: rows.length > Credential.MAX_ENDING,
  };
}

/** 422 unless `expiresAt` is a time within a year. */
function requireWithinAYear(expiresAt: number, now: number): void {
  if (expiresAt <= now || expiresAt > now + Credential.MAX_TOKEN_MS)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "expiresAt: a time within a year",
    });
}

function queueCarry(
  context: Account.Context,
  after: number,
  scheduled: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "credential/carry", after },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled },
  );
}

/**
 * PUT /tokens/ending: one press carries on any of the person's list. Each is marked and the queue
 * does them, CARRY_PAGE at a time. The person, in a session they signed in to (requireSignedIn): a
 * token, or a session one opened, could otherwise keep its own agents going. An id that isn't in
 * the list is left out.
 */
function carryListed(
  context: Account.Context,
  { agents, expiresAt }: Credential.CarryBody,
  now: number,
): void {
  requireWithinAYear(expiresAt, now);
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const waiting = EndingSql.selectCarried(sql, 0, 1).length > 0;
    const marked = agents.filter((id) =>
      EndingSql.markCarried(sql, id, expiresAt),
    );
    if (marked.length > 0 && !waiting) queueCarry(context, 0, now);
  });
}

/**
 * Carry on the next CARRY_PAGE of the agents pressed for, with ids past `after` (1 each). One whose
 * Account refuses keeps its place in the list, with what it said; one with nothing to carry on leaves
 * it. One that doesn't answer is passed, and asked again after the rest. Never throws.
 */
async function carryStep(
  context: Account.Context,
  after: number,
): Promise<void> {
  const { sql, entity } = context;
  const page = EndingSql.selectCarried(sql, after, CARRY_PAGE);
  const access = await ownAccess(context, "carry", entity.accountId);
  for (const { agentId, until } of page) {
    try {
      await CredentialClient.carryOn(
        access,
        { accountId: agentId },
        { expiresAt: until },
      );
      EndingSql.deleteEnding(sql, agentId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500)
        console.error("carry on: an agent didn't answer", agentId, error);
      else if (error.status === 409) EndingSql.deleteEnding(sql, agentId);
      else EndingSql.markRefused(sql, agentId, error.message);
    }
  }
  const last = page.at(-1)?.agentId ?? after;
  if (EndingSql.selectCarried(sql, last, 1).length > 0)
    queueCarry(context, last, Date.now());
  // Those that didn't answer, and any pressed for behind the cursor meanwhile.
  else if (EndingSql.selectCarried(sql, 0, 1).length > 0)
    queueCarry(context, 0, Date.now() + CARRY_RETRY_MS);
}

/**
 * Who carries this agent on: a person in a session they signed in to, or the person auth's own claim
 * acts for, whose Account checked that (carryListed). Null for anyone else.
 */
function carrierOf(access: Account.ContextAccess): number | null {
  const principal = AccountOps.principalOf(access);
  if (principal !== undefined)
    return principal.kind === "user" &&
      principal.credential.kind === "signed-in"
      ? principal.id
      : null;
  const { caller } = access;
  return caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
    ? caller.opened.claims.acting.id
    : null;
}

/**
 * PUT /tokens/end: the agent's tokens that end last go on until `expiresAt`, run out or not; one that
 * was revoked or replaced never does. For its person owner, or an owner of its organization (its
 * Tenant says, 1). 409 when no token of it can: it's revoked or retired, or none ends sooner.
 */
async function carryOn(
  access: Account.ContextAccess,
  { expiresAt }: Credential.EndBody,
): Promise<Credential.EndBody> {
  const { context } = access;
  const { entity, sql } = context;
  if (entity.type !== "Bot")
    throw new HttpError({
      status: 422,
      type: "not-an-agent",
      message: "Only an agent is carried on",
    });
  const carrier = carrierOf(access);
  if (
    carrier === null ||
    (carrier !== entity.ownerId &&
      !(await AccountOps.orgStandingOf(access, entity.ownerId, carrier)).owner)
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only its owner, signed in, carries an agent on",
    });
  const now = Date.now();
  requireWithinAYear(expiresAt, now);
  // Read after the await: it may have been revoked meanwhile.
  const { revokedAt, retiredAt } = context.entity;
  if (
    revokedAt !== null ||
    retiredAt !== null ||
    EndingSql.moveLastEnd(sql, entity.accountId, expiresAt) === 0
  )
    throw new HttpError({
      status: 409,
      type: "nothing-to-carry-on",
      message:
        "It has no token to carry on until then: they're revoked, or last longer already. Give it a new one",
    });
  schedule(context, now);
  return { expiresAt };
}

export {
  CARRY_COST,
  WAKE_COST,
  carryListed,
  carryOn,
  carryStep,
  hear,
  list,
  schedule,
  tell,
  wake,
};
