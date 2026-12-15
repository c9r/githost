// Starting an agent, and its sessions (program projects/runner/notebooks/server.md). Starting is
// an act of its own, recorded on the session: "started by X, goal Y, on runner Z". Whoever may
// run the agent (its person, anyone in its chain, an administrator) starts, stops, renews and
// wakes it; the agent itself may read its own.
//
//   GET  /users/:agent/sessions                  → {state, since, sessions}, newest first
//   POST /users/:agent/sessions {runner?, goal?, message?, role?, program?, fresh?} → 201 the session,
//        starting; a stopped agent's resumes its last session's conversation unless `fresh`
//   PATCH /users/:agent/sessions/:id {goal, message?} | {role, program?} → the session, its goal or role set anew
//   POST /users/:agent/sessions/:id/renew {goal?, message?}         → 201 the new session
//   POST /users/:agent/sessions/:id/stop                            → 202 the session, stopping
//   POST /users/:agent/sessions/:id/wake                            → 202
//   GET  /users/:agent/sessions/:id/transcript?offset=N[&limit=B] → its transcript from N, a page at a time
//   POST /users/:agent/sessions/:id/usage {turns}                 → what its harness used, as reported, and its budget
//
// Each: the caller's verify, the agent's Account DO (which tells the owner's list, in its own
// invocation), the runner's queue, and at most one more agent call to undo when the runner
// refuses: ≤ 4 subrequests. PATCH (a goal set anew) has no undo, and tells the agent's Inbox
// instead (events/goal.ts): ≤ 4. A start or renew with a role reads its guide from its program
// first (guide.ts, ≤ 6 more); a PATCH with a role reads the session, the guide, sets it on the
// agent and tells its Inbox: ≤ 10. A transcript page: the verify, the agent, and ≤ PAGE_PARTS (8) R2
// gets: ≤ 10.
import { agentPage } from "../accounts/names";
import { iso } from "../api/shapes";
import { ghBody, ghFail, ghJson, type Route, type V3Ctx } from "../api/v3";
import type { SessionCaller, SessionRefusal } from "../accounts/account";
import {
  repoStub,
  runnerQueueStub,
  accountStub,
  accountStubByLogin,
} from "../env";
import { goalDelivery } from "../events/goal";
import { inboxStub } from "../events/notify";
import type { EnqueueRefusal } from "./runner-queue-sql";
import type { Goal, RunnerPick } from "./runners";
import type { Compact, GuideRow, SessionRow } from "./sessions-sql";
import { MAX_BYTES, PAGE_BYTES } from "./transcripts-sql";
import { type Guide, readGuide, ROLE } from "./guide";
import { budgetOut } from "./budget-sql";
import {
  type Activity,
  MAX_MODELS,
  MAX_TURNS,
  type ModelTokens,
  type Tokens,
  type Turn,
} from "./usage-sql";

/** Most a starter's first words to a session may be. */
export const MAX_MESSAGE = 10_000;

