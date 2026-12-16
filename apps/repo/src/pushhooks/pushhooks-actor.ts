// `pushed` reactions (docs/using/hooks.md, "React after a push"; main's pushhooks/pushed.ts and
// consumer.ts): after a ref moves, the registration's `pushed` hooks that match it run off the
// write, from this Domain's actor queue, at least once; they act through `$`, returning effects as
// data, which are checked (pushhooks-check.ts checkPushed) and applied here at most once per hook
// (push_hook_pushed).
//
// `pushhooks/pushed`, one update: the engine's change lists when a matched hook reads paths (1),
// the leaf's /pushed (1), then the notices' logins (directory 1) and who of them may read
// (the Tenant's roles, ≤ 4 pages of 64); the pusher's login (directory 1) when the write had none at
// hand (the merge queue's): ≤ 8. A transient engine failure schedules the update
// again, up to PUSHED_TRIES; the last records the runs as failed, so the hook's owner sees it.
//
// Its effects are pushhooks-effects.ts's, written as the pusher. Nothing a hook does sets off a
// `pushed` hook (Refs.Write.hook).
import { react as leafReact } from "@githost/hooks/client";
import { HOOKS_WALL_MS } from "@githost/hooks/contract";
import type {
  EngineChange,
  PushedPull,
  Registration,
} from "@githost/hooks/types";
import { PUSHED_PULLS } from "@githost/hooks/types";
import type { HookChanges } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Refs from "../refs/refs.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as RecordWrites from "../record/record-writes.ts";
import type * as Repo from "../repo/repo.ts";
import { type CheckedReaction, checkPushed } from "./pushhooks-check.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksEvents from "./pushhooks-events.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { hooksService } from "@githost/hooks/client";

const HEADS = "refs/heads/";
/** Tries of one update's reaction when the engine can't read the push. */
const PUSHED_TRIES = 11;

interface PushedMessage {
  readonly type: "pushhooks/pushed";
  /** The update: `<ref log seq>:<ref>`, what retries share. */
  readonly event: string;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly pusher: {
    /** Null: the write had no login at hand; the reaction asks the directory. */
    readonly name: string | null;
    readonly kind: string;
    readonly accountId: number | null;
    readonly ownerId: number | null;
    readonly grantVersion?: number | null | undefined;
  };
  /** This try, from 1. */
  readonly attempt: number;
}

/** An update whose pusher has been named. */
type NamedUpdate = PushedMessage & {
  readonly pusher: { readonly name: string };
};

type PushHooksMessage =
  | PushedMessage
  | PushHooksEffects.CommentFileMessage
  | PushHooksEvents.EventMessage;

/** The `pushed` hooks of `reg` that react to an update of `ref`, by index. */
function pushedHooks(reg: Registration, ref: string): number[] {
  return reg.hooks.flatMap((h, i) =>
    h.event === "pushed" &&
    (h.ref === null || h.ref.some((p) => PushHooksJudge.refMatches(p, ref)))
      ? [i]
      : [],
  );
}

/**
 * A ref moved (RefsOps.apply, in its transaction): queue its `pushed` reaction when a registered
 * hook reacts to it. Local SQL only.
 */
