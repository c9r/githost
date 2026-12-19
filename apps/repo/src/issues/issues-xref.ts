// Cross-references: a body (an issue's or pull request's, or a comment's) that names another issue or
// pull request puts a `cross-referenced` event on it, once per source.
//
// The sentence that names it is never kept: a copy would go on saying what someone has since edited
// out or deleted. A subscriber's notification quotes it as it's written; the timeline reads it from its
// source as it stands (IssuesSql.selectSource), for a source here. One in another repository is named
// by its title, and read there.
//
// `#n` is this repository's: the event is written with the body, in its transaction, at most
// MAX_OWN_REFS of them (a text naming more is a list, not a reference). The issue's subscribers hear
// it, with the sentence that named it (sentenceAt), so whoever's work it bears on meets it there
// (docs/api/issues.md "Subscriptions").
//
// `owner/name#n` tells that repository, which records the event, as GitHub does. A public source
// sends its title as it was then and the sentence; a private one sends neither, so its words never
// leave it, and the target keeps only which issue named it. The reads (the front's and the API's
// timelines, MCP's `issue`) show such an event only to a viewer their one readable read says reads
// the source's repository, because who reads what changes after the event is written. Delivery
// can't ask that per subscriber in a bounded step, so what's delivered follows the source: this
// repository's or a public one's quotes the sentence, a private one's says only that it was named
// from a private repository, and the issue's timeline shows the rest to whoever reads it.
//
// Nothing leaves the write: the write enqueues one issues/xref-out, which resolves the names in one
// directory batch and enqueues one issues/xref-send per target, each one call. So every step makes a
// fixed number of subrequests, and a body names at most MAX_CROSS_REFS targets (the rest are left
// unmentioned, as GitHub caps a body's references).
import type * as Issues from "./issues.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
import * as NotifyRecord from "../notify/notify-record.ts";
import type * as CrossRefsPort from "../repo/cross-refs-port.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesRefs from "./issues-refs.ts";
import * as IssuesSql from "./issues-sql.ts";

/** The source as a write knows it, before its repository's id is added. */
interface WrittenSource {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  /** The comment that was written; absent for the issue's or pull request's own body. */
  readonly commentId?: number | undefined;
}

interface XrefOutMessage {
  readonly type: "issues/xref-out";
  /** The text was edited or deleted: each target named before or now hears what it says now. */
  readonly rewrite?: true | undefined;
  /** Who wrote the body: whom a reference that turns out to be this repository's own credits. */
  readonly by: Repo.Actor;
  readonly act: Acts.Id;
  readonly refs: readonly IssuesRefs.CrossRef[];
  readonly source: WrittenSource;
}

interface XrefSendMessage {
  readonly type: "issues/xref-send";
  readonly target: number;
  readonly number: number;
  readonly source: CrossRefsPort.Source;
}

type XrefMessage = XrefOutMessage | XrefSendMessage;

/**
 * A text that named issues was edited or deleted (`now` "" for a delete), inside its write's
 * transaction: whoever holds a line its naming made hears what it says now, nothing once it names the
 * issue no more. Only what it named before can be held: an issue it names only now is told by its
 * first naming (outgoing). This repository's are told from one queued notify/named-page, a page a
 * turn; another repository's, at most MAX_CROSS_REFS of them, through one issues/xref-out, as a first
 * naming is. A restore isn't followed: what was taken back stays so.
 */