const sessionId = () =>
  [...crypto.getRandomValues(new Uint8Array(10))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

export const sessionOut = (agent: string, s: SessionRow) => ({
  id: s.id,
  agent,
  runner: s.runner,
  harness: s.harness,
  state: s.state,
  since: iso(s.since),
  started_at: iso(s.startedAt),
  started_by: s.startedBy,
  goal: s.goal,
  message: s.message,
  // When the goal was last set, and by whom (at start: started_at, started_by).
  goal_set_at: iso(s.goalSetAt),
  goal_set_by: s.goalSetBy,
  // 0 at start, one more each time it's set anew: goal_set_at is in whole seconds.
  goal_version: s.goalVersion,
  // Who asked it to end (stop, renew): null when the runner ended it on its own.
  ended_by: s.endedBy,
  // What its runner kept of its work when it ended: [{repo, ref, sha}] or [{repo, result, notes}].
  kept: s.kept,
  // Listed: its transcript's length, the first byte still kept (past 512 MiB the oldest go), and
  // whether it's closed; null when it has none.
  ...(s.transcript !== undefined
    ? {
        transcript:
          s.transcript === null
            ? null
            : {
                bytes: s.transcript.bytes,
                start: s.transcript.keptFrom,
                complete: s.transcript.final,
              },
      }
    : {}),
  // Listed: what its harness reported it used (githost's plugin, turn by turn), as reported, and
  // what the session is doing; null before its first report.
  ...(s.usage !== undefined
    ? {
        reported_usage:
          s.usage === null
            ? null
            : {
                turns: s.usage.reports,
                activity: s.usage.activity,
                activity_since: iso(s.usage.activitySince),
                reported_at: iso(s.usage.reportedAt),
                models: modelsOut(s.usage.models),
              },
      }
    : {}),
  renews: s.renews,
  // V8a: the stopped session it resumes; once its runner answers, whether it did, or why fresh.
  resumes: s.resumes,
  resumed: s.resumed,
  fresh_why: s.freshWhy,
  native_id: s.nativeId,
  workdir: s.workdir,
  ended_at: iso(s.endedAt),
  ended_why: s.endedWhy,
  // Running, but nothing has taken its deliveries since then (its plugin died or never loaded).
  unheard_since: iso(s.unheardAt),
  // Its role (V11), and the guide read for it from its program at a commit: the text while it lives.
  ...(s.guide !== undefined
    ? { role: s.guide?.role ?? null, guide: guideOut(s.guide, s.startedAt) }
    : {}),
});

/**
 * A role set at the start is `set_at` the session's `started_at`; one set anew is in milliseconds,
 * and later than the last (SessionsSql.setGuide), so a plugin that says each `set_at` once says a
 * recast within the same second too.
 */
export const guideOut = (g: GuideRow | null, startedAt: number) =>
  g === null
    ? null
    : {
        role: g.role,
        program: g.program,
        commit: g.commit,
        files: g.files,
        cut: g.cut,
        text: g.text,
        set_at:
          g.setAt === startedAt
            ? iso(g.setAt)
            : new Date(g.setAt).toISOString(),
        set_by: g.setBy,
      };

/** `role`: a role's name; undefined when left out (null: none). */
function roleOf(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === "string" && ROLE.test(v)
    ? v
    : ghFail(
        422,
        "role is a role's name: the file roles/<role>.md in its program",
      );
}

/** `program`: the program's repository, `owner/name`; undefined when left out. */
function programOf(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" && /^[^/\s]+\/[^/\s]+$/.test(v)
    ? v
    : ghFail(422, 'program is a repository, "owner/name"');
}

/**
 * The guide for `role` from its program: `program` given, else the goal's repository. A refusal
 * is the answer, naming what's missing. ≤ 6 subrequests (guide.ts).
 */
async function guideFor(
  c: V3Ctx,
  role: string,
  program: string | undefined,
  goal: Goal | null,
): Promise<Guide> {
  const repo = program ?? goal?.repo;
  if (repo === undefined)
    return ghFail(
      422,
      "a role is read from its program's repository: give program (owner/name), or a goal there",
    );
  const g = await readGuide(c.env, c.req, repo, role);
  if (!("refused" in g)) return g;
  switch (g.refused) {
    case "bad-role":
    case "bad-program":
      return ghFail(422, "role or program isn't a valid name");
    case "no-program":
    case "unreadable":
      return ghFail(422, `no program repository ${repo} that you can read`);
    case "no-role":
      return ghFail(
        422,
        `no role ${role} in ${repo}: ${g.detail ?? ""} isn't there on its default branch`,
      );
  }
}

/**
 * The runner the owner's pick chose, as the start's answer shows it: `online` (it called in the
 * last 3 minutes), `seen_at`, and its owner's live sessions on it against its `capacity`. Offline
 * or full, the start waits in its queue.
 */
export const pickedOut = (p: RunnerPick) => ({
  id: p.id,
  name: p.name,
  online: p.online,
  seen_at: iso(p.seenAt),
  sessions: p.live,
  capacity: p.capacity,
});

/** Token counts as the Messages API names them, with the requests that made them. */
export const tokensOut = (t: Tokens) => ({
  requests: t.requests,
  input_tokens: t.input,
  output_tokens: t.output,
  cache_creation_input_tokens: t.cacheCreation,
  cache_read_input_tokens: t.cacheRead,
});
export const modelsOut = (ms: readonly ModelTokens[]) =>
  ms.map((m) => ({ model: m.model, ...tokensOut(m) }));

export const compactOut = (c: Compact) => ({
  state: c.state,
  since: iso(c.since),
  session: c.session,
});

function caller(c: V3Ctx): SessionCaller {
  const a = c.auth?.account ?? null;
  if (a === null && !c.subject.siteAdmin)
    return ghFail(401, "Requires authentication");
  return {
    login: a?.login ?? "",
    id: a?.id ?? null,
    siteAdmin: c.subject.siteAdmin,
  };
}

function goalOf(v: unknown): Goal | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(o.repo)) {
      if (
        typeof o.number === "number" &&
        Number.isInteger(o.number) &&
        o.number >= 1 &&
        o.path === undefined
      )
        return { repo: o.repo, number: o.number };
      if (
        typeof o.path === "string" &&
        o.path !== "" &&
        o.path.length <= 500 &&
        o.number === undefined
      )
        return { repo: o.repo, path: o.path };
    }
  }
  return ghFail(
    422,
    'goal is an issue: {"repo": "owner/name", "number"} or an issue file {"repo", "path"}',
  );
}

function messageOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === "string" && v.length <= MAX_MESSAGE
    ? v
    : ghFail(422, `message is text, at most ${MAX_MESSAGE} characters`);
}

/** A runner's id, or null for the owner's pick. */
const runnerOf = (v: unknown): string | null =>
  v === undefined || v === null
    ? null
    : typeof v === "string" && /^[0-9a-f]{16}$/.test(v)
      ? v
      : ghFail(422, "runner is a runner's id");

const idParam = (c: V3Ctx): string => {
  const id = c.params.session_id ?? "";
  return /^[0-9a-f]{20}$/.test(id) ? id : ghFail(404, "Not Found");
};

/** At most this many repositories cloned for a session. */
const MAX_REPOS = 10;
const REPO = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,2}$/;

/** `repos`: repositories by name (`owner/name`); undefined when left out. */
function reposOf(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > MAX_REPOS ||
    !v.every((r) => typeof r === "string" && REPO.test(r) && !r.includes(".."))
  )
    return ghFail(
      422,
      `repos is a list of at most ${MAX_REPOS} repositories, each "owner/name"`,
    );
  return [...new Set(v as string[])];
}

/** The agent's refusal, as an answer. Not allowed reads as no such agent, as elsewhere. */
function agentRefused(r: SessionRefusal): never {
  switch (r) {
    case "not-agent":
    case "not-allowed":
      return ghFail(404, "Not Found");
    case "revoked":
      return ghFail(422, "this agent is revoked, retired or stopped");
    case "busy":
      return ghFail(409, "this agent has a live session: stop or renew it");
    case "no-session":
      return ghFail(404, "no such live session");
    case "wrong-runner":
      return ghFail(422, "a renewed session stays on its runner");
    case "no-runner":
      return ghFail(
        422,
        "this agent's owner has no runner: register one (POST …/runners)",
      );
  }
}

function runnerRefusalText(r: EnqueueRefusal): [number, string] {
  switch (r) {
    case "revoked":
    case "wrong-owner":
      return [422, "no such runner for this agent's owner"];
    case "busy":
      return [
        409,
        "this agent's last session on that runner is still stopping",
      ];
    case "full":
      return [503, "that runner holds as many jobs or sessions as it may"];
    default:
      return [409, `the runner refused: ${r}`];
  }
}

async function list(c: V3Ctx): Promise<Response> {
  const by = caller(c);
  const login = c.params.agent ?? "";
  const before = Number(c.url.searchParams.get("before") ?? "");
  const limit = Number(c.url.searchParams.get("per_page") ?? "30");
  const out = await accountStubByLogin(c.env, login).sessionList(
    by,
    Number.isInteger(limit) && limit > 0 ? limit : 30,
    Number.isFinite(before) && before > 0 ? before : undefined,
  );
  if (out === null) return ghFail(404, "Not Found");
  return ghJson({
    ...compactOut(out.compact),
    // Its reported usage across all its sessions, by model.
    reported_usage: modelsOut(out.usage),
    // V9: its budget, what it reported spending at list prices, and what it handed down.
    budget: budgetOut(out.budget),
    sessions: out.sessions.map((s) => sessionOut(login, s)),
    // Sessions started at or before this may be gone (docs/selfhost/retention.md); null while
    // none has.
    pruned_before: iso(out.prunedBefore ?? null),
  });
}