function refMoved(
  access: Repo.ContextAccess,
  write: Refs.Write,
  c: { readonly name: string; readonly old: string; readonly new: string },
  now: number,
): void {
  // Nothing a hook does sets off a `pushed` hook: no loops.
  // Nor does an issue or a comment githost wrote for someone who can't push. One by someone who can
  // still does, until issue files have events of their own for a hook to ask for.
  if (write.hook !== undefined || write.role !== undefined) return;
  // Nor does saved work (refs.ts isEnded): it starts nothing.
  if (isEnded(c.name)) return;
  const { sql } = access.context;
  const reg = PushHooksSql.selectRegistration(sql)?.registration ?? null;
  if (reg === null || pushedHooks(reg, c.name).length === 0) return;
  QueueSql.enqueue<PushedMessage>(
    sql,
    {
      type: "pushhooks/pushed",
      event: String(RefsSql.lastLogSeq(sql)) + ":" + c.name,
      ref: c.name,
      old: c.old,
      new: c.new,
      pusher: {
        name: write.login ?? null,
        kind: write.kind === "agent" ? "agent" : "user",
        accountId: write.by?.accountId ?? null,
        ownerId: write.by?.ownerId ?? null,
      },
      attempt: 1,
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Open pull requests from `ref` (in this repository) or into it, newest first (e.pulls). */
function pullsOf(
  sql: SqlStorageLike,
  repoId: number,
  ref: string,
): PushedPull[] {
  if (!ref.startsWith(HEADS)) return [];
  const branch = ref.slice(HEADS.length);
  return sql
    .exec<{
      number: number;
      title: string;
      head_ref: string;
      head_repo_id: number;
      base_ref: string;
      draft: number;
    }>(
      `SELECT p.number, i.title, p.head_ref, p.head_repo_id, p.base_ref, p.draft
       FROM pulls p JOIN issues i ON i.number = p.number
       WHERE i.state = 'open' AND ((p.head_ref = ? AND p.head_repo_id = ?) OR p.base_ref = ?)
       ORDER BY p.number DESC LIMIT ?`,
      branch,
      repoId,
      branch,
      PUSHED_PULLS,
    )
    .toArray()
    .map((p) => ({
      number: p.number,
      title: p.title,
      head: p.head_ref,
      base: p.base_ref,
      draft: p.draft === 1,
    }));
}

type SqlStorageLike = Repo.Context["sql"];

/** The update with its pusher's login: as the write gave it, else the directory's (1). */
async function named(
  context: Repo.Context,
  m: PushedMessage,
): Promise<NamedUpdate> {
  const { name, accountId } = m.pusher;
  const login =
    name ??
    (accountId === null
      ? undefined
      : (await context.ports.directory.logins([accountId])).get(accountId));
  return { ...m, pusher: { ...m.pusher, name: login ?? "anonymous" } };
}

/** Run the update's hooks: the engine (when a hook reads paths), then the leaf. Throws only when the engine can't read the push. */
async function react(
  context: Repo.Context,
  m: NamedUpdate,
  reg: Registration,
  code: string,
  hooks: readonly number[],
): Promise<CheckedReaction[]> {
  const names = (is: readonly number[]) =>
    is.map((i) => reg.hooks[i]?.name ?? `#${String(i)}`);
  const outcomes: CheckedReaction[] = [];
  let run = [...hooks];
  let changes: EngineChange[] = [];
  const reads = run.some((i) => {
    const h = reg.hooks[i];
    return h !== undefined && (h.paths !== null || h.content);
  });
  if (reads && m.new !== ZERO_OID) {
    const spec = PushHooksJudge.specOf(reg, "pushed");
    const got = await context.ports.engine.code<HookChanges>(
      await grantWith(context, null, "code", []),
      "push-hooks",
      {
        ...(spec === null
          ? {}
          : { spec: encodeURIComponent(JSON.stringify(spec)) }),
        commands: [[m.ref, m.old, m.new]],
      },
    );
    if (!got.ok)
      throw new HttpError({
        status: 503,
        type: "unavailable",
        message: `the engine couldn't read the push (${got.message})`,
      });
    const r = got.value.refs?.find((x) => x.ref === m.ref);
    changes = r?.changes ?? [];
    const cut = new Set(r?.cut ?? []);
    run = run.filter((i) => {
      const h = reg.hooks[i];
      if (h === undefined) return false;
      if (cut.has(i) && !h.partial) {
        outcomes.push({
          hook: h.name,
          outcome: "cut",
          message:
            "couldn't see all of this push (over 1,000 changed paths, or too large a tree); set partial: true to see part of it",
          ms: 0,
          effects: [],
        });
        return false;
      }
      return h.paths === null || changes.some((c) => c.m.includes(i));
    });
  } else
    // A deletion changes no paths: only hooks without paths react.
    run = run.filter((i) => reg.hooks[i]?.paths === null);
  if (run.length === 0) return outcomes;
  const bundle = reg.bundle;
  if (bundle === null)
    return [
      ...outcomes,
      ...names(run).map((hook) => ({
        hook,
        outcome: "threw" as const,
        message: "no register.ts is registered",
        ms: 0,
        effects: [],
      })),
    ];
  const answer = await leafReact(
    context.ports.hooks ?? hooksService(context.env.HooksService),
    {
      key: storageKey(context.entity.repoId),
      bundle,
      code,
      input: {
        pusher: { name: m.pusher.name, kind: m.pusher.kind },
        ref: m.ref,
        old: m.old,
        new: m.new,
        seq: Number(m.event.slice(0, m.event.indexOf(":"))),
        changes: changes.filter((c) => c.m.some((i) => run.includes(i))),
        hooks: run,
        pulls: pullsOf(context.sql, context.entity.repoId, m.ref),
      },
    },
  );
  if (!answer.ran) {
    const why =
      answer.why === "timeout"
        ? `timed out after ${String(HOOKS_WALL_MS / 1000)} s`
        : answer.message;
    return [
      ...outcomes,
      ...names(run).map((hook) => ({
        hook,
        outcome:
          answer.why === "timeout" ? ("timeout" as const) : ("threw" as const),
        message: why,
        ms: answer.ms,
        effects: [],
      })),
    ];
  }
  const checked = checkPushed(answer.result, names(run), HOOKS_WALL_MS);
  // A reaction has no remote: lines: a hook's $.log lines are its run's message, when nothing else is.
  const runs = checked.runs.map((r0) => {
    const r = { ...r0, ms: answer.ms };
    if (r.message !== null) return r;
    const said = checked.logs.filter((l) => l.startsWith(`${r.hook}: `));
    return said.length === 0 ? r : { ...r, message: said.join("\n") };
  });
  return [...outcomes, ...runs];
}

async function receiveCommentFile(
  access: Repo.ContextAccess,
  m: PushHooksEffects.CommentFileMessage,
): Promise<void> {
  const { context } = access;
  const { writer } = m;
  const fail = (why: string) => {
    if (m.run !== null)
      context.storage.transactionSync(() =>
        PushHooksSql.failRun(
          context.sql,
          m.run ?? 0,
          `#${String(m.number)}: ${why}`,
        ),
      );
  };
  try {
    await RecordWrites.comment(
      access,
      answer,
      { issue: m.path, body: m.body, mentions: [], reach: new Map() },
      Date.now(),
      m.hook,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) fail(error.message);
    else {
      console.error("pushhooks/comment-file", error);
      fail("githost couldn't commit it");
    }
  }
}

/** The update as its hooks' effects are written: as the pusher, who could have written them. */
function reactionOf(
  context: Repo.Context,
  m: NamedUpdate,
): PushHooksEffects.Reaction {
  const { accountId, ownerId, name, grantVersion } = m.pusher;
  return {
    event: m.event,
    url: `/repos/${String(context.entity.repoId)}/commits/${m.new}`,
    by: {
      login: name,
      actor: accountId === null ? null : { accountId, ownerId },
    },
    credit: `on ${name}'s push`,
    writer:
      accountId === null
        ? { refused: "no pusher to write as" }
        : {
            accountId,
            ownerId,
            role: "write",
            grantVersion: grantVersion ?? null,
          },
    also: [],
    run: { ref: m.ref, old: m.old, new: m.new, event: "pushed" },
  };
}

/** pushhooks/pushed: never lets a throw out (must-not-be-lost). */
async function receivePushed(
  access: Repo.ContextAccess,
  m: PushedMessage,
): Promise<void> {
  const { context } = access;
  const stored = PushHooksSql.selectRegistration(context.sql);
  if (stored === null || stored.code === null) return;
  const reg = stored.registration;
  const done = PushHooksSql.selectPushedApplied(context.sql, m.event);
  const hooks = pushedHooks(reg, m.ref).filter(
    (i) => !done.has(reg.hooks[i]?.name ?? ""),
  );
  if (hooks.length === 0) return;
  let runs: CheckedReaction[];
  let update: NamedUpdate = {
    ...m,
    pusher: { ...m.pusher, name: m.pusher.name ?? "anonymous" },
  };
  try {
    update = await named(context, m);
    runs = await react(context, update, reg, stored.code, hooks);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (m.attempt < PUSHED_TRIES) {
      // Try again later: a minute, doubling, at most half an hour.
      context.storage.transactionSync(() =>
        QueueSql.enqueue<PushedMessage>(
          context.sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled:
              Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** (m.attempt - 1)),
          },
        ),
      );
      return;
    }
    runs = hooks.map((i) => ({
      hook: reg.hooks[i]?.name ?? `#${String(i)}`,
      outcome: "threw",
      message: `failed after ${String(PUSHED_TRIES)} tries: ${why}`,
      ms: 0,
      effects: [],
    }));
  }
  const readers = await PushHooksEffects.readersFor(
    context,
    runs,
    update.pusher.name,
  );
  PushHooksEffects.apply(
    access,
    reactionOf(context, update),
    runs,
    readers,
    reg.bundle,
  );
}

function receivePushHooksMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: PushHooksMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "pushhooks/comment-file":
    case "pushhooks/event":
      return PushHooksEvents.receiveEvent(access, message);
  }
}

const pushHooksPolicies: Queue.Policies<PushHooksMessage> = {
  ...PushHooksEvents.policies,
  "pushhooks/pushed": {
    kind: "must-not-be-lost",
    why: "A `pushed` hook's reaction to one ref update, off the write that moved it: the engine's change lists, the leaf's /pushed, the notices' readers, then its effects applied once per hook. Records a failure on the hook's runs and schedules its own retry; never throws.",
    cost: 4 + 4,
  },
  "pushhooks/comment-file": {
    kind: "must-not-be-lost",
    why: "A hook's comment on an issue file: a commit as the pusher, or as whoever landed the hook, too costly to share the reaction's alarm. Taken with its hook, so it's made at most once; a refusal marks the hook's run. Never throws.",
  },
};

export type { PushHooksMessage as Message, PushedMessage };
export {
  pushedHooks,
  pushHooksPolicies as policies,
  receivePushHooksMessage as receive,
  receiveCommentFile,
  receivePushed,
  refMoved,
};
