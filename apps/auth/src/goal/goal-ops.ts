// The goal aspect's ops, at an agent's own object: who may set its goal and who may call it, the
// claim between them, and who hears each. A set or a call is told to the agent through its live
// session's goal, which follows this one (session-ops.ts followGoal); a claim goes to whoever set the
// goal, as the agent's message, so it wakes them and passes to their heir if they've retired.
//
// Whether a goal is met is its supervisor's to say, never worked out from what landed.
import * as AuditSql from "@githost/lib/audit-sql";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { agentPage } from "../account/names.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import { signService } from "../sign.ts";
import type * as GoalActor from "./goal-actor.ts";
import * as Goal from "./goal.ts";
import * as GoalSql from "./goal-sql.ts";
import * as GoalToldOps from "./goal-told-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });
const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });
const noGoal = (): HttpError =>
  conflict("no-goal", "It has no goal now: set one first");

// ---- Bodies

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** PUT /goal's body. */
function parseSetBody(body: unknown): Goal.SetBody {
  if (!isRecord(body)) throw invalid("goal: the goal, or null to clear it");
  if (body.goal === null) return { goal: null };
  if (!isRecord(body.goal))
    throw invalid("goal: {sentence, body?, issue?}, or null to clear it");
  const { sentence, body: brief, issue } = body.goal;
  if (
    typeof sentence !== "string" ||
    sentence.trim() === "" ||
    sentence.length > Goal.MAX_SENTENCE
  )
    throw invalid(
      "sentence: what the goal is, at most " +
        String(Goal.MAX_SENTENCE) +
        " characters; the rest goes in body",
    );
  const text = brief ?? "";
  if (
    typeof text !== "string" ||
    new TextEncoder().encode(text).length > Goal.MAX_BODY
  )
    throw invalid("body: Markdown, at most 64 KB");
  return {
    goal: {
      sentence: sentence.trim(),
      body: text,
      issue: parseIssue(issue ?? null),
    },
  };
}

function parseIssue(value: unknown): Goal.Issue | null {
  if (value === null) return null;
  const { repository, ...at } = isRecord(value) ? value : {};
  // A session's goal names the same places, so one reader judges both.
  const read = Session.readGoal({ repo: repository, ...at });
  const issue = read === undefined ? null : Goal.ofSession(read, null).issue;
  if (issue === null)
    throw invalid('issue: {"repository": "owner/name", "number"}, or null');
  return issue;
}

function parseVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw invalid("version: the goal's version this is about");
  return value;
}

/** POST /goal/claim's body. */
function parseClaimBody(body: unknown): Goal.ClaimBody {
  const list = isRecord(body) ? (body.evidence ?? []) : undefined;
  const said =
    "evidence: at most " +
    String(Goal.MAX_EVIDENCE) +
    ", each {kind: " +
    Goal.EVIDENCE_KINDS.join(" | ") +
    ", ref}";
  if (
    !isRecord(body) ||
    !Array.isArray(list) ||
    list.length > Goal.MAX_EVIDENCE
  )
    throw invalid(said);
  const items: readonly unknown[] = list;
  return {
    evidence: items.map((e) => {
      const kind = Goal.EVIDENCE_KINDS.find((k) => isRecord(e) && k === e.kind);
      const ref = isRecord(e) ? e.ref : undefined;
      if (
        kind === undefined ||
        typeof ref !== "string" ||
        ref.trim() === "" ||
        ref.length > Goal.MAX_EVIDENCE_REF
      )
        throw invalid(said);
      return { kind, ref: ref.trim() };
    }),
    version: parseVersion(body.version),
  };
}

/** POST /goal/calls's body. */
function parseCallBody(body: unknown): Goal.CallBody {
  const { verdict, reason, version } = isRecord(body) ? body : {};
  if (verdict !== "done" && verdict !== "not_yet")
    throw invalid("verdict: done or not_yet");
  if (
    typeof reason !== "string" ||
    reason.trim() === "" ||
    reason.length > Goal.MAX_REASON
  )
    throw invalid(
      "reason: why, in at most " + String(Goal.MAX_REASON) + " characters",
    );
  return { verdict, reason: reason.trim(), version: parseVersion(version) };
}

