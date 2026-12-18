// A hook's `$.start`: the agent its matcher names, asked of auth (docs/using/mods.md "Start an
// agent"). The repository never calls auth, so the start goes by Workers Queue, `githost-mod-start`,
// and auth answers on POST /push-hooks/start-answer.
//
// Before anything is queued, in the transaction that records the run and with no call (`planStart`):
// the act was a writer's, register.ts has a landing, and the hook is under
// STARTS_PER_HOUR here. Then `pushhooks/start`, its own message: the agent's and the repository
// owner's logins (directory 2), and the send (1). auth checks the rest at the agent: whoever landed
// the file could start it by hand, it has a budget with some left, nobody stopped it,
// and it isn't running already. Its answer is recorded on the run once, however often it comes.
//
// A matcher may name no agent but where to find one: `start: {assignee: globs}` or `{reviewer: globs}`
// (program project/hooks notebooks/api-as-author.md §6). Then `planStart` reads the subject's
// assignees or requested reviewers, with who assigned or asked for each and what they were here as
// then, from this repository's own tables; `receiveStart` names them in the same two directory calls
// and picks the one agent the globs match that a writer other than itself chose. auth then refuses
// it if its own chain chose it.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  type RunCause,
  type StartPick,
  startGlobMatches,
} from "@githost/hooks/types";
import type * as Events from "../events/events.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RecordSql from "../record/record-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { againAt, messageOf, TRIES } from "./pushhooks-events.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import type { Landing } from "./pushhooks.ts";

/** The most agents one hook starts in a repository in an hour: what keeps a mod from running away with itself. */
const STARTS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/** Someone the event's subject names, as its row keeps them: assigned, or asked to review. */
interface Candidate {
  /** By id (an issue's or a pull request's row), or by login (an issue file's front matter). */
  readonly id: number | null;
  readonly login: string | null;
  /** The act that chose them; Acts.NOBODY where githost doesn't know who did. */
  readonly act: Acts.Id;
}

/** A start whose agent the event names (StartPick): what `receiveStart` picks from. */
interface Pick {
  readonly by: "assignee" | "reviewer";
  readonly globs: readonly string[];
  /** The one `$.start({agent})` chose; null: the only one there is. */
  readonly agent: string | null;
  /** The issue's or pull request's number. */
  readonly number: number;
  readonly candidates: readonly Candidate[];
}

/** One hook's start, off the transaction that recorded its run. */
interface StartMessage {
  readonly type: "pushhooks/start";
  readonly run: number;
  readonly hook: string;
  /** The agent's login, as the hook's matcher names it (owner/agent); for a pick, "an agent". */
  readonly agent: string;
  /** Present when the matcher names where to find the agent instead of the agent. */
  readonly pick?: Pick;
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
  readonly start: string | StartPick | undefined;
  /** `$.start({agent})`: which of the agents a StartPick finds; undefined: the only one. */
  readonly agent?: string | undefined;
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
 * Issue or pull request `number`'s assignees, with who assigned each. An issue file's are by login,
 * as its front matter names them, so only the agents the globs match are kept; a name its diff pass
 * didn't see assigned (a rebuild's) has no one.
 */
