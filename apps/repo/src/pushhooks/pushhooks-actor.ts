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
// Effects: a notice goes to each named reader's Inbox (subject Hook, reason `hook`); a comment on
// a pull request or database issue is written as the pusher, ending with a line naming the hook.
// A comment on an issue file is a commit, `pushhooks/comment-file` (≤ 11), at most FILE_COMMENTS a
// push. Nothing a hook does sets off a `pushed` hook (Refs.Write.hook).
import * as ActorRef from "../inbox/actor-ref.ts";
import { react as leafReact } from "@githost/hooks/client";
import { HOOKS_WALL_MS } from "@githost/hooks/contract";
import type {
  Effect,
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
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import type * as Refs from "../refs/refs.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as RecordWrites from "../record/record-writes.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { type CheckedReaction, checkPushed } from "./pushhooks-check.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { hooksService } from "@githost/hooks/client";
import type { Run } from "@githost/hooks/types";

const HEADS = "refs/heads/";
/** Tries of one update's reaction when the engine can't read the push. */
const PUSHED_TRIES = 11;
/** The Tenant's roles, accounts a call (reach.ts MAX_ROLES_ACCOUNTS). */
const ROLES_PAGE = 64;
/** Comments on issue files a push, over all its hooks: each a commit, its own message. */
const FILE_COMMENTS = 3;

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

interface CommentFileMessage {
  readonly type: "pushhooks/comment-file";
  readonly hook: string;
  /** The hook's run (push_hook_runs.seq) a failure marks; null: its run wasn't kept. */
  readonly run: number | null;
  readonly number: number;
  /** The issue file, as it was when the hook ran. */
  readonly path: string;
  readonly body: string;
  readonly pusher: NamedUpdate["pusher"];
}

type PushHooksMessage = PushedMessage | CommentFileMessage;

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

/** The notices' recipients who may read this repository, by login: the directory, then the Tenant's roles. */
async function readersOf(
  context: Repo.Context,
  logins: readonly string[],
  pusher: string,
): Promise<ReadonlyMap<string, number>> {
  const wanted = [...new Set(logins.map((l) => l.toLowerCase()))].filter(
    (l) => l !== pusher.toLowerCase(),
  );
  if (wanted.length === 0) return new Map();
  const ids = await context.ports.directory.ids(wanted);
  const accounts = [...new Set(ids.values())];
  const readers = new Set<number>();
  const repo = context.entity;
  for (let i = 0; i < accounts.length; i += ROLES_PAGE) {
    const got = await context.ports.tenant.roles(repo.tenantId, {
      repos: [repo.repoId],
      accounts: accounts.slice(i, i + ROLES_PAGE),
    });
    for (const r of got.roles)
      if (r.repoId === repo.repoId) readers.add(r.accountId);
  }
  return new Map([...ids].filter(([, id]) => readers.has(id)));
}

/** An issue file's comment a hook asked for: a commit, its own message (pushhooks/comment-file). */
interface FileComment {
  readonly number: number;
  readonly path: string;
  readonly body: string;
}

/**
 * Take the hooks (each at most once per update), apply what's local (notices, and comments on pulls
 * and database issues), record their runs, and queue the issue files' comments, at most
 * FILE_COMMENTS a push over all its hooks: one transaction.
 */
function apply(
  access: Repo.ContextAccess,
  m: NamedUpdate,
  runs: readonly CheckedReaction[],
  readers: ReadonlyMap<string, number>,
  bundle: string | null,
): void {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const witnessed: Run[] = [];
    const files: (FileComment & {
      readonly run: number;
      readonly hook: string;
    })[] = [];
    const repo = RepoSql.select(sql);
    const outbox =
      repo === undefined
        ? null
        : ReplicationOps.inboxOutbox(context, repo, now);
    for (const r of runs) {
      if (!PushHooksSql.takePushed(sql, m.event, r.hook, now)) continue;
      const failed: string[] = [];
      for (const [i, e] of r.effects.entries()) {
        const got = applyEffect(access, m, r.hook, i, e, readers, outbox, now);
        if (typeof got === "string") failed.push(got);
        else if (got === null) continue;
        else if (files.length < FILE_COMMENTS)
          files.push({ ...got, run: witnessed.length, hook: r.hook });
        else
          failed.push(
            `#${String(got.number)}: at most ${String(FILE_COMMENTS)} comments on issue files a push`,
          );
      }
      witnessed.push({
        ref: m.ref,
        old: m.old,
        new: m.new,
        hook: r.hook,
        event: "pushed",
        outcome:
          failed.length > 0 && r.outcome === "pass" ? "threw" : r.outcome,
        message:
          failed.length > 0
            ? `couldn't comment on ${failed.join("; ")}`.slice(0, 2000)
            : r.message,
        ms: r.ms,
        bundle,
      });
    }
    const seqs = PushHooksSql.insertRuns(sql, m.pusher.name, witnessed, now);
    for (const f of files)
      QueueSql.enqueue<CommentFileMessage>(
        sql,
        {
          type: "pushhooks/comment-file",
          hook: f.hook,
          run: seqs[f.run] ?? null,
          number: f.number,
          path: f.path,
          body: f.body,
          pusher: m.pusher,
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
  });
}

async function receiveCommentFile(
  access: Repo.ContextAccess,
  m: CommentFileMessage,
): Promise<void> {
  const { context } = access;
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
  if (m.pusher.accountId === null) {
    fail("no pusher to write as");
    return;
  }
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

/** One effect; null when it applied, else what couldn't be done. */
function applyEffect(
  access: Repo.ContextAccess,
  m: NamedUpdate,
  hook: string,
  i: number,
  e: Effect,
  readers: ReadonlyMap<string, number>,
  outbox: Notify.Outbox | null,
  now: number,
): string | null | Omit<FileComment, "run"> {
  const { entity, sql } = access.context;
  if (e.kind === "notify") {
    if (outbox === null) return null;
    const delivery: Inbox.Delivery = {
      event: `r${String(entity.repoId)}.hook.${m.event}.${hook}.${String(i)}`,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        visibility: entity.visibility,
      },
      subject: {
        type: "Hook",
        path: `${hook}|${e.key}`,
        title: e.text,
        url: `/repos/${String(entity.repoId)}/commits/${m.new}`,
      },
      reason: "hook",
      involved: null,
      actor:
        m.pusher.accountId === null
          ? null
          : ActorRef.actorRef(m.pusher.accountId, m.pusher.ownerId),
      retiredMentionId: null,
      watch: null,
      state: {
        v: now,
        now: { [`said:${hook}`]: e.text },
        was: { [`said:${hook}`]: "" },
      },
      look: false,
      admin: false,
      at: now,
    };
    for (const login of e.to) {
      const id = readers.get(login.toLowerCase());
      if (id === undefined) continue;
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: now,
        delivery,
      });
    }
    return null;
  }
  const n = "pull" in e.on ? e.on.pull : e.on.issue;
  const body = `${e.body}\n\n<sub>register.ts's hook ${hook}, on ${m.pusher.name}'s push</sub>`;
  const file = "issue" in e.on ? IssuesSql.selectFilePath(sql, n) : undefined;
  if (file !== undefined) return { number: n, path: file, body };
  const row = IssuesSql.selectRow(sql, n);
  if (row === undefined)
    return `#${String(n)}: ${"pull" in e.on ? "not a pull request" : "not an issue"}`;
  if ("pull" in e.on && row.isPull === 0)
    return `#${String(n)}: not a pull request`;
  if (m.pusher.accountId === null)
    return `#${String(n)}: no pusher to write as`;
  try {
    IssuesOps.commentOn(
      access,
      {
        actor: { accountId: m.pusher.accountId, ownerId: m.pusher.ownerId },
        role: "write",
        relation: "none",
        // A comment is nothing a review counts.
        countsAs: null,
        refs: null,
      },
      {
        number: n,
        body,
        mentions: [],
      },
      now,
    );
    return null;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return `#${String(n)}: ${error.message}`;
    throw error;
  }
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
  let readers: ReadonlyMap<string, number> = new Map();
  const logins = runs.flatMap((r) =>
    r.effects.flatMap((e) => (e.kind === "notify" ? e.to : [])),
  );
  try {
    readers = await readersOf(context, logins, update.pusher.name);
  } catch (error) {
    // Notices to people githost couldn't check go to no one; the rest still applies.
    console.error("pushhooks/pushed: readers", error);
  }
  apply(access, update, runs, readers, reg.bundle);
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
  return message.type === "pushhooks/pushed"
    ? receivePushed(access, message)
    : receiveCommentFile(access, message);
}

const pushHooksPolicies: Queue.Policies<PushHooksMessage> = {
  "pushhooks/pushed": {
    kind: "must-not-be-lost",
    why: "A `pushed` hook's reaction to one ref update, off the write that moved it: the engine's change lists, the leaf's /pushed, the notices' readers, then its effects applied once per hook. Records a failure on the hook's runs and schedules its own retry; never throws.",
    cost: 4 + 4,
  },
  "pushhooks/comment-file": {
    kind: "must-not-be-lost",
    why: "A `pushed` hook's comment on an issue file: a commit as the pusher, too costly to share the reaction's alarm. Taken with its hook, so it's made at most once; a refusal marks the hook's run. Never throws.",
    cost: 2 + CommitsOps.COMMIT_CALLS,
  },
};

export type { CommentFileMessage, PushHooksMessage as Message, PushedMessage };
export {
  pushedHooks,
  pushHooksPolicies as policies,
  receivePushHooksMessage as receive,
  receiveCommentFile,
  receivePushed,
  refMoved,
};