/** Start, or with `renews`, renew: record it on the agent, then queue the job on its runner. */
async function open(
  c: V3Ctx,
  o: {
    runner: string | null;
    renews: string | null;
    /** A renew's old session: its goal, role and program, which carry over unless given. */
    prior?: { goal: Goal | null; guide: GuideRow | null } | undefined;
  },
): Promise<Response> {
  const by = caller(c);
  const login = c.params.agent ?? "";
  const b = await ghBody(c.req);
  // Left out, a renew keeps its session's goal; null clears it.
  const goal = "goal" in b ? goalOf(b.goal) : undefined;
  const message = messageOf(b.message);
  const agent = accountStubByLogin(c.env, login);
  const id = sessionId();
  // The repositories the runner clones into the agent's folder: those named, else the goal's.
  const named = reposOf(b.repos);
  // A renew stays on its session's runner: the agent's record says which (its refusal otherwise).
  // Named none, the owner's pick: an online runner with room, else the one seen last.
  const asked = o.runner ?? runnerOf(b.runner);
  // Its role (V11): its guide read now from its program at its tip; a renew re-reads its old
  // session's role, from its program, unless given another (null: none).
  const roleAsked = roleOf(b.role);
  const role =
    roleAsked !== undefined ? roleAsked : (o.prior?.guide?.role ?? null);
  const guide =
    role !== null
      ? await guideFor(
          c,
          role,
          programOf(b.program) ??
            (roleAsked === undefined ? o.prior?.guide?.program : undefined),
          goal !== undefined ? goal : (o.prior?.goal ?? null),
        )
      : undefined;
  // The goal's repository says how its sessions' transcripts are kept (.githost/config).
  const transcripts =
    goal !== undefined && goal !== null
      ? await repoStub(c.env, goal.repo).transcriptsConfig()
      : undefined;
  const started = await agent.startSession({
    id,
    runner: asked,
    by,
    goal,
    message,
    renews: o.renews,
    fresh: b.fresh === true,
    transcripts,
    guide,
  });
  if ("refused" in started) return agentRefused(started.refused);
  const runner = started.runner;
  const repos = named ?? (started.goal !== null ? [started.goal.repo] : []);
  const queued = await runnerQueueStub(c.env, runner).enqueue(
    {
      kind:
        o.renews !== null
          ? "fresh"
          : started.resumes !== null
            ? "resume"
            : "start",
      agent: started.jobAgent,
      session: id,
      by: by.login,
      // Its program keeps no transcripts: the runner uploads none.
      ...(started.transcripts ? {} : { transcripts: false }),
      ...(repos.length > 0
        ? { repos: repos.map((r) => ({ url: `${c.origin}/${r}.git` })) }
        : {}),
      ...(o.renews !== null ? { ends: o.renews } : {}),
      ...(started.resumes !== null
        ? {
            resumes: started.resumes.id,
            native_id: started.resumes.nativeId,
          }
        : {}),
      ...(started.goal !== null ? { goal: started.goal } : {}),
      ...(message !== null ? { message } : {}),
    },
    started.owner,
  );
  if ("refused" in queued) {
    const [status, text] = runnerRefusalText(queued.refused);
    await agent.undoStart(
      id,
      `refused by the runner: ${queued.refused}`,
      started.renewed !== null
        ? {
            id: started.renewed.id,
            state: started.renewed.state,
            since: started.renewed.since,
          }
        : null,
    );
    return ghFail(status, text);
  }
  const now = Date.now();
  return ghJson(
    {
      ...sessionOut(started.agent.login, {
        id,
        runner,
        runnerOwner: started.owner,
        harness: "claude-code",
        state: "starting",
        since: now,
        startedAt: now,
        startedBy: by.login,
        goal: started.goal,
        message,
        renews: o.renews,
        resumes: started.resumes?.id ?? null,
        resumed: null,
        freshWhy: null,
        nativeId: null,
        workdir: null,
        endedAt: null,
        endedWhy: null,
        unheardAt: null,
        goalSetAt: now,
        goalSetBy: by.login,
        goalVersion: 0,
        endedBy: null,
        kept: null,
        guide:
          guide !== undefined
            ? {
                ...guide,
                text: guide.text,
                setAt: now,
                setBy: by.login,
              }
            : null,
      }),
      // Picked: how its runner stands, so the starter knows whether it starts now or waits.
      ...(started.picked !== null ? { picked: pickedOut(started.picked) } : {}),
    },
    201,
  );
}

