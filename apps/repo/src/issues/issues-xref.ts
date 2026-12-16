// Cross-references: a body (an issue's or pull request's, or a comment's) that names another issue or
// pull request puts a `cross-referenced` event on it, once per source.
//
// `#n` is this repository's: the event is written with the body, in its transaction, at most
// MAX_OWN_REFS of them (a text naming more is a list, not a reference). It notifies no one, as on
// GitHub: a body that means someone to look names them.
//
// `owner/name#n` written in a public repository (cross-repo-titles) tells that repository, which
// records the event with the source's title as it was then. Only public sources tell, as the
// gateway did: a private repository's titles never leave it. The front shows such an event only to
// a viewer its one readable read says reads the source's repository, because visibility changes
// after the event is written.
//
// Nothing leaves the write: the write enqueues one issues/xref-out, which resolves the names in one
// directory batch and enqueues one issues/xref-send per target, each one call. So every step makes a
// fixed number of subrequests, and a body names at most MAX_CROSS_REFS targets (the rest are left
// unmentioned, as GitHub caps a body's references).
import type * as Issues from "./issues.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as CrossRefsPort from "../repo/cross-refs-port.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "./issues-sql.ts";

/** The most other repositories' issues one body tells (the gateway's MAX_FOREIGN_REFS). */
const MAX_CROSS_REFS = 3;

/** The most of this repository's issues one body is recorded on (the gateway's MAX_REFS). */
const MAX_OWN_REFS = 20;

/** `#n` standing alone: not inside a word, a path, a URL or an HTML entity. */
const OWN_REF = /(?<![\w/#&@.-])#([1-9]\d{0,8})\b/g;

/**
 * `owner/name#n`, not inside a word, a path or a URL: GitHub's login (alphanumerics and inner
 * hyphens, at most 39) and repository name characters, and a number from 1.
 */
const CROSS_REF =
  /(?<![\w./-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})#([1-9]\d{0,9})(?![\w#])/g;

interface CrossRef {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
}

/** The source as a write knows it, before its repository's id is added. */
interface WrittenSource {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
}

interface XrefOutMessage {
  readonly type: "issues/xref-out";
  /** Who wrote the body: whom a reference that turns out to be this repository's own credits. */
  readonly by: Repo.Actor;
  readonly act: Acts.Id;
  readonly refs: readonly CrossRef[];
  readonly source: WrittenSource;
}

interface XrefSendMessage {
  readonly type: "issues/xref-send";
  readonly target: number;
  readonly number: number;
  readonly source: CrossRefsPort.Source;
}

type XrefMessage = XrefOutMessage | XrefSendMessage;

/** Text outside code: fenced blocks and inline spans don't count, as GitHub doesn't link them. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

/** The issues of this repository `text` names as `#n`, once each, in order, at most MAX_OWN_REFS. */
function ownRefsOf(text: string): number[] {
  const out = new Set<number>();
  for (const m of prose(text).matchAll(OWN_REF)) {
    out.add(Number(m[1]));
    if (out.size === MAX_OWN_REFS) break;
  }
  return [...out];
}

/**
 * The distinct `owner/name#n` references in `text`, in order, at most MAX_CROSS_REFS. */
function crossRefsOf(text: string): CrossRef[] {
  const seen = new Set<string>();
  const out: CrossRef[] = [];
  for (const m of prose(text).matchAll(CROSS_REF)) {
    const [, owner = "", name = "", n = ""] = m;
    const number = Number(n);
    if (!Number.isSafeInteger(number)) continue;
    const key = (owner + "/" + name).toLowerCase() + "#" + n;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ owner, name, number });
    if (out.length === MAX_CROSS_REFS) break;
  }
  return out;
}

/**
 * At a body's write by `acting`, inside its transaction: each issue here it names records it, and
 * telling the other repositories it names is enqueued. Nothing leaves a repository that isn't
 * public.
 */
function outgoing(
  context: Repo.Context,
  acting: Pick<Issues.Acting, "actor" | "act">,
  source: WrittenSource,
  text: string,
  now: number,
): void {
  const own = { ...source, repoId: context.entity.repoId };
  for (const n of ownRefsOf(text)) received(context, n, own, now, by);
  // Not public: only a name that may be this repository's own is looked up, and nothing is sent.
  const self = context.entity.name.toLowerCase();
  const refs = crossRefsOf(text).filter(
    (r) =>
      context.entity.visibility === "public" || r.name.toLowerCase() === self,
  );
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
 * is. Still public when it runs, or nothing is sent.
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
  context.storage.transactionSync(() => {
    for (const r of message.refs) {
      const target = ids.get((r.owner + "/" + r.name).toLowerCase());
      if (target === undefined) continue;
      if (target === own) {
        const source = { ...message.source, repoId: own };
        received(context, r.number, source, now, {
          actor: message.by,
          act: message.act,
        });
        continue;
      }
      // A repository that isn't public tells no other.
      if (context.entity.visibility !== "public") continue;
      const send: XrefSendMessage = {
        type: "issues/xref-send",
        target,
        number: r.number,
        source: { ...message.source, repoId: own },
      };
      QueueSql.enqueue(context.sql, send, {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now,
      });
    }
  });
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
 * null). An issue naming itself records nothing. False: no such issue here.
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
    if (IssuesSql.selectRow(context.sql, number) === undefined) return false;
    const here = source.repoId === context.entity.repoId;
    if (
      !(here && source.number === number) &&
      !IssuesSql.hasCrossReference(
        context.sql,
        number,
        source.repoId,
        source.number,
      )
    )
      IssuesSql.insertEvent(
        context.sql,
        number,
        by.actor,
        {
          event: "cross-referenced",
          sourceRepoId: source.repoId,
          sourceNumber: source.number,
          // One here is read as it is now (selectSource).
          ...(here
            ? {}
            : { sourceTitle: source.title, sourceIsPull: source.isPull }),
        },
        now,
      );
    return true;
  });
}

const xrefPolicies: Queue.Policies<XrefMessage> = {
  "issues/xref-out": {
    kind: "may-be-dropped",
    why: "A public body's references to other repositories, resolved in one directory batch. Lost, those repositories' timelines miss one mention; nothing else depends on it.",
    cost: 1,
  },
  "issues/xref-send": {
    kind: "may-be-dropped",
    why: "One target told of one mention, idempotently (the target records a source once). Lost, its timeline misses that mention.",
    cost: 1,
  },
};

export type {
  CrossRef,
  WrittenSource,
  XrefMessage as Message,
  XrefOutMessage as OutMessage,
  XrefSendMessage as SendMessage,
};
export {
  prose,
  MAX_CROSS_REFS,
  MAX_OWN_REFS,
  crossRefsOf,
  ownRefsOf,
  outgoing,
  outStep,
  received,
  sendStep,
  xrefPolicies as policies,
};
