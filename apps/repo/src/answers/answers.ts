// The answers aspect's types: what happens after someone answers a question (a decision file in the
// record). The answer is the file's, a commit by whoever gave it: `decided:`, and `because:` in their
// own words. This aspect keeps what a commit can't: who was told of it, about which piece of work, and
// what each said back (program projects/product/notebooks/word.md).
//
// Two kinds of words never mix: the answer's are the person's, as the file has them; `why` and a
// reply's `text` are whoever wrote them here, and always carry that account.
import type * as Repo from "../repo/repo.ts";

/** An answer as given: the choice, and the reason in the giver's own words when there is one. */
interface AnswerGiven {
  readonly choice: string;
  readonly words: string | null;
}

interface AnswerRef {
  /** The decision file's path. */
  readonly path: string;
}

/** A decision's answer as the record last read it; `choice` null once it's taken back. */
interface AnswerVal extends AnswerRef {
  readonly version: number;
  readonly choice: string | null;
  readonly words: string | null;
  readonly byId: Repo.AccountId | null;
  readonly at: Repo.Millis;
  /** The belief it answers (`beliefIn`); null for a question someone asked. */
  readonly belief: string | null;
}

/** What someone said to a belief an agent stated, for the page that shows the belief. */
interface AnswerAbout {
  readonly belief: string;
  readonly path: string;
  /** Their sentence. */
  readonly said: string;
  readonly byId: Repo.AccountId | null;
  readonly at: Repo.Millis;
  /** Accounts told, the agent whose belief it was among them, and how many of those have replied. */
  readonly told: number;
  readonly replied: number;
}

/** One account told of an answer, about one piece of work. */
interface ToldVal {
  readonly toldId: number;
  readonly accountId: Repo.AccountId;
  /** The pull request or issue it may reach; null for whoever asked, and for work that isn't one. */
  readonly number: number | null;
  /** The repository `number` is in (`owner/name`), when it isn't this one. */
  readonly repo: string | null;
  /** Why it may reach them, in `byId`'s words; null when githost told them. */
  readonly why: string | null;
  readonly byId: Repo.AccountId | null;
  /** False: the account is revoked or retired, so nobody was told. */
  readonly reached: boolean;
  /**
   * False: their work is in another repository and they can't read this one. Nothing here was sent to
   * them (the comment on their work told them), and a later answer isn't either.
   */
  readonly readsHere: boolean;
  readonly at: Repo.Millis;
}

/** The pull request or issue someone was told about, as it stands now. */
interface AnswerWork {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
}

interface ReplyVal {
  readonly replyId: number;
  readonly accountId: Repo.AccountId;
  readonly text: string;
  /** What they asked whoever answered, apart from the report; null when they asked nothing. */
  readonly question: string | null;
  readonly at: Repo.Millis;
}

/** What followed a decision's answer, as its page and `decision` read it. */
interface AnswerAfter {
  readonly told: readonly (ToldVal & { readonly work: AnswerWork | null })[];
  readonly replies: readonly ReplyVal[];
}

/**
 * `POST /answers/tell`: one piece of work, by its number or by whose it is; or by both and `repo`,
 * for one in another repository, whose author this one can't look up.
 */
interface AnswerTell extends AnswerRef {
  readonly number: number | null;
  readonly repo: string | null;
  readonly accountId: Repo.AccountId | null;
  /** With an account: the work is on none of the pull requests they have open here. */
  readonly elsewhere: boolean;
  readonly why: string;
}

/** Whether they were told now, had been already, or are no longer here to be told. */
type AnswerToldHow = "told" | "already" | "gone";

interface AnswerTold {
  readonly how: AnswerToldHow;
  readonly accountId: Repo.AccountId;
  readonly number: number | null;
  /** Anyone at all can read the answer, so work elsewhere may link to it. */
  readonly open: boolean;
  /**
   * False: their work is in another repository and they can't read this one, so nothing here was
   * sent to them; the comment the caller leaves on their work, which they read, is what tells them.
   */
  readonly readsHere: boolean;
}

/** `POST /answers/reply`. */
interface AnswerReply extends AnswerRef {
  readonly text: string;
  readonly question: string | null;
}

/** Which guess a belief names, as `assumed_by:` and `status:` put it: `owner/agent#<status>.<n>`. */
interface AnswerBelief {
  readonly owner: string;
  readonly agent: string;
  readonly statusId: number;
  readonly n: number;
}

const BELIEF = /^([^/#\s]+)\/([^/#\s]+)#([1-9]\d{0,14})\.([1-9]\d?)$/;

/** The guess a belief names; undefined for one that names none, which a commit can write. */
function parseBelief(belief: string): AnswerBelief | undefined {
  const m = BELIEF.exec(belief);
  const [, owner, agent, status, n] = m ?? [];
  return owner === undefined || agent === undefined
    ? undefined
    : { owner, agent, statusId: Number(status), n: Number(n) };
}

/** answers/mark: say where statuses are kept whether this belief has an answer here. */
interface AnswerMarkMessage {
  readonly type: "answers/mark";
  readonly belief: string;
  /** Failed attempts so far. */
  readonly tries: number;
}

/** answers/late: a decision file whose answer a rebuild of the record's index found changed. */
interface AnswerLateMessage {
  readonly type: "answers/late";
  readonly path: string;
}

/** A sentence passed on, or said back: enough to say what and why, and short enough to be read. */
const WHY_MAX = 500;
/** Beliefs one read asks about. */
const BELIEFS_MAX = 50;
const REPLY_MAX = 2000;
/** A question in a reply is a sentence or two, so it reads at a glance among the others. */
const QUESTION_MAX = 500;
/** Accounts told, and replies kept, for one answer: past them a write is refused, never dropped. */
const TOLD_MAX = 100;
const REPLIES_MAX = 200;

/**
 * What followed an answer, as someone who reads only `reads` of the other repositories (by lowercase
 * name) is given it. Work in any other is left out, with whatever its author said back from then on,
 * which may say as much. Nothing marks what's missing, so whoever shows this says to everyone that it
 * may not be everybody.
 */
function seenBy(
  after: AnswerAfter | null | undefined,
  reads: ReadonlySet<string>,
): AnswerAfter {
  if (after === null || after === undefined) return { told: [], replies: [] };
  const hidden = after.told.filter(
    (t) => t.repo !== null && !reads.has(t.repo.toLowerCase()),
  );
  return {
    told: after.told.filter((t) => !hidden.includes(t)),
    replies: after.replies.filter(
      (r) => !hidden.some((t) => t.accountId === r.accountId && t.at <= r.at),
    ),
  };
}

export type {
  AnswerAbout as About,
  AnswerGiven as Given,
  AnswerRef as Ref,
  AnswerVal as Val,
  AnswerWork as Work,
  AnswerAfter as After,
  AnswerTell as Tell,
  AnswerToldHow as ToldHow,
  AnswerTold as Told,
  AnswerReply as Reply,
  AnswerBelief as Belief,
  AnswerMarkMessage as MarkMessage,
  AnswerLateMessage as LateMessage,
  ToldVal,
  ReplyVal,
};
export {
  BELIEFS_MAX,
  REPLIES_MAX,
  REPLY_MAX,
  QUESTION_MAX,
  TOLD_MAX,
  WHY_MAX,
  parseBelief,
  seenBy,
};