/** POST /goal/turn's body. */
function parseTurnBody(body: unknown): Goal.TurnBody {
  const nudged = isRecord(body) ? (body.nudged ?? null) : undefined;
  if (nudged === null) return { nudged };
  if (!isRecord(nudged) || typeof nudged.usedTool !== "boolean")
    throw invalid("nudged: {usedTool}, when the turn followed a nudge");
  return { nudged: { usedTool: nudged.usedTool } };
}

/** POST /goal/rest's body. */
function parseRestBody(body: unknown): Goal.RestBody {
  const { as, on, personOnly, wakeAt, version } = isRecord(body) ? body : {};
  const of = parseVersion(version);
  if (of === null) throw invalid("version: the goal's version it rested on");
  if (as !== "waiting" && as !== "idle" && as !== "stalled")
    throw invalid("as: waiting, idle or stalled");
  // Kinds as the plugin names them; one a later plugin adds is still something it waits on.
  const listed: unknown = on ?? [];
  const items: readonly unknown[] = Array.isArray(listed) ? listed : [null];
  if (
    items.length > Session.MAX_REST_ON ||
    !items.every(
      (k): k is string => typeof k === "string" && /^[a-z_]{1,32}$/.test(k),
    )
  )
    throw invalid(
      "on: at most " +
        String(Session.MAX_REST_ON) +
        " kinds, such as review or check",
    );
  const kinds = [...new Set(items)];
  const at = wakeAt ?? null;
  if (
    at !== null &&
    (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
  )
    throw invalid("wakeAt: when to wake it, in ms");
  return {
    as,
    on: kinds,
    personOnly: personOnly === true,
    wakeAt: at,
    version: of,
  };
}

// ---- Who may call it

function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/**
 * Whether `id`, who may run the agent, stands level with or above `other`, who set its goal or called
 * it: the same account, a person (whoever runs an agent as a person heads its chain or owns it), or an
 * agent further up the chain. An agent that has left the chain (retired, or the agent was handed on)
 * has nobody left to wait for, so anyone in the chain stands above it; a person never leaves it so.
 */
function standsOver(
  chain: readonly number[],
  id: number,
  other: number,
): boolean {
  if (id === other || !isAgentId(id)) return true;
  const mine = chain.indexOf(id);
  if (mine < 0 || !isAgentId(other)) return false;
  return mine > chain.indexOf(other);
}

/** The call that stands on the goal as it is: on this version, with no claim since. */
const standingCall = (goal: Goal.Val): Goal.LastCall | null =>
  goal.lastCall !== null &&
  goal.lastCall.version === goal.version &&
  goal.claim === null
    ? goal.lastCall
    : null;

/** Whether `id` may call this goal now: over who set it, and over who called it last if that stands. */
function mayCall(
  chain: readonly number[],
  id: number,
  goal: Goal.Val,
): boolean {
  if (goal.state === "cleared") return false;
  const standing = standingCall(goal);
  return (
    standsOver(chain, id, goal.setBy) &&
    (standing === null || standsOver(chain, id, standing.by))
  );
}

// ---- Routes at the agent

/**
 * GET /goal: whoever may read its sessions reads it whole, the brief as readsBrief says. Anyone else
 * in the organization that owns it (a member, or another of its agents whose person is still one)
 * reads the sentence alone, as it reads the agent's status on the organization's Agents tab: no
 * brief, which is for its chain, and no issue, claim or last call, which may be about a repository
 * it doesn't read. Everyone else, 404.
 */
async function read(access: Account.ContextAccess): Promise<Goal.View> {
  if (await SessionOps.isReader(access)) return viewFor(access);
  if (!(await isColleague(access)))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const { goal } = viewFor(access);
  return {
    goal:
      goal === null
        ? null
        : {
            ...goal,
            sentence: sentenceBeyond(goal.sentence, goal.issue),
            body: null,
            issue: null,
            claim: null,
          },
    lastCall: null,
    mayCall: false,
  };
}

/**
 * A goal's sentence for someone who isn't told its issue: without the issue's reference where the
 * sentence is that reference or starts with it (a goal set as an issue alone, or by assigning one, has
 * it for its sentence), so a repository they may not read isn't named to them; null when nothing else
 * is left. Words someone wrote that mention a repository elsewhere stay as written.
 */
function sentenceBeyond(
  sentence: string | null,
  issue: Goal.Issue | null,
): string | null {
  if (sentence === null || issue === null) return sentence;
  const ref = Session.goalKey(
    "number" in issue
      ? { repo: issue.repository, number: issue.number }
      : { repo: issue.repository, path: issue.path },
  ).toLowerCase();
  const said = sentence.trim();
  if (!said.toLowerCase().startsWith(ref)) return sentence;
  const rest = said.slice(ref.length);
  // `owner/name#3` doesn't lead `owner/name#34`, nor `owner/name:a.md` lead `owner/name:a.md.bak`.
  if (rest !== "" && !/^[\s:;,.!?)\]—–-]/.test(rest)) return sentence;
  const words = rest.replace(/^[\s:;,.!?)\]—–-]+/, "").trim();
  return words === "" ? null : words;
}