async function renew(c: V3Ctx): Promise<Response> {
  const old = idParam(c);
  // The runner is the old session's: read it (one call) before the start records anything.
  const by = caller(c);
  const view = await accountStubByLogin(
    c.env,
    c.params.agent ?? "",
  ).sessionList(by, 5);
  const s = view?.sessions.find((x) => x.id === old);
  if (s === undefined) return ghFail(404, "no such live session");
  return open(c, {
    runner: s.runner,
    renews: old,
    prior: { goal: s.goal, guide: s.guide ?? null },
  });
}

async function stop(c: V3Ctx): Promise<Response> {
  const by = caller(c);
  const id = idParam(c);
  const agent = accountStubByLogin(c.env, c.params.agent ?? "");
  const s = await agent.stopSession(id, by);
  if ("refused" in s) return agentRefused(s.refused);
  if (s.state !== "stopping") {
    const queued = await runnerQueueStub(c.env, s.runner).enqueue(
      { kind: "stop", agent: s.jobAgent, session: id, by: by.login },
      s.owner,
    );
    // The runner has no live session to stop (it ended there, or the runner is gone): it's over.
    if ("refused" in queued)
      await agent.sessionMoved({
        session: id,
        runner: s.runner,
        state: "ended",
        why: `stopped; the runner had nothing to stop (${queued.refused})`,
        nativeId: null,
        workdir: null,
      });
  }
  return ghJson({ id, state: "stopping" }, 202);
}

/**
 * A live session's goal set anew (`goal` required; null clears it), with `message` as what it
 * hears with it. An asleep session is woken to hear it; a running one reads it at its next turn
 * (the plugin re-reads its session before each delivery).
 */
/**
 * A live session's role set anew (V11), the goal's way: its guide read now from its program (given,
 * else the session's own, else its goal's repository), and one line in the agent's Inbox, unless
 * it set it itself. The verify, the session's read, the guide (≤ 6), the agent, its Inbox: ≤ 10.
 */
async function setRole(
  c: V3Ctx,
  by: SessionCaller,
  id: string,
  b: Record<string, unknown>,
): Promise<Response> {
  const agent = accountStubByLogin(c.env, c.params.agent ?? "");
  const role = roleOf(b.role) ?? null;
  let guide: Guide | null = null;
  if (role !== null) {
    const view = await agent.sessionList(by, 5);
    const s = view?.sessions.find((x) => x.id === id);
    if (s === undefined) return ghFail(404, "no such live session");
    guide = await guideFor(
      c,
      role,
      programOf(b.program) ?? s.guide?.program,
      s.goal,
    );
  }
  const out = await agent.setSessionRole(id, by, guide);
  if ("refused" in out) return agentRefused(out.refused);
  const now = Date.now();
  if (by.login.toLowerCase() !== out.agent.toLowerCase())
    await inboxStub(c.env, out.agent).deliver({
      login: out.agent,
      event: `role:${id}:${now}`,
      subject: {
        type: "Session",
        title: role === null ? "Role cleared" : `Role: ${role}`,
        url: `${agentPage(out.agent)}#role`,
      },
      reason: "goal",
      actor: { login: by.login, type: "User" },
      state: {
        v: now,
        now: { role: guide === null ? "" : `${guide.role}@${guide.commit}` },
        was: { role: out.was ?? "" },
      },
      at: now,
    });
  return ghJson(sessionOut(out.agent, out.session));
}

async function setGoal(c: V3Ctx): Promise<Response> {
  const by = caller(c);
  const id = idParam(c);
  const b = await ghBody(c.req);
  if (!("goal" in b) && !("role" in b))
    return ghFail(422, "goal or role is required (null clears it)");
  if (!("goal" in b)) return setRole(c, by, id, b);
  const goal = goalOf(b.goal);
  const message = messageOf(b.message);
  const out = await accountStubByLogin(
    c.env,
    c.params.agent ?? "",
  ).setSessionGoal(id, by, goal, message);
  if ("refused" in out) return agentRefused(out.refused);
  // A running session hears it at once (events/goal.ts): one line in the agent's Inbox, settled
  // there, unless the agent set it itself. 1 subrequest.
  const line = goalDelivery({
    agent: out.agent,
    session: out.session,
    was: out.was,
    by: by.login,
    at: Date.now(),
  });
  if (line !== undefined) await inboxStub(c.env, out.agent).deliver(line);
  // The goal stands whether or not the runner takes the wake (revoked, say): `waking` says which.
  const waking =
    out.session.state === "asleep" &&
    !(
      "refused" in
      (await runnerQueueStub(c.env, out.session.runner).enqueue(
        { kind: "wake", agent: out.jobAgent, session: id, by: by.login },
        out.owner,
      ))
    );
  return ghJson({ ...sessionOut(out.agent, out.session), waking });
}

