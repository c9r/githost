// What a reaction's effects do, whatever set it off: a ref that moved (pushhooks-actor.ts) or an
// issue (pushhooks-events.ts). One set of rules: each hook's effects apply at most once for what set
// them off (push_hook_pushed), in one transaction with the record of its run.
//
// A notice goes to each named reader's Inbox (subject Hook, reason `hook`), as the hook's: it has no
// actor, since whoever set the hook off said none of it. A comment on a pull request or database
// issue is written as the reaction's writer, under a first line naming the hook: first, since
// nothing written after it can hide it (an HTML comment left open would hide a last one). Neither
// wakes an agent: each is heard at its next pause, so no hook and agent set each other going. A comment on an issue file is a commit, its own message (`pushhooks/comment-file`), at most
// FILE_COMMENTS a reaction over all its hooks.
import type { Effect, Run } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type { Role } from "../repo/actions.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type { CheckedReaction } from "./pushhooks-check.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";

/** The Tenant's roles, accounts a call (reach.ts MAX_ROLES_ACCOUNTS). */
const ROLES_PAGE = 64;
/** Comments on issue files a reaction, over all its hooks: each a commit, its own message. */
const FILE_COMMENTS = 3;

/** What set hooks off, and how what they do about it is written. */
interface Reaction {
  /** What retries of it share, unique in the repository. */
  readonly event: string;
  /** What its notices link to. */
  readonly url: string;
  /** Whose act it was, by login: the runs name them, and no notice tells them of it. */
  readonly by: { readonly login: string; readonly actor: Repo.Actor | null };
  /** What set it off, said after the hook's name: `on ines's push`. */
  readonly credit: string;
  /** The act that landed the code that ran, which what it asks for is done as. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
}

interface CommentFileMessage {
  readonly type: "pushhooks/comment-file";
  readonly hook: string;
  /** The hook's run (push_hook_runs.seq) a failure marks; null: its run wasn't kept. */
  readonly run: number | null;
  readonly number: number;
  /** The issue file, as it was when the hook ran. */
  readonly path: string;
  readonly body: string;
  /** As in the hook's EffectsMessage. */
  readonly landing: Acts.Id;
  readonly by: Acts.Id | null;
}

/** The notices' recipients who may read this repository, by login: the directory, then the Tenant's roles. */
async function readersOf(
  context: Repo.Context,
  logins: readonly string[],
  /** Whoever did it: told nothing of their own act. */
  by: string,
): Promise<ReadonlyMap<string, number>> {
  const wanted = [...new Set(logins.map((l) => l.toLowerCase()))].filter(
    (l) => l !== by.toLowerCase(),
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
 * FILE_COMMENTS a reaction over all its hooks: one transaction.
 */
function apply(
  access: Repo.ContextAccess,
  m: Reaction,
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
            `#${String(got.number)}: at most ${String(FILE_COMMENTS)} comments on issue files a reaction`,
          );
      }
      witnessed.push({
        ...m.run,
        hook: r.hook,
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
    const seqs = PushHooksSql.insertRuns(sql, m.by.login, witnessed, now);
    const { writer } = m;
    // A file's comment is only asked for with a writer (applyEffect).
    if ("refused" in writer) return;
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
          writer: {
            accountId: writer.accountId,
            ownerId: writer.ownerId,
            grantVersion: writer.grantVersion,
          },
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
  });
}

/** A name as a line of Markdown shows it: nothing in it opens a tag, code or a link. */
const plain = (s: string): string =>
  s.replace(/[^\p{L}\p{N} .,:;#@/()'_-]/gu, "\ufffd");

/** One effect; null when it applied, else what couldn't be done. */
function applyEffect(
  access: Repo.ContextAccess,
  m: Reaction,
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
        url: m.url,
      },
      reason: "hook",
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: {
        v: now,
        now: { [`said:${hook}`]: plain(m.credit) + "\n" + e.text },
        was: { [`said:${hook}`]: "" },
      },
      look: false,
      admin: false,
      reach: "send",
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
  const body = `<sub>register.ts's hook ${plain(hook)}, ${plain(m.credit)}</sub>\n\n${e.body}`;
  const file = "issue" in e.on ? IssuesSql.selectFilePath(sql, n) : undefined;
  if (file !== undefined) return { number: n, path: file, body };
  const row = IssuesSql.selectRow(sql, n);
  if (row === undefined)
    return `#${String(n)}: ${"pull" in e.on ? "not a pull request" : "not an issue"}`;
  if ("pull" in e.on && row.isPull === 0)
    return `#${String(n)}: not a pull request`;
  try {
    IssuesOps.commentOn(
      access,
      // Judged as this step began (PushHooksLanding.commenter).
      recorded({
        actor: authorOf(writer),
        act: byHook(writer.act, m),
        role: writer.role,
        relation: "none",
        // A comment is nothing a review counts.
        countsAs: null,
        refs: null,
      }),
      {
        number: n,
        body,
        mentions: [],
        waits: true,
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

/** Who may hear `runs`' notices, by login; on a failure to check, no one (its other effects apply). */
async function readersFor(
  context: Repo.Context,
  runs: readonly CheckedReaction[],
  by: string,
): Promise<ReadonlyMap<string, number>> {
  const logins = runs.flatMap((r) =>
    r.effects.flatMap((e) => (e.kind === "notify" ? e.to : [])),
  );
  try {
    return await readersOf(context, logins, by);
  } catch (error) {
    console.error("pushhooks: readers", error);
    return new Map();
  }
}

export type { CommentFileMessage, Reaction, Writer };
export { apply, readersFor };
