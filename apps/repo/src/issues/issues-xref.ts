// Cross-references between repositories (cross-repo-titles). A body written in a public repository
// (an issue's or pull request's, or a comment's) that names `owner/name#n` tells that repository,
// which records a `cross-referenced` event on n with the source's title as it was then. Only public
// sources tell, as the gateway did: a private repository's titles never leave it. The front shows
// such an event only to a viewer its one readable read says reads the source's repository, because
// visibility changes after the event is written.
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

/**
 * The distinct `owner/name#n` references in `text`, in order, at most MAX_CROSS_REFS. Code spans
 * and fenced blocks don't count, as GitHub doesn't link them (record-ops' mentionsOf).
 */
function crossRefsOf(text: string): CrossRef[] {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const seen = new Set<string>();
  const out: CrossRef[] = [];
  for (const m of prose.matchAll(CROSS_REF)) {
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
 * At a body's write, inside its transaction: enqueue telling the repositories it names. Nothing
 * from a repository that isn't public, and nothing for a body naming none.
 */
function outgoing(
  context: Repo.Context,
  source: WrittenSource,
  text: string,
  now: number,
): void {
  if (context.entity.visibility !== "public") return;
  const refs = crossRefsOf(text);
  if (refs.length === 0) return;
  const message: XrefOutMessage = { type: "issues/xref-out", refs, source };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * issues/xref-out: the names to ids in one directory batch, then one issues/xref-send for each
 * reference to another repository. A reference to this one is left out: its own mention is read
 * here (selectSource). Still public when it runs, or nothing is sent.
 */
async function outStep(
  context: Repo.Context,
  message: XrefOutMessage,
  now: number,
): Promise<void> {
  if (context.entity.visibility !== "public") return;
  const ids = await context.ports.crossRefs.repoIds(
    message.refs.map((r) => ({ owner: r.owner, name: r.name })),
  );
  const own = context.entity.repoId;
  context.storage.transactionSync(() => {
    for (const r of message.refs) {
      const target = ids.get((r.owner + "/" + r.name).toLowerCase());
      if (target === undefined || target === own) continue;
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
 * `POST /issues/:n/cross-references` in the target, S(repo, cross-reference): record that
 * `source` mentions issue or pull request `number`, once per source. False: no such issue here.
 */
function received(
  context: Repo.Context,
  number: number,
  source: CrossRefsPort.Source,
  now: number,
): boolean {
  return context.storage.transactionSync(() => {
    if (IssuesSql.selectRow(context.sql, number) === undefined) return false;
    if (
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
        null,
        {
          event: "cross-referenced",
          sourceRepoId: source.repoId,
          sourceNumber: source.number,
          sourceTitle: source.title,
          sourceIsPull: source.isPull,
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
  MAX_CROSS_REFS,
  crossRefsOf,
  outgoing,
  outStep,
  received,
  sendStep,
  xrefPolicies as policies,
};
