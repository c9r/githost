// A hook's `$.start`: the agent its matcher names, asked of auth (docs/using/mods.md "Start an
// agent"). The repository never calls auth, so the start goes by Workers Queue, `githost-mod-start`,
// and auth answers on POST /push-hooks/start-answer.
//
// Before anything is queued, in the transaction that records the run and with no call (`planStart`):
// the act was a writer's, githost knows who landed register.ts, and the hook is under
// STARTS_PER_HOUR here. Then `pushhooks/start`, its own message: the agent's and the repository
// owner's logins (directory 2), and the send (1). auth checks the rest at the agent: whoever landed
// the file could start it by hand, it has a budget with some left, nobody stopped it, and it isn't
// running already. Its answer is recorded on the run once, however often it comes.
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { RunCause } from "@githost/hooks/types";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import { againAt, messageOf, TRIES } from "./pushhooks-events.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";

/** The most agents one hook starts in a repository in an hour: what keeps a mod from running away with itself. */
const STARTS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/** One hook's start, off the transaction that recorded its run. */
interface StartMessage {
  readonly type: "pushhooks/start";
  readonly run: number;
  readonly hook: string;
  /** The agent's login, as the hook's matcher names it (owner/agent). */
  readonly agent: string;
  readonly goal: number | null;
  readonly message: string;
  readonly cause: Inbound.ModStartMessage["cause"];
  /** By id: their logins are read when it's sent. */
  readonly lander: Lander;
  readonly at: number;
  readonly attempt: number;
}

/** What one hook asked to start, as the run recorded it. */
interface StartAsk {
  readonly run: number;
  readonly hook: string;
  /** The hook's matcher's `start`; undefined when it has none, which the check has refused already. */
  readonly agent: string | undefined;
  readonly goal: number | null;
  readonly message: string;
}

/** The answer's body: auth's, once it has checked at the agent. */
interface StartAnswer {
  readonly key: string;
  /** The session started; null when it was refused. */
  readonly session: string | null;
  /** Why it was refused, a sentence the run shows; null when started. */
  readonly why: string | null;
}

type Lander = Omit<Inbound.ModStartPerson, "login">;

/** An agent is an account with an owner; a person has none. */
const personOf = (a: {
  readonly accountId: number;
  readonly ownerId: number | null;
}): Lander => ({
  id: a.accountId,
  kind: a.ownerId === null ? "user" : "agent",
});

const keyOf = (repoId: number, run: number): string =>
  `r${String(repoId)}.${String(run)}`;

/**
 * A start's first checks, inside the transaction that records the run: refused on the run in words,
 * else counted and queued. A refusal is noted first on the run, which keeps its outcome, what it
 * logged and its other effects: the hook did what it should, and something it asked for wasn't done. Only a
 * start githost couldn't get an answer to fails the run. `cause` is null for a push, whose run has none of its own.
 */