/**
 * Whether the caller is in the organization that owns this agent: a person who is a member of it, or
 * one of its agents whose person is (1 call to its Tenant, none for anyone else). A token narrowed to
 * some repositories isn't, as it reads no agent's statuses at the agent's home.
 */
async function isColleague(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  const p = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    p === undefined ||
    (p.token !== null && p.token.repos !== "all")
  )
    return false;
  const person =
    p.kind === "agent"
      ? p.owner === entity.ownerId
        ? p.chain.find((id) => !isAgentId(id))
        : undefined
      : p.id;
  if (person === undefined) return false;
  return (await AccountOps.orgStandingOf(access, entity.ownerId, person))
    .member;
}

function viewFor(access: Account.ContextAccess): Goal.View {
  const { context } = access;
  const { accountId } = context.entity;
  const goal = GoalSql.select(context.sql, accountId);
  if (goal === undefined) return { goal: null, lastCall: null, mayCall: false };
  const id = AccountOps.principalOf(access)?.id;
  const { sentence, body, issue, state, claim } = goal;
  return {
    goal:
      state === "done" || state === "cleared"
        ? null
        : {
            sentence,
            body: SessionOps.readsBrief(access, goal.setBy, goal.setAt)
              ? body
              : null,
            issue,
            state,
            stateAt: goal.stateAt,
            setBy: goal.setBy,
            setAt: goal.setAt,
            version: goal.version,
            claim,
          },
    lastCall: goal.lastCall,
    mayCall:
      id !== undefined &&
      id !== accountId &&
      mayCall(chainOf(context), id, goal),
  };
}

