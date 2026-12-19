// What a hook asked githost to do, done: its own message, queued with the record of its run
// (pushhooks-events.ts), so running the hooks and acting for them are never one alarm's work.
//
// `pushhooks/effects`, one hook's on one event: the notices' logins (directory 1) and who of them may
// read (the Tenant's roles, ≤ 4 pages of 64), and whom its comments mention (directory ≤ 2). A call that fails
// and may pass schedules it again. Then one transaction applies it all, once however often it runs, and what
// couldn't be done marks the hook's run.
//
// A notice goes to each named reader's Inbox (subject Hook, reason `hook`), as the hook's: it has no
// actor, since whoever set the hook off said none of it. A comment on a pull request or database
// issue is written as the repository's mods bot, under a first line naming the hook and who answers for
// it: first, since
// nothing written after it can hide it (an HTML comment left open would hide a last one). A comment on
// an issue file is a commit, its own message (`pushhooks/comment-file`).
//
// An agent a notice is to, or a comment mentions, is asked to look now, as anyone's mention asks, which
// wakes it when it's asleep (wakesOf). Never the agent that set the hook off, so an agent and a hook
// don't set each other going, and at most WAKES_PER_HOUR an hour for a hook, so two agents and a hook
// don't for long. Everyone else hears it at their next pause. No mod is one of the agent's own, so what
// only mods asked for waits until a budget covers the agent (the Inbox's onlyOthers).
import { isAgentId } from "@githost/directory/read";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import type { Effect } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../inbox/inbox.ts";
import { answersFor, type ModLine, modLine } from "./pushhooks-about.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import { MAX_REACH } from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as RecordPeople from "../record/record-people.ts";
import * as RecordWrites from "../record/record-writes.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { authorOf, recorded } from "../repo/acting.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { againAt, messageOf, TRIES } from "./pushhooks-events.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import {
  COMMITS_PER_CAUSE,
  EFFECTS_PER_CAUSE,
  WAKES_PER_HOUR,
} from "./pushhooks.ts";

/** The Tenant's roles, accounts a call (reach.ts MAX_ROLES_ACCOUNTS). */
const ROLES_PAGE = 64;

/** What's done here: starting an agent is asked of auth, in a message of its own. */
type OwnEffect = Exclude<Effect, { kind: "start" }>;

/** The mods bot on an issue and on a pull request, or why it can't comment there. */
interface Writers {
  readonly issue: CanAnswer | { readonly refused: string };
  readonly pull: CanAnswer | { readonly refused: string };
}

/** What one hook asked for about one event. */
interface EffectsMessage {
  readonly type: "pushhooks/effects";
  /** The hook's run (push_hook_runs.seq), which says what couldn't be done. */
  readonly run: number;
  readonly hook: string;
  readonly effects: readonly OwnEffect[];
  /** What the limits on it are counted over: the event, or the commit whose builds it's one of. */
  readonly cause: string;
  /** What its notices link to. */
  readonly url: string;
  /** What set it off, said after the hook's name: `on ines's push`. */
  readonly credit: string;
  /** What each of its acts says of itself (modLine, answersFor). */
  readonly mod: ModLine;
  /** Whose act it was, told nothing of it; null: they'd want to hear. */
  readonly quiet: string | null;
  /** The act that landed the code that ran: who answers for it. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
  /** This try, from 1. */
  readonly attempt: number;
}

interface CommentFileMessage {
  readonly type: "pushhooks/comment-file";
  readonly hook: string;
  /** The hook's run (push_hook_runs.seq) a failure marks. */
  readonly run: number;
  readonly number: number;
  /** The issue file, as it was when the hook ran. */
  readonly path: string;
  readonly body: string;
  /** The agents it mentions that it asks to look now. Absent: none. */
  readonly wakes?: readonly number[];
  /** As in the hook's EffectsMessage. */
  readonly landing: Acts.Id;
  readonly by: Acts.Id | null;
}