function assignedTo(
  sql: Repo.Context["sql"],
  number: number,
  globs: readonly string[],
): Candidate[] {
  const path = IssuesSql.selectFilePath(sql, number);
  if (path === undefined)
    return IssuesSql.selectAssigned(sql, number).map((a) => ({
      id: a.accountId,
      login: null,
      act: a.act,
    }));
  const row = RecordSql.selectFileRow(sql, "record_files", path);
  const front = row === undefined ? undefined : RecordOps.frontOf(row.front);
  const kept = new Map(
    RecordSql.selectAssignedWith(sql, path).map((r) => [r.assignee, r.act]),
  );
  return RecordOps.assigneesOf(front)
    .filter((n) => n.includes("/") && globs.some((g) => startGlobMatches(g, n)))
    .map((login) => ({
      id: null,
      login,
      act: kept.get(login) ?? Acts.NOBODY,
    }));
}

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
  landing: Landing | null,
  now: number,
): void {
  const { sql, entity } = context;
  const named = typeof ask.start === "string" ? ask.start : "an agent";
  const refuse = (why: string): void =>
    PushHooksSql.headRun(sql, ask.run, `didn't start ${named}: ${why}`);
  if (ask.start === undefined) return refuse("its matcher names no agent");
  if (act.standing !== "writer")
    return refuse(
      `${act.sender} can't push here, and only someone who can sets off a start`,
    );
  const by = landing?.by ?? null;
  if (by === null)
    return refuse("githost doesn't know who landed register.ts");
  const cannot = PushHooksLanding.cannotStart(landing?.carried ?? null);
  if (cannot !== null) return refuse(cannot);
  const { subject } = act.cause;
  const number = /^[1-9][0-9]*$/.test(subject.id) ? Number(subject.id) : null;
  const onPull = subject.type === "pull_request" && number !== null;
  let pick: Pick | undefined;
  if (typeof ask.start !== "string") {
    const by = "assignee" in ask.start ? "assignee" : "reviewer";
    const globs =
      "assignee" in ask.start ? ask.start.assignee : ask.start.reviewer;
    if (number === null || (subject.type !== "issue" && !onPull))
      return refuse(
        `start: {${by}} takes its agent from an issue or a pull request, and this was about ${subject.type} ${subject.id}`,
      );
    if (by === "reviewer" && !onPull)
      return refuse(
        `#${String(number)} is an issue, and only a pull request has review requests`,
      );
    pick = {
      by,
      globs,
      agent: ask.agent ?? null,
      number,
      candidates:
        by === "reviewer"
          ? PullsSql.selectRequested(sql, number).map((r) => ({
              id: r.accountId,
              login: null,
              act: r.act,
            }))
          : assignedTo(sql, number, globs),
    };
  }
  if (PushHooksSql.startsSince(sql, ask.hook, now - HOUR_MS) >= STARTS_PER_HOUR)
    return refuse(
      `a hook starts at most ${String(STARTS_PER_HOUR)} agents an hour here`,
    );
  // A fork's pull request is said so in the line githost writes above the hook's words.
  const head = onPull ? PullsSql.selectRow(sql, number)?.headRepoId : undefined;
  const fork = head !== undefined && head !== entity.repoId;
  PushHooksSql.insertStart(
    sql,
    {
      key: keyOf(entity.repoId, ask.run),
      run: ask.run,
      hook: ask.hook,
      agent: named,
    },
    now,
  );
  QueueSql.enqueue<StartMessage>(
    sql,
    {
      type: "pushhooks/start",
      run: ask.run,
      hook: ask.hook,
      agent: named,
      ...(pick === undefined ? {} : { pick }),
      goal: ask.goal,
      message: ask.message,
      cause: {
        ...act.cause,
        brought: act.brought,
        ...(fork ? { fork: true } : {}),
      },
      lander: personOf(by),
      at: now,
      attempt: 1,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Where a start goes: the port's, else the queue auth consumes. */
function sender(context: Repo.Context): {
  readonly send: Repo.StartsPort["send"];
} {
  return (
    context.ports.starts ?? {
      async send(message) {
        await context.env.ModStartQueue.send(message);
      },
    }
  );
}

/** A candidate named: by id and login, once the directory has said both. */
interface Named {
  readonly id: number;
  readonly login: string;
  readonly by: Acts.Def;
}

/**
 * The agent a pick starts, or why none: of the candidates, the agents the globs match; of those, the
 * ones a writer chose who isn't the agent itself. `$.start({agent})` chooses among several.
 */
function picked(
  p: Pick,
  named: readonly Named[],
  loginOf: (id: number) => string,
): Named | { readonly why: string } {
  const n = `#${String(p.number)}`;
  const set = p.globs.join(", ");
  const matched = named.filter(
    (c) =>
      c.login.includes("/") &&
      p.globs.some((g) => startGlobMatches(g, c.login)),
  );
  const assigned = p.by === "assignee";
  if (matched.length === 0)
    return {
      why: assigned
        ? `no agent matching ${set} is assigned to ${n}`
        : `no agent matching ${set} is asked to review ${n}`,
    };
  /** Why `c` doesn't count, or null when it does. */
  const why = (c: Named): string | null => {
    if (c.by.accountId === null)
      return assigned
        ? `githost doesn't know who assigned ${c.login} to ${n}: assign it again`
        : `githost doesn't know who asked ${c.login} to review ${n}: ask again`;
    if (c.by.accountId === c.id)
      return `${c.login} ${assigned ? "assigned itself" : "asked itself to review"}, and a mod doesn't start an agent that picked itself`;
    if (Acts.standingOf(c.by) !== "writer")
      return `${c.login} was ${assigned ? "assigned" : "asked to review"} by ${loginOf(c.by.accountId)}, who can't push here, and only someone who can picks the agent a mod starts`;
    return null;
  };
  if (p.agent !== null) {
    const chosen = matched.find(
      (c) => c.login.toLowerCase() === p.agent?.toLowerCase(),
    );
    if (chosen === undefined)
      return {
        why: `${p.agent} isn't an agent matching ${set} ${assigned ? "assigned to" : "asked to review"} ${n}`,
      };
    const no = why(chosen);
    return no === null ? chosen : { why: no };
  }
  const counted = matched.filter((c) => why(c) === null);
  const [only] = counted;
  if (only !== undefined && counted.length === 1) return only;
  if (counted.length > 1)
    return {
      why: `more than one agent matching ${set} is ${assigned ? "assigned to" : "asked to review"} ${n} (${counted.map((c) => c.login).join(", ")}): say which with $.start({agent})`,
    };
  return { why: matched.map((c) => why(c)).join("; ") };
}

/** pushhooks/start: the agent's id and the repository's owner/name, then the start, to auth. */
async function receiveStart(
  access: Repo.ContextAccess,
  m: StartMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  const key = keyOf(entity.repoId, m.run);
  /** Refused here: answered, so auth's late answer changes nothing, and said on the run. */
  const refuse = (agent: string, why: string): void =>
    context.storage.transactionSync(() => {
      PushHooksSql.answerStart(sql, key, Date.now());
      PushHooksSql.headRun(sql, m.run, `didn't start ${agent}: ${why}`);
    });
  try {
    const { pick } = m;
    // The directory's two calls: logins to ids (the named agent, or an issue file's names), then ids
    // to logins (the owner, whoever landed the file, and the candidates and who chose them).
    const byLogin =
      pick === undefined
        ? [m.agent.toLowerCase()]
        : pick.candidates.flatMap((c) =>
            c.id === null && c.login !== null ? [c.login.toLowerCase()] : [],
          );
    const ids =
      byLogin.length === 0
        ? new Map<string, number>()
        : await context.ports.directory.ids(byLogin);
    const candidates = (pick?.candidates ?? []).flatMap((c) => {
      const id = c.id ?? ids.get(c.login?.toLowerCase() ?? "");
      return id === undefined
        ? []
        : [{ id, by: acts.get(c.act) ?? Acts.nobody }];
    });
    const logins = await context.ports.directory.logins([
      ...new Set([
        entity.ownerId,
        m.lander.id,
        ...candidates.flatMap((c) => (c.by === null ? [c.id] : [c.id, c.by])),
      ]),
    ]);
    const owner = logins.get(entity.ownerId);
    if (owner === undefined)
      throw new Error("the repository's owner has no login");
    let agentId: number;
    let agent = m.agent;
    let picker: Inbound.ModStartPerson | undefined;
    if (pick === undefined) {
      const id = ids.get(m.agent.toLowerCase());
      if (id === undefined) return refuse(m.agent, "there's no such agent");
      agentId = id;
    } else {
      const got = picked(
        pick,
        candidates.flatMap((c) => {
          const login = logins.get(c.id);
          return login === undefined ? [] : [{ ...c, login }];
        }),
        (id) => logins.get(id) ?? "someone githost no longer knows",
      );
      if ("why" in got) return refuse(m.agent, got.why);
      agentId = got.id;
      agent = got.login;
      if (got.by.accountId !== null)
        picker = {
          id: got.by.accountId,
          kind: Acts.kindOf(got.by),
          login: logins.get(got.by.accountId) ?? "",
        };
      context.storage.transactionSync(() => {
        PushHooksSql.setStartAgent(sql, key, agent);
      });
    }
    const lander = logins.get(m.lander.id);
    if (lander === undefined)
      return refuse(
        agent,
        "whoever landed register.ts no longer has an account: land it again",
      );
    await sender(context).send({
      kind: "mod-start",
      key,
      agentId,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        name: `${owner}/${entity.name}`,
      },
      run: m.run,
      hook: m.hook,
      lander: { ...m.lander, login: lander },
      ...(picker === undefined ? {} : { picker }),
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
        PushHooksSql.answerStart(sql, key, Date.now());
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
    // Accepted, not yet running: its guide is read and its runner's job queued after (auth's 202).
    if (answer.session !== null)
      PushHooksSql.noteRun(
        sql,
        start.run,
        `asked githost to start ${start.agent} (session ${answer.session})`,
      );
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

export type { Candidate, Pick, StartAnswer, StartAsk, StartMessage };
export {
  answerStart,
  parseAnswer,
  planStart,
  receiveStart,
  STARTS_PER_HOUR,
  startPolicies as policies,
};