async function wake(c: V3Ctx): Promise<Response> {
  const by = caller(c);
  const id = idParam(c);
  const s = await accountStubByLogin(c.env, c.params.agent ?? "").wakeable(
    id,
    by,
  );
  if ("refused" in s) return agentRefused(s.refused);
  const queued = await runnerQueueStub(c.env, s.runner).enqueue(
    { kind: "wake", agent: s.jobAgent, session: id, by: by.login },
    s.owner,
  );
  if ("refused" in queued) {
    const [status, text] = runnerRefusalText(queued.refused);
    return ghFail(status, text);
  }
  return ghJson({ id, waking: true }, 202);
}

/**
 * A session's transcript (newline-delimited JSON, as the harness writes it) from byte `offset`:
 * a page of its parts, then `Link: <…?offset=N>; rel="next"` while there's more stored. The
 * headers say how long it is so far and whether it's closed; a reader tailing a live session
 * asks again from where it got to.
 */
async function transcript(c: V3Ctx): Promise<Response> {
  const by = caller(c);
  const id = idParam(c);
  const text = c.url.searchParams.get("offset") ?? "0";
  const from = /^\d{1,10}$/.test(text) ? Number(text) : -1;
  if (from < 0 || from > MAX_BYTES)
    return ghFail(422, "offset is a byte in the transcript");
  // `limit`: at most this many bytes (a reader with little room, as MCP's `transcript` is), and
  // never more than PAGE_BYTES: past it, `Link` says where to read on.
  const lim = c.url.searchParams.get("limit");
  const asked =
    lim === null ? PAGE_BYTES : /^\d{1,8}$/.test(lim) ? Number(lim) : 0;
  if (asked < 1) return ghFail(422, "limit is a number of bytes, at least 1");
  const limit = Math.min(asked, PAGE_BYTES);
  const p = await accountStubByLogin(
    c.env,
    c.params.agent ?? "",
  ).transcriptPage(by, id, from);
  if (p === null) return ghFail(404, "Not Found");
  let room = limit;
  const slices: { key: string; offset: number; length: number; end: number }[] =
    [];
  for (const x of p.parts) {
    if (room <= 0) break;
    const skip = Math.max(0, from - x.start);
    const length = Math.min(x.length - skip, room);
    room -= length;
    slices.push({
      key: x.key,
      offset: skip,
      length,
      end: x.start + skip + length,
    });
  }
  const objects = await Promise.all(
    slices.map((s) =>
      c.env.packs.get(s.key, {
        range: { offset: s.offset, length: s.length },
      }),
    ),
  );
  // A part R2 lost reads as nothing: the rest still reads, and the length says what's missing.
  const length = slices.reduce(
    (n, s, i) => n + (objects[i] !== null ? s.length : 0),
    0,
  );
  const next = slices.at(-1)?.end ?? from;
  const { readable, writable } = new FixedLengthStream(length);
  void (async () => {
    for (const o of objects)
      if (o !== null) await o.body.pipeTo(writable, { preventClose: true });
    await writable.close();
  })().catch((e: unknown) => writable.abort(e));
  const headers = new Headers({
    "content-type": "application/x-ndjson",
    "x-githost-transcript-bytes": String(p.bytes),
    // The first byte still kept: past 512 MiB the oldest parts go, and a read starts here.
    "x-githost-transcript-start": String(p.keptFrom),
    // The transcript's, not the page's: closed, it takes no more. `Link` says whether pages remain.
    "x-githost-transcript-complete": String(p.final),
  });
  if (next < p.bytes) {
    const more = new URL(c.url);
    more.searchParams.set("offset", String(next));
    headers.set("link", `<${more.href}>; rel="next"`);
  }
  return new Response(readable, { headers });
}

const count = (v: unknown, k: string): number =>
  v === undefined || v === null
    ? 0
    : typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? v
      : ghFail(422, `${k} is a count, 0 or more`);