/** The notices' recipients who may read this repository, by login: the directory, then the Tenant's roles (≤ 5). */
async function readersOf(
  context: Repo.Context,
  m: EffectsMessage,
): Promise<ReadonlyMap<string, number>> {
  const named = m.effects.flatMap((e) => (e.kind === "notify" ? e.to : []));
  const quiet = m.quiet?.toLowerCase();
  const wanted = [...new Set(named.map((l) => l.toLowerCase()))].filter(
    (l) => l !== quiet,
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

/** Whom each of the comments mentions, by its place in `m.effects` (≤ 2 directory calls; none with no name). */
async function mentionsIn(
  context: Repo.Context,
  m: EffectsMessage,
): Promise<ReadonlyMap<number, readonly number[]>> {
  const names = new Map(
    m.effects.flatMap((e, i) =>
      e.kind === "comment" ? [[i, RecordOps.mentionsOf(e.body)] as const] : [],
    ),
  );
  const all = [...names.values()].flat();
  if (all.length === 0) return new Map();
  const people = await RecordPeople.people(context, [], all);
  return new Map(
    [...names].map(([i, ns]) => [
      i,
      [...new Set(ns.flatMap((n) => people.account(n) ?? []))],
    ]),
  );
}

/**
 * The agents this hook asks to look now: those its notices are to, and the first MAX_REACH each of its
 * comments mentions, in the order it asked, as far as its hour goes. Never the one that set it off.
 * They're counted here, in the transaction that tells them.
 */
function wakesOf(
  sql: Repo.Context["sql"],
  m: EffectsMessage,
  readers: ReadonlyMap<string, number>,
  mentions: ReadonlyMap<number, readonly number[]>,
  now: number,
): ReadonlySet<number> {
  const by = m.by === null ? null : ActsSql.select(sql, m.by).accountId;
  const asked = m.effects.flatMap((e, i) =>
    e.kind === "notify"
      ? e.to.flatMap((l) => readers.get(l.toLowerCase()) ?? [])
      : (mentions.get(i) ?? []).filter(isAgentId).slice(0, MAX_REACH),
  );
  const left = WAKES_PER_HOUR - PushHooksSql.wakesLately(sql, m.hook, now);
  const wakes = [...new Set(asked)]
    .filter((id) => isAgentId(id) && id !== by)
    .slice(0, Math.max(0, left));
  PushHooksSql.insertWakes(sql, m.hook, wakes, now);
  return new Set(wakes);
}

/** An issue file's comment a hook asked for: a commit, its own message. */
interface FileComment {
  readonly number: number;
  readonly path: string;
  readonly body: string;
  readonly wakes: readonly number[];
}

/** Why this hook has done all it may about `m`'s cause; null: it may do this too, and it's counted. */
function spend(
  sql: Repo.Context["sql"],
  m: EffectsMessage,
  commits: number,
  now: number,
): string | null {
  const spent = PushHooksSql.selectSpent(sql, m.cause, m.hook);
  const about = m.cause.startsWith("build:") ? "one commit's builds" : "it";
  if (spent.effects + m.effects.length > EFFECTS_PER_CAUSE)
    return `did nothing: a hook can notify and comment at most ${String(EFFECTS_PER_CAUSE)} times about ${about}`;
  if (spent.everyCommit + commits > COMMITS_PER_CAUSE)
    return `did nothing: hooks can comment on issue files at most ${String(COMMITS_PER_CAUSE)} times about ${about}`;
  PushHooksSql.putSpent(
    sql,
    m.cause,
    m.hook,
    {
      effects: spent.effects + m.effects.length,
      commits: spent.commits + commits,
    },
    now,
  );
  return null;
}

/** pushhooks/effects: never lets a throw out. */
async function receiveEffects(
  access: Repo.ContextAccess,
  m: EffectsMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  let readers: ReadonlyMap<string, number>;
  let mentions: ReadonlyMap<number, readonly number[]>;
  let writers: Writers;
  try {
    readers = await readersOf(context, m);
    mentions = await mentionsIn(context, m);
    writers = {
      issue: await PushHooksLanding.botMay(access, m, "issues:write"),
      pull: await PushHooksLanding.botMay(access, m, "pulls:write"),
    };
  } catch (error) {
    context.storage.transactionSync(() => {
      if (m.attempt < TRIES)
        QueueSql.enqueue<EffectsMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
          },
        );
      else
        PushHooksSql.failRun(
          sql,
          m.run,
          `did nothing: failed after ${String(TRIES)} tries: ${messageOf(error)}`,
        );
    });
    return;
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    if (!PushHooksSql.takePushed(sql, `run:${String(m.run)}`, m.hook, now))
      return;
    const commits = m.effects.filter(
      (e) =>
        e.kind === "comment" &&
        "issue" in e.on &&
        IssuesSql.selectFilePath(sql, e.on.issue) !== undefined,
    ).length;
    const over = spend(sql, m, commits, now);
    if (over !== null) {
      PushHooksSql.failRun(sql, m.run, over);
      return;
    }
    const wakes = wakesOf(sql, m, readers, mentions, now);
    const repo = RepoSql.select(sql);
    const outbox =
      repo === undefined
        ? null
        : ReplicationOps.inboxOutbox(context, repo, now);
    for (const [i, e] of m.effects.entries()) {
      if (e.kind === "notify") {
        if (outbox !== null)
          notify(context, m, i, e, readers, wakes, outbox, now);
        continue;
      }
      const named = mentions.get(i) ?? [];
      const got = comment(access, m, e, named, wakes, writers, now);
      if (typeof got === "string")
        PushHooksSql.failRun(sql, m.run, `couldn't comment on ${got}`);
      else if (got !== null)
        QueueSql.enqueue<CommentFileMessage>(
          sql,
          {
            type: "pushhooks/comment-file",
            hook: m.hook,
            run: m.run,
            ...got,
            landing: m.landing,
            by: m.by,
          },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
        );
    }
  });
}