function planStart(
  context: Repo.Context,
  ask: StartAsk,
  act: {
    readonly standing: Events.Standing;
    readonly sender: string;
    readonly cause: RunCause;
    readonly brought: boolean;
  },
  landing: Acts.Id,
  now: number,
): void {
  const { sql, entity } = context;
  const refuse = (why: string): void =>
    PushHooksSql.headRun(
      sql,
      ask.run,
      `didn't start ${ask.agent ?? "an agent"}: ${why}`,
    );
  if (ask.agent === undefined) return refuse("its matcher names no agent");
  if (act.standing !== "writer")
    return refuse(
      `${act.sender} can't push here, and only someone who can sets off a start`,
    );
  if (landing === Acts.NOBODY)
    return refuse("githost doesn't know who landed register.ts");
  if (PushHooksSql.startsSince(sql, ask.hook, now - HOUR_MS) >= STARTS_PER_HOUR)
    return refuse(
      `a hook starts at most ${String(STARTS_PER_HOUR)} agents an hour here`,
    );
  PushHooksSql.insertStart(
    sql,
    {
      key: keyOf(entity.repoId, ask.run),
      run: ask.run,
      hook: ask.hook,
      agent: ask.agent,
    },
    now,
  );
  QueueSql.enqueue<StartMessage>(
    sql,
    {
      type: "pushhooks/start",
      run: ask.run,
      hook: ask.hook,
      agent: ask.agent,
      goal: ask.goal,
      message: ask.message,
      cause: { ...act.cause, brought: act.brought },
      landing,
      at: now,
      attempt: 1,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Where a start goes: the port's, else the queue auth consumes. */
function sender(context: Repo.Context): Repo.StartsPort {
  return (
    context.ports.starts ?? {
      async send(message) {
        await context.env.ModStartQueue.send(message);
      },
    }
  );
}

/** pushhooks/start: the agent's id and the repository's owner/name, then the start, to auth. */
async function receiveStart(
  access: Repo.ContextAccess,
  m: StartMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  try {
    const login = m.agent.toLowerCase();
    const agentId = (await context.ports.directory.ids([login])).get(login);
    if (agentId === undefined) {
      context.storage.transactionSync(() => {
        PushHooksSql.answerStart(sql, keyOf(entity.repoId, m.run), Date.now());
        PushHooksSql.headRun(
          sql,
          m.run,
          `didn't start ${m.agent}: there's no such agent`,
        );
      });
      return;
    }
    const landerId = ActsSql.select(sql, m.landing).accountId;
    const acts = ActsSql.selectMany(
      sql,
      (pick?.candidates ?? []).map((c) => c.act),
    );
    const logins = await context.ports.directory.logins([
      entity.ownerId,
      m.lander.id,
    ]);
    const owner = logins.get(entity.ownerId);
    if (owner === undefined)
      throw new Error("the repository's owner has no login");
    const named = (p: Lander): Inbound.ModStartPerson | null => {
      const login = logins.get(p.id);
      return login === undefined ? null : { ...p, login };
    };
    const lander = named(m.lander);
    if (lander === null) {
      context.storage.transactionSync(() => {
        PushHooksSql.answerStart(sql, keyOf(entity.repoId, m.run), Date.now());
        PushHooksSql.headRun(
          sql,
          m.run,
          `didn't start ${m.agent}: whoever landed register.ts no longer has an account`,
        );
      });
      return;
    }
    await sender(context).send({
      kind: "mod-start",
      key: keyOf(entity.repoId, m.run),
      agentId,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        name: `${owner}/${entity.name}`,
      },
      run: m.run,
      hook: m.hook,
      lander,
      goal: m.goal,
      message: m.message,
      cause: m.cause,
      at: m.at,
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      if (m.attempt < TRIES)
        QueueSql.enqueue<StartMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
          },
        );
      else {
        PushHooksSql.answerStart(sql, keyOf(entity.repoId, m.run), Date.now());
        PushHooksSql.failRun(
          sql,
          m.run,
          `didn't start ${m.agent}: failed after ${String(TRIES)} tries: ${messageOf(error)}`,
        );
      }
    });
  }
}

/** POST /push-hooks/start-answer: auth's answer, on the run, once per key; a repeat changes nothing. */
function answerStart(
  context: Repo.Context,
  answer: StartAnswer,
  now: number,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const start = PushHooksSql.answerStart(sql, answer.key, now);
    if (start === undefined) return;
    if (answer.session !== null)
      PushHooksSql.noteRun(sql, start.run, `started ${start.agent}`);
    else
      PushHooksSql.headRun(
        sql,
        start.run,
        `didn't start ${start.agent}: ${answer.why ?? "auth refused it"}`,
      );
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The answer's body, or null when it isn't one. */
function parseAnswer(body: unknown): StartAnswer | null {
  if (!isRecord(body)) return null;
  const { key, session, why } = body;
  if (typeof key !== "string" || key.length > 100) return null;
  if (session !== null && typeof session !== "string") return null;
  if (why !== null && typeof why !== "string") return null;
  if ((session === null) === (why === null)) return null;
  return { key, session, why: why === null ? null : why.slice(0, 500) };
}

const startPolicies: Queue.Policies<StartMessage> = {
  "pushhooks/start": {
    kind: "must-not-be-lost",
    why: "A hook's start, off the transaction that recorded its run: the agent's and the owner's logins, then the start on githost-mod-start for auth to check at the agent. Schedules its own retry, and marks the run after the last; never throws.",
    // The directory 2, the queue 1.
    cost: 3,
  },
};

export type { StartAnswer, StartAsk, StartMessage };
export {
  answerStart,
  parseAnswer,
  planStart,
  receiveStart,
  STARTS_PER_HOUR,
  startPolicies as policies,
};
