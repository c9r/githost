// Cross-references: a body (an issue's or pull request's, or a comment's) that names another issue or
// pull request puts a `cross-referenced` event on it, once per source.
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
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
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
  /** The sentence that names it. */
  readonly sentence: string;
}

/** The most characters of the words a cross-reference carries. */
const MAX_SENTENCE = 400;

/** A list item's start: `-`, `*`, `+`, `1.` or `1)`, after any indent. */
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;

/**
 * Where the paragraph around `at` (to `end`) starts and ends in `text`: between blank lines, or in a
 * list, the item that holds it (its wrapped lines too), since each item is its own thought.
 */
function paragraphAt(
  text: string,
  at: number,
  end: number,
): { readonly start: number; readonly stop: number } {
  let start = 0;
  let stop = text.length;
  for (const blank of text.matchAll(/\r?\n[ \t]*\r?\n/g)) {
    if (blank.index + blank[0].length <= at)
      start = blank.index + blank[0].length;
    else if (blank.index >= end) {
      stop = blank.index;
      break;
    }
  }
  const lines = [start];
  for (
    let i = text.indexOf("\n", start);
    i !== -1 && i < stop;
    i = text.indexOf("\n", i + 1)
  )
    lines.push(i + 1);
  const items = lines.filter((i) => LIST_ITEM.test(text.slice(i, stop)));
  const mine = items.filter((i) => i <= at).at(-1);
  const next = items.find((i) => i > at);
  return { start: mine ?? start, stop: next === undefined ? stop : next - 1 };
}

/** Where the sentence holding `[from, to)` starts and ends, within `[lo, hi)`. */
function sentenceBounds(
  text: string,
  from: number,
  to: number,
  lo: number,
  hi: number,
): { readonly start: number; readonly stop: number } {
  const before = text.slice(lo, from);
  const start =
    lo +
    Math.max(
      before.lastIndexOf("\n"),
      ...[". ", "! ", "? "].map((p) => {
        const i = before.lastIndexOf(p);
        return i === -1 ? -1 : i + 1;
      }),
    ) +
    1;
  const after = text.slice(to, hi);
  const stops = ["\n", ". ", "! ", "? "]
    .map((p) => after.indexOf(p))
    .filter((i) => i !== -1);
  const stop = stops.length === 0 ? hi : to + Math.min(...stops) + 1;
  return { start, stop };
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The words of `text` that name the reference at `at` (to `end`), on one line, so whoever reads the
 * reference reads why: its paragraph (or list item) when that fits in MAX_SENTENCE, else the
 * sentence before it with the one that names it, else that sentence alone, cut around the reference.
 * People write "The same goes for #1." after the sentence that says what; the sentence alone drops it.
 */
function sentenceAt(
  text: string,
  /** `text` as prose() reads it, the same length: where its paragraphs and sentences end. */
  plain: string,
  at: number,
  end: number,
): string {
  const para = paragraphAt(plain, at, end);
  const whole = oneLine(text.slice(para.start, para.stop));
  if (whole.length <= MAX_SENTENCE) return whole;
  const own = sentenceBounds(plain, at, end, para.start, para.stop);
  if (own.start > para.start) {
    const prev = sentenceBounds(
      plain,
      own.start - 1,
      own.start - 1,
      para.start,
      own.start,
    );
    const two = oneLine(text.slice(prev.start, own.stop));
    if (two.length <= MAX_SENTENCE) return two;
  }
  const sentence = oneLine(text.slice(own.start, own.stop));
  if (sentence.length <= MAX_SENTENCE) return sentence;
  // Too long: the reference, with as much on each side as fits.
  const ref = oneLine(text.slice(own.start, at)).length;
  const from = Math.max(
    0,
    Math.min(ref - MAX_SENTENCE / 2, sentence.length - MAX_SENTENCE),
  );
  return (
    (from > 0 ? "…" : "") +
    sentence.slice(from, from + MAX_SENTENCE - 2).trim() +
    "…"
  );
}

/** The source as a write knows it, before its repository's id is added. */
interface WrittenSource {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
}

/** One of this repository's issues a body names, with the sentence that names it. */
interface OwnRef {
  readonly number: number;
  readonly sentence: string;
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

/**
 * Text outside code: fenced blocks and inline spans don't count, as GitHub doesn't link them. Each
 * is blanked to as many characters, so a place in it is the same place in `text`, whose words are
 * quoted; a fenced block blanks to a blank line, which ends the paragraph before it.
 */
function prose(text: string): string {
  const block = (code: string): string =>
    code.length < 2 ? " " : "\n" + " ".repeat(code.length - 2) + "\n";
  const span = (code: string): string => " ".repeat(code.length);
  return text.replace(/```[\s\S]*?(```|$)/g, block).replace(/`[^`\n]*`/g, span);
}

/** The issues of this repository `text` names as `#n`, once each, in order, at most MAX_OWN_REFS. */
function ownRefsOf(text: string): OwnRef[] {
  const plain = prose(text);
  const out = new Map<number, string>();
  for (const m of plain.matchAll(OWN_REF)) {
    const n = Number(m[1]);
    if (!out.has(n))
      out.set(n, sentenceAt(text, plain, m.index, m.index + m[0].length));
    if (out.size === MAX_OWN_REFS) break;
  }
  return [...out].map(([number, sentence]) => ({ number, sentence }));
}

/**
 * The distinct `owner/name#n` references in `text`, in order, at most MAX_CROSS_REFS. */
function crossRefsOf(text: string): CrossRef[] {
  const seen = new Set<string>();
  const out: CrossRef[] = [];
  const plain = prose(text);
  for (const m of plain.matchAll(CROSS_REF)) {
    const [, owner = "", name = "", n = ""] = m;
    const number = Number(n);
    if (!Number.isSafeInteger(number)) continue;
    const key = (owner + "/" + name).toLowerCase() + "#" + n;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      owner,
      name,
      number,
      sentence: sentenceAt(text, plain, m.index, m.index + m[0].length),
    });
    if (out.length === MAX_CROSS_REFS) break;
  }
  return out;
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
  const by = { actor: acting.actor, act: ActsSql.put(context.sql, acting.act) };
  for (const r of ownRefsOf(text))
    received(
      context,
      r.number,
      ownSource(context, source, r.sentence),
      now,
      by,
    );
  const refs = crossRefsOf(text);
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
  context.storage.transactionSync(() => {
    for (const r of message.refs) {
      const target = ids.get((r.owner + "/" + r.name).toLowerCase());
      if (target === undefined) continue;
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
              : {
                  sourceTitle: source.said.title,
                  sentence: source.said.sentence,
                }),
          },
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
          // Its words, where whoever reads this issue may read them, as its subscribers heard them.
          ...(source.said === undefined
            ? {}
            : { sourceSentence: source.said.sentence }),
          // One here is read as it is now (selectSource).
          ...(here
            ? {}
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