/** A name as a line of Markdown shows it: nothing in it opens a tag, code or a link. */
const plain = (s: string): string =>
  s.replace(/[^\p{L}\p{N} .,:;#@/()'_·-]/gu, "�");

/** One notice, to each of its readers' Inboxes. */
function notify(
  context: Repo.Context,
  m: EffectsMessage,
  i: number,
  e: Extract<Effect, { kind: "notify" }>,
  readers: ReadonlyMap<string, number>,
  wakes: ReadonlySet<number>,
  outbox: Notify.Outbox,
  now: number,
): void {
  const { entity } = context;
  const delivery: Inbox.Delivery = {
    event: `r${String(entity.repoId)}.hook.${String(m.run)}.${String(i)}`,
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: {
      type: "Hook",
      path: `${m.hook}|${e.key}`,
      title: e.text,
      url: m.url,
    },
    reason: "hook",
    involved: null,
    actor: null,
    retiredMentionId: null,
    watch: null,
    state: {
      v: now,
      now: {
        [`said:${m.hook}`]:
          plain(`${m.credit} · ${answersFor(m.mod)}`) + "\n" + e.text,
      },
      was: { [`said:${m.hook}`]: "" },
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
      delivery: { ...delivery, reach: wakes.has(id) ? "now" : "send" },
    });
  }
}

/** One comment: null when it's made, the commit to make when it's on an issue file, else why it can't be. */
function comment(
  access: Repo.ContextAccess,
  m: EffectsMessage,
  e: Extract<Effect, { kind: "comment" }>,
  mentions: readonly number[],
  asked: ReadonlySet<number>,
  writers: Writers,
  now: number,
): string | null | FileComment {
  const { sql } = access.context;
  const n = "pull" in e.on ? e.on.pull : e.on.issue;
  // First, since nothing written after it can hide it (an HTML comment left open would hide a last one).
  const body = `<sub>${modLine(m.mod, m.hook)}</sub>\n\n${e.body}`;
  const no = (why: string): string => `#${String(n)}: ${why}`;
  const wakes = mentions.filter((id) => asked.has(id)).slice(0, MAX_REACH);
  const file = "issue" in e.on ? IssuesSql.selectFilePath(sql, n) : undefined;
  if (file !== undefined) return { number: n, path: file, body, wakes };
  const row = IssuesSql.selectRow(sql, n);
  if (row === undefined)
    return no("pull" in e.on ? "not a pull request" : "not an issue");
  if ("pull" in e.on && row.isPull === 0) return no("not a pull request");
  // Either permission comments on a pull request, as on GitHub; an issue takes issues.
  const writer =
    row.isPull === 0 || !("refused" in writers.issue)
      ? writers.issue
      : writers.pull;
  if ("refused" in writer) return no(writer.refused);
  try {
    IssuesOps.commentOn(
      access,
      // Judged as this step began (PushHooksLanding.botMay).
      recorded({
        actor: authorOf(writer),
        act: writer.act,
        role: writer.role,
        relation: "none",
        paths: writer.paths,
      }),
      { number: n, body, mentions, now: wakes },
      now,
    );
    return null;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return no(error.message);
    throw error;
  }
}

/**
 * pushhooks/comment-file: an issue file's comment from a hook, committed as the mods bot (its
 * contents:write, protection; RecordWrites.comment), marked as the hook's own so nothing it does sets
 * a hook off. A refusal fails the hook's run; it
 * never throws, so it's never made twice by a retry.
 */
async function receiveCommentFile(
  access: Repo.ContextAccess,
  m: CommentFileMessage,
): Promise<void> {
  const { context } = access;
  const fail = (why: string) => {
    context.storage.transactionSync(() =>
      PushHooksSql.failRun(
        context.sql,
        m.run,
        `couldn't comment on #${String(m.number)}: ${why}`,
      ),
    );
  };
  try {
    const answer = await PushHooksLanding.botMay(access, m, "contents:write", {
      ref: "refs/heads/" + context.entity.defaultBranch,
    });
    if ("refused" in answer) {
      fail(answer.refused);
      return;
    }
    await RecordWrites.comment(
      access,
      answer,
      { issue: m.path, body: m.body, mentions: m.wakes ?? [] },
      Date.now(),
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) fail(error.message);
    else {
      console.error("pushhooks/comment-file", error);
      fail("githost couldn't commit it");
    }
  }
}

const effectsPolicies: Queue.Policies<EffectsMessage | CommentFileMessage> = {
  "pushhooks/effects": {
    kind: "must-not-be-lost",
    why: "What one hook asked for about one event, queued with its run: its notices' readers, then all of it in one transaction, once. Schedules its own retry, and marks the run when it can't; never throws.",
    // The notices' logins 1 and readers 4, and the comments' mentions 2.
    cost: 7,
  },
  "pushhooks/comment-file": {
    kind: "must-not-be-lost",
    why: "A hook's comment on an issue file: a commit as the mods bot, too costly to share another message's alarm. Queued once; a refusal marks the hook's run. Never throws.",
    // Its Reach-Now trailers' logins 1, then the commit.
    cost: 1 + CommitsOps.COMMIT_CALLS,
  },
};

export type { CommentFileMessage, EffectsMessage, OwnEffect };
export { effectsPolicies as policies, receiveCommentFile, receiveEffects };