/** GET /goal/history?before=&limit=. */
async function history(
  access: Account.ContextAccess,
  url: URL,
): Promise<Goal.History> {
  await SessionOps.requireReader(access);
  const before = url.searchParams.get("before");
  const limit = Number(
    url.searchParams.get("limit") ?? String(Goal.HISTORY_PAGE),
  );
  if (
    (before !== null && !/^\d{1,15}$/.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > Goal.MAX_HISTORY
  )
    throw invalid(
      "before: an act's number; limit: 1 to " + String(Goal.MAX_HISTORY),
    );
  const rows = GoalSql.selectActs(
    access.context.sql,
    access.context.entity.accountId,
    before === null ? null : Number(before),
    limit + 1,
  );
  const acts = rows.slice(0, limit);
  return {
    // A goal's body is the brief its session hears first: read as the session's message is.
    acts: acts.map((act) =>
      act.kind !== "set" ||
      act.goal === null ||
      SessionOps.readsBrief(access, act.by, act.at)
        ? act
        : { ...act, goal: { ...act.goal, body: null } },
    ),
    next: rows.length > limit ? (acts.at(-1)?.seq ?? null) : null,
  };
}

/** What the audit log says of an act on a goal: its version and state, never its words. */
function audit(
  context: Account.Context,
  before: Goal.Val | undefined,
  after: Goal.Val,
): void {
  const { accountId } = context.entity;
  const factsOf = (g: Goal.Val): { version: number; state: string } => ({
    version: g.version,
    state: g.state,
  });
  AuditSql.entry(context.sql, {
    what: "goal",
    who: { kind: "account", id: accountId },
    on: { kind: "agent", id: accountId },
    before: before === undefined ? null : factsOf(before),
    after: factsOf(after),
  });
}

/**
 * PUT /goal: set it anew, or clear it, with a session or without one. A live session's goal follows,
 * and its agent hears it from its queue; an asleep one is woken (1).
 */
async function set(
  access: Account.ContextAccess,
  body: Goal.SetBody,
  now: number,
): Promise<Goal.View> {
  const by = await SessionOps.requireMayRun(access, "set the goal of", now);
  const { context } = access;
  const { sql } = context;
  const { accountId } = SessionOps.refreshAgent(context);
  const words = body.goal;
  const followed = AuditActs.byCaller(access, now, () => {
    const before = GoalSql.select(sql, accountId);
    if (words === null && (before === undefined || !Goal.isHeld(before.state)))
      return undefined;
    const act = { by: by.id, now };
    const after =
      words === null
        ? GoalSql.clear(sql, accountId, act)
        : GoalSql.set(sql, accountId, words, act);
    GoalToldOps.changed(context, now);
    audit(context, before, after);
    const goal = words === null ? null : Goal.toSession(words);
    return SessionOps.followGoal(context, {
      goal,
      message: words === null ? null : briefOf(words.body),
      by: by.id,
      now,
      // Its brief alone changed: said, or the line would read as no news.
      ...(words !== null &&
      before !== undefined &&
      Goal.isHeld(before.state) &&
      Session.goalKey(goal) === Session.goalKey(Goal.toSession(before))
        ? { said: words.sentence + " (changed: read it again)" }
        : {}),
    });
  });
  if (followed !== undefined)
    await SessionOps.wakeIfAsleep(access, followed, by);
  return viewFor(access);
}

/** A goal's body as a session's first words: whole where they fit, else its start and where the rest is. */
function briefOf(body: string): string | null {
  if (body.trim() === "") return null;
  if (body.length <= Session.MAX_MESSAGE) return body;
  const rest = "\n\n(Cut here: your goal's body has the rest.)";
  return body.slice(0, Session.MAX_MESSAGE - rest.length) + rest;
}

/**
 * POST /goal/claim: the agent says its goal is done, with what shows it, and whoever set it hears so
 * from the agent's queue (goal/message). Claimed again before it's called, the new claim stands.
 */
function claim(
  access: Account.ContextAccess,
  body: Goal.ClaimBody,
  now: number,
): Goal.View {
  const { context } = access;
  const { sql } = context;
  if (!AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent says its goal is done; its supervisor calls it",
    });
  const agent = SessionOps.refreshAgent(context);
  context.storage.transactionSync(() => {
    const goal = requireHeld(
      GoalSql.select(sql, agent.accountId),
      body.version,
    );
    GoalSql.claim(sql, agent.accountId, body.evidence, now);
    GoalToldOps.changed(context, now);
    enqueueMessage(context, {
      to: goal.setBy,
      from: agent.accountId,
      at: now,
      text:
        agent.login +
        " says its goal is done: " +
        goal.sentence +
        (body.evidence.length === 0
          ? "\n\nIt named no evidence."
          : "\n\nWhat it says shows it:\n" +
            body.evidence
              .map((e) => "- " + e.kind.replace("_", " ") + ": " + e.ref)
              .join("\n")) +
        "\n\nYou set the goal, so it's yours to call done or not yet, with a reason" +
        (isAgentId(goal.setBy) ? ": `answer_goal`." : "."),
    });
  });
  return viewFor(access);
}