/** One turn of a usage report, checked. */
function turnOf(v: unknown): Turn {
  const o =
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : ghFail(422, "each turn is an object");
  const turn =
    typeof o.turn === "string" && o.turn !== "" && o.turn.length <= 200
      ? o.turn
      : ghFail(422, "turn is the turn's id, at most 200 characters");
  const state: Activity =
    o.state === "working" || o.state === "idle"
      ? o.state
      : ghFail(422, 'state is "working" or "idle"');
  const at =
    typeof o.at === "string" && !Number.isNaN(Date.parse(o.at))
      ? Date.parse(o.at)
      : ghFail(422, "at is when the turn ended, ISO 8601");
  const raw = o.usage ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_MODELS)
    return ghFail(422, `usage is a list of at most ${MAX_MODELS} models`);
  const usage = raw.map((u: unknown): ModelTokens => {
    const m =
      u !== null && typeof u === "object" && !Array.isArray(u)
        ? (u as Record<string, unknown>)
        : ghFail(422, "each usage is an object");
    if (typeof m.model !== "string" || m.model === "" || m.model.length > 100)
      return ghFail(422, "model is the model's id");
    return {
      model: m.model,
      requests: count(m.requests, "requests"),
      input: count(m.input_tokens, "input_tokens"),
      output: count(m.output_tokens, "output_tokens"),
      cacheCreation: count(
        m.cache_creation_input_tokens,
        "cache_creation_input_tokens",
      ),
      cacheRead: count(m.cache_read_input_tokens, "cache_read_input_tokens"),
    };
  });
  return { turn, state, at, usage };
}

/**
 * A session's usage, turn by turn, from githost's plugin in it: recorded as reported (usage-sql.ts).
 * Only the agent itself, and with a session token only its own session. Then its budget (V9):
 * `exhausted` while its reported spend has used it up, for the plugin to tell the session. The
 * verify, the agent, its owner's list, and the turn that used it up tells its supervisor's Inbox:
 * ≤ 4 subrequests.
 */
async function usage(c: V3Ctx): Promise<Response> {
  const a = c.auth?.account ?? null;
  if (a === null) return ghFail(401, "Requires authentication");
  const id = idParam(c);
  const b = await ghBody(c.req);
  if (!Array.isArray(b.turns) || b.turns.length > MAX_TURNS)
    return ghFail(422, `turns is a list of at most ${MAX_TURNS} turns`);
  const turns = (b.turns as unknown[]).map(turnOf);
  // `/user/sessions/:id/usage`: the caller's own.
  const out = await (
    c.params.agent === undefined
      ? accountStub(c.env, a)
      : accountStubByLogin(c.env, c.params.agent)
  ).sessionUsage({ login: a.login, session: c.auth?.actor.session }, id, turns);
  if ("refused" in out)
    return out.refused === "not-allowed"
      ? ghFail(
          403,
          "only the agent reports its own usage, from its own session",
        )
      : ghFail(404, "Not Found");
  return ghJson({
    recorded: out.recorded,
    repeats: out.repeats,
    exhausted: out.exhausted,
    budget: budgetOut(out.budget),
  });
}

export const routes: Route[] = [
  {
    method: "POST",
    pattern: "/users/:agent/sessions/:session_id/usage",
    action: "user",
    handler: usage,
  },
  {
    method: "POST",
    pattern: "/user/sessions/:session_id/usage",
    action: "user",
    handler: usage,
  },
  {
    method: "GET",
    pattern: "/users/:agent/sessions/:session_id/transcript",
    action: "user",
    handler: transcript,
  },
  {
    method: "GET",
    pattern: "/users/:agent/sessions",
    action: "user",
    handler: list,
  },
  {
    method: "POST",
    pattern: "/users/:agent/sessions",
    action: "user",
    handler: (c) => open(c, { runner: null, renews: null }),
  },
  {
    method: "PATCH",
    pattern: "/users/:agent/sessions/:session_id",
    action: "user",
    handler: setGoal,
  },
  {
    method: "POST",
    pattern: "/users/:agent/sessions/:session_id/renew",
    action: "user",
    handler: renew,
  },
  {
    method: "POST",
    pattern: "/users/:agent/sessions/:session_id/stop",
    action: "user",
    handler: stop,
  },
  {
    method: "POST",
    pattern: "/users/:agent/sessions/:session_id/wake",
    action: "user",
    handler: wake,
  },
];