function rewritten(
  context: Repo.Context,
  acting: Pick<Issues.Acting, "actor" | "act">,
  source: WrittenSource,
  was: string,
  now: string,
  at: number,
): void {
  const numbers = new Set<number>();
  for (const r of IssuesRefs.ownRefsOf(was))
    if (r.number !== source.number) numbers.add(r.number);
  NotifyRecord.enqueueNamedPage(context.sql, {
    numbers: [...numbers],
    sourceRepoId: context.entity.repoId,
    sourceNumber: source.number,
    commentId: source.commentId ?? null,
    after: 0,
  });
  const said = new Map<string, IssuesRefs.CrossRef>();
  const nameOf = (r: IssuesRefs.CrossRef): string =>
    (r.owner + "/" + r.name + "#" + String(r.number)).toLowerCase();
  for (const r of IssuesRefs.crossRefsOf(now)) said.set(nameOf(r), r);
  // At most MAX_CROSS_REFS already (crossRefsOf).
  const refs = IssuesRefs.crossRefsOf(was).map(
    (r) => said.get(nameOf(r)) ?? { ...r, sentence: "" },
  );
  if (refs.length === 0) return;
  const message: XrefOutMessage = {
    type: "issues/xref-out",
    by: acting.actor,
    act: ActsSql.put(context.sql, acting.act),
    refs,
    source,
    rewrite: true,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: at,
  });
}

/**
 * At a body's write by `acting`, inside its transaction: each issue here it names records it, and
 * telling the other repositories it names is enqueued.
 */