function requireHeld(
  goal: Goal.Val | undefined,
  version: number | null,
): Goal.Val {
  if (goal === undefined || !Goal.isHeld(goal.state)) throw noGoal();
  requireVersion(goal, version);
  return goal;
}

function requireVersion(goal: Goal.Val, version: number | null): void {
  if (version !== null && version !== goal.version)
    throw conflict(
      "goal-changed",
      "The goal has changed since: read it again before you answer for it",
    );
}

/**
 * POST /goal/calls: its supervisor, or anyone above them, calls it done (the agent has no goal then)
 * or not yet (it keeps it), with a reason the agent hears. Over a call that stands, it overrules it,
 * and whoever made that one hears so. An asleep session is woken to hear a goal it still has (1).
 */
async function call(
  access: Account.ContextAccess,
  body: Goal.CallBody,
  now: number,
): Promise<Goal.View> {
  const by = await SessionOps.requireMayRun(access, "call the goal of", now);
  const { context } = access;
  const { sql } = context;
  const agent = SessionOps.refreshAgent(context);
  const { accountId } = agent;
  const lead = Goal.leadOf(body.reason);
  const followed = AuditActs.byCaller(access, now, () => {
    const before = GoalSql.select(sql, accountId);
    if (before === undefined || before.state === "cleared") throw noGoal();
    requireVersion(before, body.version);
    if (!mayCall(chainOf(context), by.id, before))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "Whoever set the goal calls it, or someone above them; a call is overruled only from above it",
      });
    const standing = standingCall(before);
    const after = GoalSql.call(
      sql,
      accountId,
      before,
      {
        verdict: body.verdict,
        reason: body.reason,
        evidence: before.claim?.evidence ?? standing?.evidence ?? [],
        overrules: standing?.seq ?? null,
      },
      { by: by.id, now },
    );
    GoalToldOps.changed(context, now);
    audit(context, before, after);
    if (standing !== null && standing.by !== by.id)
      enqueueMessage(context, {
        to: standing.by,
        from: by.id,
        at: now,
        text:
          "Your call on " +
          agent.login +
          "'s goal was overruled, " +
          verdictSaid(body.verdict) +
          ": " +
          body.reason,
      });
    const done = body.verdict === "done";
    return SessionOps.followGoal(context, {
      goal: done ? null : Goal.toSession(before),
      message: done ? null : briefOf(before.body),
      by: by.id,
      now,
      said: done
        ? "called done: " + lead
        : before.sentence + " (called not yet: " + lead + ")",
    });
  });
  // Called done, it has nothing to wake for.
  if (followed !== undefined && body.verdict === "not_yet")
    await SessionOps.wakeIfAsleep(access, followed, by);
  return viewFor(access);
}

// ---- A turn's end, as githost's plugin says it

function requireSelf(access: Account.ContextAccess): void {
  if (!AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent says how its own turns end",
    });
}

/**
 * POST /goal/turn: a turn of the agent's ended. Its goal as it stands, for the plugin to decide on (0
 * rows written), a nudge counted (1), and a goal it was idle on worked on again (1).
 */
function turn(
  access: Account.ContextAccess,
  body: Goal.TurnBody,
  now: number,
): Goal.Turn {
  requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const { accountId } = SessionOps.refreshAgent(context);
  return context.storage.transactionSync(() => {
    if (body.nudged !== null) {
      const live = SessionSql.selectLive(sql, accountId);
      if (live !== undefined)
        GoalSql.countNudge(sql, live, body.nudged.usedTool);
    }
    const goal = GoalSql.select(sql, accountId);
    if (goal === undefined || goal.state === "done" || goal.state === "cleared")
      return { goal: null };
    const { sentence, issue, version } = goal;
    const state = goal.state === "idle" ? "working" : goal.state;
    if (goal.state === "idle") {
      GoalSql.setState(sql, accountId, "working", now);
      GoalToldOps.changed(context, now);
    }
    return { goal: { sentence, issue, version, state } };
  });
}

/**
 * POST /goal/rest: it rests with its goal unmet. What it rests on is kept on its live session, with
 * the wake it asked for. With nothing pending the goal is idle, and whoever set it hears so once, until
 * it's worked on again. Said of a goal that has changed since, it's old news and changes nothing.
 */
function rest(
  access: Account.ContextAccess,
  body: Goal.RestBody,
  now: number,
): void {
  requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const agent = SessionOps.refreshAgent(context);
  context.storage.transactionSync(() => {
    const goal = GoalSql.select(sql, agent.accountId);
    if (
      goal === undefined ||
      !Goal.isHeld(goal.state) ||
      goal.version !== body.version
    )
      return;
    const live = SessionSql.selectLive(sql, agent.accountId);
    const { as, on, personOnly, wakeAt } = body;
    if (live !== undefined)
      SessionOps.keepRest(context, live, {
        as,
        on,
        personOnly,
        wakeAt,
        at: now,
      });
    if (as === "waiting" || goal.state !== "working") return;
    GoalSql.setState(sql, agent.accountId, "idle", now);
    GoalToldOps.changed(context, now);
    enqueueMessage(context, {
      to: goal.setBy,
      from: agent.accountId,
      at: now,
      text:
        agent.login +
        (as === "idle"
          ? " stopped with its goal unmet and nothing pending: "
          : " stopped, and asking it to go on got nothing done. Its goal is unmet: ") +
        goal.sentence,
    });
  });
}

const verdictSaid = (verdict: Goal.Verdict): string =>
  verdict === "done" ? "done" : "not yet";

// ---- What a supervisor hears

/** Queue a message about the goal. Call it in the transaction of the act it tells. */
function enqueueMessage(
  context: Account.Context,
  message: Omit<GoalActor.GoalMessage, "type" | "id" | "attempt">,
): void {
  QueueSql.enqueue(
    context.sql,
    {
      type: "goal/message",
      id: crypto.randomUUID().replaceAll("-", ""),
      ...message,
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** goal/message: into the Inbox of who it's for (1), under its own id, so a repeat lands once. */
async function tellMessage(
  context: Account.Context,
  message: GoalActor.GoalMessage,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const byAgent = isAgentId(message.from);
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: message.to },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: message.to },
      {
        event: "goal-message:" + message.id,
        repo: null,
        subject: {
          type: "Message",
          id: message.id,
          title: message.text.split("\n")[0]?.slice(0, 200) ?? "",
          url: agentPage(agent.login),
        },
        reason: "message",
        involved: null,
        actor: {
          accountId: message.from,
          kind: byAgent ? "Bot" : "User",
          ownerId: byAgent ? agent.ownerId : null,
        },
        retiredMentionId: null,
        watch: null,
        state: {
          v: message.at,
          now: { message: message.text },
          was: { message: "" },
        },
        look: false,
        admin: false,
        at: message.at,
      },
    );
    return;
  } catch (error) {
    const refused = SessionOps.isFinalRefusal(error);
    console.error("goal/message: " + (refused ? "refused" : "failed"), error);
    if (refused) return;
  }
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
      },
    );
  });
}

export {
  call,
  claim,
  history,
  parseCallBody,
  parseClaimBody,
  parseRestBody,
  parseSetBody,
  parseTurnBody,
  read,
  rest,
  set,
  standsOver,
  tellMessage,
  turn,
};