function outgoing(
  context: Repo.Context,
  acting: Pick<Issues.Acting, "actor" | "act">,
  source: WrittenSource,
  text: string,
  now: number,
): void {
  DefaultChecksOps.written(
    context,
    source.number,
    source.title + "\n" + text,
    now,
  );
  const by = { actor: acting.actor, act: ActsSql.put(context.sql, acting.act) };
  for (const r of IssuesRefs.ownRefsOf(text))
    received(
      context,
      r.number,
      ownSource(context, source, r.sentence),
      now,
      by,
    );
  const refs = IssuesRefs.crossRefsOf(text);
  if (refs.length === 0) return;
  const message: XrefOutMessage = {
    type: "issues/xref-out",
    by: by.actor,
    act: by.act,
    refs,
    source,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * issues/xref-out: the names to ids in one directory batch, then one issues/xref-send for each
 * reference to another repository. One that names this repository in full is recorded here, as `#n`
 * is. Its words go only if it's public when it runs.
 */
async function outStep(
  context: Repo.Context,
  message: XrefOutMessage,
  now: number,
): Promise<void> {
  const ids = await context.ports.crossRefs.repoIds(
    message.refs.map((r) => ({ owner: r.owner, name: r.name })),
  );
  const own = context.entity.repoId;
  // A private source's lines hold none of its words, so its edit has nothing to say.
  if (message.rewrite === true && context.entity.visibility !== "public")
    return;
  context.storage.transactionSync(() => {
    for (const r of message.refs) {
      const target = ids.get((r.owner + "/" + r.name).toLowerCase());
      if (target === undefined) continue;
      // Named here in full: its line follows `#n`'s (rewritten).
      if (target === own && message.rewrite === true) continue;
      if (target === own) {
        const source = ownSource(context, message.source, r.sentence);
        received(context, r.number, source, now, {
          actor: message.by,
          act: message.act,
        });
        continue;
      }
      const send: XrefSendMessage = {
        type: "issues/xref-send",
        target,
        number: r.number,
        source: {
          repoId: own,
          number: message.source.number,
          isPull: message.source.isPull,
          // A private repository's words stay in it.
          said:
            context.entity.visibility === "public"
              ? { title: message.source.title, sentence: r.sentence }
              : undefined,
          // Its writer, where its words go (CrossRefsPort.Source.by).
          ...(context.entity.visibility === "public" ? { by: message.by } : {}),
          // The text its line is held under (NotifyState.referencedKey).
          ...(message.source.commentId === undefined
            ? {}
            : { commentId: message.source.commentId }),
          ...(message.rewrite === true ? { rewrite: true } : {}),
        },
      };
      QueueSql.enqueue(context.sql, send, {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now,
      });
    }
  });
}

/** A body here as the issue here it names records it: its words always, since they're this repository's. */
function ownSource(
  context: Repo.Context,
  source: WrittenSource,
  sentence: string,
): CrossRefsPort.Source {
  return {
    repoId: context.entity.repoId,
    number: source.number,
    isPull: source.isPull,
    said: { title: source.title, sentence },
    commentId: source.commentId,
  };
}

/** issues/xref-send: one call to the target. "gone" (no such repository or issue) is the end. */
async function sendStep(
  context: Repo.Context,
  message: XrefSendMessage,
): Promise<void> {
  await context.ports.crossRefs.tell(
    message.target,
    message.number,
    message.source,
  );
}

/**
 * Record that `source` mentions issue or pull request `number`, once per source: at a write here,
 * or from another repository (`POST /issues/:n/cross-references`, S(repo, cross-reference), `by`
 * the source's writer when it's public, else null). An issue naming itself records nothing. False:
 * no such issue here.
 */
function received(
  context: Repo.Context,
  number: number,
  source: CrossRefsPort.Source,
  now: number,
  /** Who wrote it, and their act here; `act` null for one from another repository. */
  by: { readonly actor: Repo.Actor | null; readonly act: Acts.Id | null } = {
    actor: null,
    act: null,
  },
): boolean {
  return context.storage.transactionSync(() => {
    const row = IssuesSql.selectRow(context.sql, number);
    if (row === undefined) return false;
    const here = source.repoId === context.entity.repoId;
    // Another repository's text edited since it named this one: its line's holders hear it as it is.
    if (source.rewrite === true) {
      if (!here && source.said !== undefined)
        NotifyRecord.enqueueNamedPage(context.sql, {
          numbers: [number],
          sourceRepoId: source.repoId,
          sourceNumber: source.number,
          commentId: source.commentId ?? null,
          said: source.said,
          after: 0,
        });
      return true;
    }
    if (
      !(here && source.number === number) &&
      !IssuesSql.hasCrossReference(
        context.sql,
        number,
        source.repoId,
        source.number,
      )
    ) {
      // Its subscribers hear it: with the sentence when the source is this repository or a public
      // one, so whoever reads this issue may read the words; else only that a private one named it.
      RecordEvent.event(
        context,
        {
          type: "issues.cross_referenced",
          actor: by.actor,
          subject: {
            kind: row.isPull !== 0 ? "pull" : "issue",
            id: String(number),
          },
          payload: {
            sourceRepoId: source.repoId,
            sourceNumber: source.number,
            from: here
              ? "here"
              : source.said === undefined
                ? "private"
                : "public",
            ...(source.said === undefined
              ? {}
              : { sourceTitle: source.said.title }),
            ...(source.commentId === undefined
              ? {}
              : { sourceComment: source.commentId }),
          },
          sentence: source.said?.sentence,
        },
        now,
        // One from another repository is a stranger's to this one's hooks and workflows, whoever wrote
        // it (its writer is the actor only so notify leaves them out).
        { act: by.act ?? Acts.NOBODY },
      );
      IssuesSql.insertEvent(
        context.sql,
        number,
        by.actor,
        {
          event: "cross-referenced",
          sourceRepoId: source.repoId,
          sourceNumber: source.number,
          // One here is read as it is now, its title and the words that name this one (selectSource).
          ...(here
            ? source.commentId === undefined
              ? {}
              : { sourceComment: source.commentId }
            : {
                ...(source.said === undefined
                  ? {}
                  : { sourceTitle: source.said.title }),
                sourceIsPull: source.isPull,
              }),
        },
        now,
      );
    }
    return true;
  });
}

const xrefPolicies: Queue.Policies<XrefMessage> = {
  "issues/xref-out": {
    kind: "may-be-dropped",
    why: "A body's references to other repositories, resolved in one directory batch. Lost, those repositories' timelines miss one mention; nothing else depends on it.",
    cost: 1,
  },
  "issues/xref-send": {
    kind: "may-be-dropped",
    why: "One target told of one mention, idempotently (the target records a source once). Lost, its timeline misses that mention.",
    cost: 1,
  },
};

export type {
  WrittenSource,
  XrefMessage as Message,
  XrefOutMessage as OutMessage,
  XrefSendMessage as SendMessage,
};
export {
  outgoing,
  outStep,
  received,
  rewritten,
  sendStep,
  xrefPolicies as policies,
};
