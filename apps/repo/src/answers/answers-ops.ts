// What happens after an answer (answers.ts). The record pass calls `answered` in its own transaction
// when a decision file's answer changes; an agent or person calls `tell`, once for each piece of work
// it may reach, and `reply`. Each is one transaction over local SQL with no call out: who they're
// about, and whether that account can hear it, the route settles first (answers-http.ts).
//
// githost doesn't work out what rests on an answer. Whoever went ahead on the old understanding is
// asked to look, and what's kept is only what was really done: told, or not there to be told; replied,
// or not yet.
import type { SqlStorage } from "@cloudflare/workers-types";
import { decisionSlug } from "@githost/lib/record-page";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as NotifyState from "../notify/notify-state.ts";
import type * as Repo from "../repo/repo.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RecordPeople from "../record/record-people.ts";
import * as RecordSql from "../record/record-sql.ts";
import * as Answers from "./answers.ts";
import * as AnswersSql from "./answers-sql.ts";

/** Open pull requests a refusal names, at most. */
const OPEN_NAMED = 10;

type Front = Readonly<Record<string, string | readonly string[]>>;

function refuse(
  status: 403 | 404 | 409 | 422,
  type: string,
  message: string,
): never {
  throw new HttpError({ status, type, message });
}

/** A front value as one string (a list's first item), trimmed; undefined when absent or empty. */
function oneValue(front: Front, key: string): string | undefined {
  const v = front[key];
  const s = (typeof v === "string" ? v : v?.[0])?.trim();
  return s === undefined || s === "" ? undefined : s;
}

/** The answer a decision file gives, as the engine reads it (issues.rs answer_value); undefined while open. */
function givenIn(front: Front | undefined): Answers.Given | undefined {
  if (front === undefined) return undefined;
  const choice = oneValue(front, "decided");
  if (choice === undefined) return undefined;
  return { choice, words: oneValue(front, "because") ?? null };
}

/**
 * The agent whose belief a decision file answers (`assumed_by:`), lower-case: the file is the
 * person's, and that agent hears it as whoever asked a question does. Null for a question.
 */
function assumerIn(front: Front | undefined): string | null {
  if (front === undefined) return null;
  const name = oneValue(front, "assumed_by")?.replace(/^@/, "").toLowerCase();
  return name ?? null;
}

/** Which belief: `status: 41.2` is the second thing status 41 took for granted. Null for a question. */
function beliefIn(front: Front | undefined): string | null {
  const agent = assumerIn(front);
  const status = front === undefined ? undefined : oneValue(front, "status");
  return agent === null || status === undefined ? null : agent + "#" + status;
}

const sameGiven = (
  a: Answers.Given | undefined,
  b: Answers.Given | undefined,
): boolean => a?.choice === b?.choice && a?.words === b?.words;

/** Whether two versions of a decision file say the same answer, to the same thing. */
const sameAnswer = (a: Front | undefined, b: Front | undefined): boolean =>
  sameGiven(givenIn(a), givenIn(b)) && beliefIn(a) === beliefIn(b);

/**
 * Who gave the answer a commit made: whoever pushed it here first, as githost saw. Null when that
 * isn't known, for the commit's author is only what whoever made it wrote.
 */
const giverOf = (
  sql: SqlStorage,
  decidedSha: string | null | undefined,
): Repo.AccountId | null =>
  decidedSha === null || decidedSha === undefined
    ? null
    : (ProvenanceSql.selectCommitPushes(sql, [decidedSha]).get(decidedSha)
        ?.agentId ?? null);

/** What the Inbox's slot carries of an answer (slots-ops.ts changeFor `answer`, `told:<id>`). */
const answerFacet = (
  given: Answers.Given | undefined,
  byId: Repo.AccountId | null,
  belief: boolean,
): string =>
  given === undefined ? "" : JSON.stringify({ ...given, byId, belief });

/**
 * The agents' statuses say which of their guesses were answered (answers-actor.ts marks them): queue
 * that for each belief an answer came to, or left. In the change's transaction.
 */
function markLater(
  sql: SqlStorage,
  ...beliefs: readonly (string | null)[]
): void {
  for (const belief of new Set(beliefs))
    if (belief !== null)
      QueueSql.enqueue(
        sql,
        {
          type: "answers/mark",
          belief,
          tries: 0,
        } satisfies Answers.MarkMessage,
        { priority: Queue.PRIORITY_BACKGROUND },
      );
}

/**
 * A decision file is gone, deleted or moved: what it answered is taken back. One that moved answers
 * from its new path, as a file that's new there. In the pass's transaction.
 */
function forgotten(sql: SqlStorage, ref: Answers.Ref, now: number): void {
  const answer = AnswersSql.select(sql, ref);
  if (answer === undefined || answer.choice === null) return;
  AnswersSql.put(sql, { ...answer, choice: null, words: null, at: now });
  markLater(sql, answer.belief);
}

/** A decision's answer changed, as the record pass found it. */
interface Answered extends Answers.Ref {
  /** Undefined: it was taken back, and the question is open again. */
  readonly given: Answers.Given | undefined;
  readonly byId: Repo.AccountId | null;
  /** Whoever asked the question, or went ahead on the belief it corrects. */
  readonly askerId: Repo.AccountId | null;
  /** They're revoked or retired, so nobody was told. */
  readonly askerGone: boolean;
  /** The belief it answers; null for a question (beliefIn). */
  readonly belief: string | null;
  /** The accounts the pass's event tells, the asker aside. */
  readonly toldIds: ReadonlySet<Repo.AccountId>;
}

/**
 * Keep a changed answer and whom the pass tells of it: the asker, and everyone who had been told the
 * one it replaces, about the same work. Why the old one reached them isn't said again: it was about the
 * old one. Whoever passed that on can say why this one does (AnswersSql.insertTold). In the pass's
 * transaction.
 */
function answered(sql: SqlStorage, a: Answered, now: number): void {
  const before = AnswersSql.select(sql, a);
  const was =
    before === undefined
      ? []
      : AnswersSql.selectTold(sql, before, Answers.TOLD_MAX);
  const answer = AnswersSql.put(sql, {
    path: a.path,
    choice: a.given?.choice ?? null,
    words: a.given?.words ?? null,
    byId: a.byId,
    at: now,
    belief: a.belief,
  });
  markLater(sql, before?.belief ?? null, a.belief);
  if (a.given === undefined) return;
  const tell = (
    accountId: Repo.AccountId,
    work: Pick<Answers.ToldVal, "number" | "repo">,
    reached = true,
  ) =>
    AnswersSql.insertTold(sql, answer, {
      accountId,
      number: work.number,
      repo: work.repo,
      why: null,
      byId: null,
      reached,
      readsHere: true,
      at: now,
    });
  if (a.askerId !== null)
    tell(a.askerId, { number: null, repo: null }, !a.askerGone);
  for (const t of was)
    if (t.accountId !== a.askerId && a.toldIds.has(t.accountId))
      tell(t.accountId, t);
}

/** Answers a rebuild finds changed, at most: more are logged, and wait for their file's next change. */
const LATE_MAX = 100;

/**
 * The record's index was rebuilt (`next`, about to replace it), which compares nothing: queue each
 * decision whose answer isn't the one last seen, and take back those of files that are gone. The
 * first build of a repository's index tells nobody of what was decided before it.
 */
function rebuilt(
  sql: SqlStorage,
  next: { readonly whole: boolean },
  now: number,
): void {
  const known = new Map(
    RecordSql.selectDecisionFronts(sql, "record_files").map((r) => [
      r.path,
      JSON.parse(r.front) as Front,
    ]),
  );
  const kept = new Map(AnswersSql.selectAll(sql).map((a) => [a.path, a]));
  const paths = new Set<string>();
  const late: string[] = [];
  for (const r of RecordSql.selectDecisionFronts(sql, "record_files_next")) {
    paths.add(r.path);
    const front = JSON.parse(r.front) as Front;
    const was = known.get(r.path);
    const answer = kept.get(r.path);
    const same =
      was !== undefined
        ? sameAnswer(front, was)
        : answer !== undefined
          ? keptSame(answer, front)
          : known.size === 0 || givenIn(front) === undefined;
    if (!same) late.push(r.path);
  }
  if (late.length > LATE_MAX)
    console.error(
      "answers: a rebuild found " +
        String(late.length) +
        " answers changed; " +
        String(LATE_MAX) +
        " are told",
    );
  for (const path of late.slice(0, LATE_MAX))
    QueueSql.enqueue(
      sql,
      { type: "answers/late", path } satisfies Answers.LateMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (next.whole)
    for (const path of kept.keys())
      if (!paths.has(path)) forgotten(sql, { path }, now);
}

/** Whether the answer kept is the one a file gives, to the same thing. */
const keptSame = (
  answer: Answers.Val | undefined,
  front: Front | undefined,
): boolean =>
  sameGiven(
    answer === undefined || answer.choice === null
      ? undefined
      : { choice: answer.choice, words: answer.words },
    givenIn(front),
  ) &&
  (givenIn(front) === undefined ||
    (answer?.belief ?? null) === beliefIn(front));

/**
 * answers/late: tell whoever a changed answer reaches, as the pass that reads a push does. Nothing
 * when it's kept already: a pass got there first, or this ran before. Directory ≤ 3.
 */
async function late(
  context: Repo.Context,
  path: string,
  now: number,
): Promise<void> {
  const { sql } = context;
  const changed = () => {
    const row = RecordSql.selectFileRow(sql, "record_files", path);
    if (row === undefined || row.kind !== "decision") return undefined;
    const front = JSON.parse(row.front) as Front;
    return keptSame(AnswersSql.select(sql, { path }), front)
      ? undefined
      : { row, front };
  };
  const found = changed();
  if (found === undefined) return;
  const assumer = assumerIn(found.front);
  const askerOf = (people: RecordPeople.People): Repo.AccountId | null =>
    assumer !== null
      ? people.account(assumer)
      : (whoIn(found.row.added_by)?.accountId ?? null);
  const people = await RecordPeople.people(
    context,
    [],
    assumer === null ? [] : [assumer],
    false,
    (p) => {
      const id = askerOf(p);
      return id === null ? [] : [id];
    },
  );
  context.storage.transactionSync(() => {
    const here = changed();
    // Another answer came while the directory was asked: the pass that read it tells them.
    if (here === undefined || !sameAnswer(here.front, found.front)) return;
    const given = givenIn(here.front);
    const belief = beliefIn(here.front);
    const byId = giverOf(sql, here.row.decided_sha);
    const before = AnswersSql.select(sql, { path });
    const askerId = askerOf(people);
    const askerGone = askerId !== null && people.ended.has(askerId);
    const to = new Set([
      ...(askerId === null || askerGone ? [] : [askerId]),
      ...toldOf(sql, { path }, LATE_TOLD),
    ]);
    if (byId !== null) to.delete(byId);
    answered(
      sql,
      { path, given, byId, askerId, askerGone, belief, toldIds: to },
      now,
    );
    if (to.size === 0) return;
    const own = NotifyState.payloadOf(
      NotifyState.facet(
        "answer",
        answerFacet(
          before === undefined || before.choice === null
            ? undefined
            : { choice: before.choice, words: before.words },
          before?.byId ?? null,
          belief !== null,
        ),
        answerFacet(given, byId, belief !== null),
      ),
    );
    RecordEvent.event(
      context,
      {
        type: "record.file_changed",
        actor: byId === null ? null : { accountId: byId, ownerId: null },
        subject: { kind: "file", id: path },
        payload: {
          path,
          number: null,
          title: here.row.title,
          tell: [...to].map((accountId) => ({
            accountId,
            reason: "answer",
            reach: "now",
          })),
          change: NotifyState.payloadOf(NotifyState.UNCHANGED),
          own: Object.fromEntries([...to].map((id) => [String(id), own])),
          look: false,
        },
      },
      now,
    );
  });
}

/** Of those told an earlier answer, how many a late one tells. */
const LATE_TOLD = 15;

/** Who had been told the answer a file gives now, for a change of it: at most `limit` accounts. */
function toldOf(
  sql: SqlStorage,
  ref: Answers.Ref,
  limit: number,
): Repo.AccountId[] {
  const answer = AnswersSql.select(sql, ref);
  if (answer === undefined || answer.choice === null) return [];
  const ids = AnswersSql.selectTold(sql, answer, Answers.TOLD_MAX)
    // Someone who can't read here was never sent this answer's words, and isn't sent the next one's.
    .filter((t) => t.reached && t.readsHere)
    .map((t) => t.accountId);
  return [...new Set(ids)].slice(0, limit);
}

/** A decision with an answer, as the file gives it now, and whoever asked. */
interface Decided {
  readonly row: RecordSql.FileRow;
  readonly answer: Answers.Val;
  readonly askerId: Repo.AccountId | null;
}

function whoIn(json: string | null): {
  readonly accountId: number | null;
  readonly name: string;
} | null {
  if (json === null) return null;
  const v: unknown = JSON.parse(json);
  if (typeof v !== "object" || v === null) return null;
  const id: unknown = Reflect.get(v, "accountId");
  const name: unknown = Reflect.get(v, "name");
  return {
    accountId: typeof id === "number" ? id : null,
    name: typeof name === "string" ? name : "",
  };
}

/**
 * The answer at `path`: 404 when it isn't a decision file, 409 while it's open. One decided before
 * this aspect kept answers, or whose index was rebuilt since, gets its first version here.
 */
function mustBeDecided(sql: SqlStorage, ref: Answers.Ref): Decided {
  const row = RecordSql.selectFileRow(sql, "record_files", ref.path);
  if (row === undefined || row.kind !== "decision")
    refuse(404, "not-found", "no decision file at " + ref.path);
  const front = JSON.parse(row.front) as Front;
  const given = givenIn(front);
  if (given === undefined)
    refuse(409, "conflict", ref.path + " has no answer yet");
  const kept = AnswersSql.select(sql, ref);
  const answer =
    kept !== undefined &&
    kept.choice === given.choice &&
    kept.words === given.words
      ? kept
      : AnswersSql.put(sql, {
          path: ref.path,
          choice: given.choice,
          words: given.words,
          byId: giverOf(sql, row.decided_sha),
          at: row.decided_at ?? row.changed_at ?? Date.now(),
          belief: beliefIn(front),
        });
  const asked = AnswersSql.selectTold(sql, answer, 1)[0];
  return {
    row,
    answer,
    askerId:
      asked !== undefined && asked.byId === null && asked.number === null
        ? asked.accountId
        : (whoIn(row.added_by)?.accountId ?? null),
  };
}

/** What followed a decision's answer, for its page; null while it's open or nothing was kept. */
function after(sql: SqlStorage, ref: Answers.Ref): Answers.After | null {
  const answer = AnswersSql.select(sql, ref);
  if (answer === undefined || answer.choice === null) return null;
  return {
    told: AnswersSql.selectTold(sql, answer, Answers.TOLD_MAX),
    replies: AnswersSql.selectReplies(sql, answer, Answers.REPLIES_MAX),
  };
}

const mayWrite = (acting: Issues.Acting): boolean =>
  acting.role === "write" ||
  acting.role === "maintain" ||
  acting.role === "admin";

/** Whether `acting` takes part in this answer: can write here, asked the question, or was told. */
function mayTakePart(
  sql: SqlStorage,
  acting: Issues.Acting,
  d: Decided,
): boolean {
  const id = acting.actor.accountId;
  return (
    mayWrite(acting) ||
    id === d.askerId ||
    AnswersSql.selectTold(sql, d.answer, Answers.TOLD_MAX).some(
      (t) => t.accountId === id,
    )
  );
}

/** Whose work `tell` is about: the pull request or issue's author, or the account it names. */
function targetOf(sql: SqlStorage, tell: Answers.Tell): Repo.AccountId {
  if (tell.repo !== null && (tell.number === null || tell.accountId === null))
    refuse(
      422,
      "validation",
      "work in another repository is named by its number and its author",
    );
  if (tell.number !== null && tell.repo === null) {
    const row = IssuesSql.selectRow(sql, tell.number);
    if (row === undefined)
      refuse(404, "not-found", "no pull request or issue #" + tell.number);
    return row.authorId;
  }
  if (tell.accountId === null)
    refuse(422, "validation", "name a pull request, an issue or an agent");
  return tell.accountId;
}

/** Names a comment says: whoever gave the answer, and the repository, as they're called now. */
interface Naming {
  readonly by: string | undefined;
  readonly repository: string;
  readonly origin: string;
}

/**
 * The comment left on the work, as whoever passed it on: the answer in its giver's words, quoted and
 * named, and then, apart from them, why it may reach here.
 */
function commentText(d: Decided, why: string, names: Naming): string {
  const by = names.by ?? "Someone";
  const page =
    names.origin +
    "/" +
    names.repository +
    "/decisions/" +
    decisionSlug(d.row.path).split("/").map(encodeURIComponent).join("/");
  const title = d.row.title.replace(/([\\[\]])/g, "\\$1");
  return [
    ...(d.answer.belief === null
      ? [
          by +
            " answered [" +
            title +
            "](" +
            page +
            "): **" +
            d.answer.choice +
            "**",
        ]
      : [
          "On [something an agent was assuming](" +
            page +
            "), “" +
            title +
            "”, " +
            by +
            " says:",
          "> " + d.answer.choice,
        ]),
    ...(d.answer.words === null ? [] : ["> " + d.answer.words]),
    "This may reach here: " + why,
  ].join("\n\n");
}

/**
 * Tell one account of an answer, about one piece of work. On a pull request or an issue it's also a
 * comment there, so anyone who opens the work sees it. `gone`: the account is revoked or retired; the
 * work is recorded as affected, with nobody told.
 */
function tell(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  input: Answers.Tell,
  target: {
    readonly gone: boolean;
    /** They read this repository; false only for work in another one (postTell). */
    readonly readsHere: boolean;
    readonly names: Naming;
  },
  now: number,
): Answers.Told {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const d = mustBeDecided(sql, input);
    if (!mayTakePart(sql, acting, d))
      refuse(
        403,
        "forbidden",
        "telling others of an answer needs write access, or to have been told of it",
      );
    const accountId = targetOf(sql, input);
    // Your own pull request or issue gets the comment, so whoever opens it sees the answer there; you
    // have the answer already, so nothing is sent. Naming only yourself names no work.
    const own = accountId === acting.actor.accountId;
    if (own && input.number === null)
      refuse(
        422,
        "validation",
        "that's you: name your own pull request or issue by its number, or say what you're doing about it in your reply",
      );
    // An agent told by name hears it, but whoever opens its pull request wouldn't: nothing there would
    // say so, and it would still read as ready. So an open one is named, or said not to be the work.
    if (input.number === null && !input.elsewhere) {
      const open = AnswersSql.selectOpenPulls(sql, accountId, OPEN_NAMED);
      if (open.length > 0)
        refuse(
          409,
          "conflict",
          "they have open pull requests here: " +
            open.map((p) => "#" + String(p.number) + " " + p.title).join("; ") +
            ". Name the one this may reach by its number, so whoever reads it sees the answer there " +
            "too. If it reaches none of them, send this again with elsewhere: true",
        );
    }
    if (AnswersSql.countTold(sql, d.answer) >= Answers.TOLD_MAX)
      refuse(
        409,
        "conflict",
        "this answer has been passed on " +
          String(Answers.TOLD_MAX) +
          " times, the most it can be",
      );
    // Whoever asked has it already, and their own row says so: that one is never rewritten.
    const asked = accountId === d.askerId && input.number === null;
    const told = asked
      ? undefined
      : AnswersSql.insertTold(sql, d.answer, {
          accountId,
          number: input.number,
          repo: input.repo,
          why: input.why,
          byId: acting.actor.accountId,
          reached: !target.gone,
          readsHere: target.readsHere,
          at: now,
        });
    const answer = {
      accountId,
      number: input.number,
      open: context.entity.visibility === "public",
      readsHere: target.readsHere,
    };
    if (told === undefined) return { how: "already", ...answer };
    if (input.number !== null && input.repo === null)
      IssuesOps.commentOn(
        access,
        acting,
        {
          number: input.number,
          body: commentText(d, input.why, target.names),
          mentions: [],
          // They hear the answer itself, below: not a second time as a comment.
          heard: accountId,
        },
        now,
      );
    if (target.gone) return { how: "gone", ...answer };
    // Someone who can't read here hears nothing from here: the answer's words, its title and this
    // repository's name stay where they were given. The comment the caller leaves on their work, in a
    // repository they read, tells them, in the caller's words; the row above lists them on the page
    // for whoever reads that repository too (Answers.seenBy).
    if (own || !target.readsHere) return { how: "told", ...answer };
    RecordEvent.event(
      context,
      {
        type: "answers.told",
        actor: acting.actor,
        subject: { kind: "file", id: input.path },
        payload: {
          path: input.path,
          title: d.row.title,
          number: null,
          // Waking an agent costs its owner: as with a comment, only whoever may write here can.
          tell: [
            {
              accountId,
              reason: "answer",
              reach: mayWrite(acting) ? "now" : "send",
            },
          ],
          own: {
            [String(accountId)]: NotifyState.payloadOf(
              NotifyState.facet(
                "told:" + String(told.toldId),
                "",
                JSON.stringify({
                  choice: d.answer.choice,
                  words: d.answer.words,
                  byId: d.answer.byId,
                  belief: d.answer.belief !== null,
                  number: input.number,
                  repo: input.repo,
                  why: input.why,
                }),
              ),
            ),
          },
        },
      },
      now,
    );
    return { how: "told", ...answer };
  });
}

/** Say something back about an answer, in your own words. */
function reply(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  input: Answers.Reply,
  now: number,
): Answers.ReplyVal {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const d = mustBeDecided(sql, input);
    if (!mayTakePart(sql, acting, d))
      refuse(
        403,
        "forbidden",
        "replying to an answer needs write access, or to have been told of it",
      );
    if (AnswersSql.countReplies(sql, d.answer) >= Answers.REPLIES_MAX)
      refuse(409, "conflict", "this answer has all the replies it can hold");
    const replied = AnswersSql.insertReply(sql, d.answer, {
      accountId: acting.actor.accountId,
      text: input.text,
      question: input.question,
      at: now,
    });
    // It's said to whoever gave the answer, so it reaches them: one thread for the decision, where
    // the replies to it gather. When the replier was told of work in another repository, the page
    // shows that reply only to someone who can read there (Answers.seenBy), which this can't check:
    // they hear that it came, without its words, and the page shows it if they may see it.
    const giver = d.answer.byId;
    const elsewhere = AnswersSql.selectTold(
      sql,
      d.answer,
      Answers.TOLD_MAX,
    ).some((t) => t.accountId === acting.actor.accountId && t.repo !== null);
    if (giver !== null && giver !== acting.actor.accountId)
      RecordEvent.event(
        context,
        {
          type: "answers.replied",
          actor: acting.actor,
          subject: { kind: "file", id: input.path },
          payload: {
            path: input.path,
            title: d.row.title,
            number: null,
            tell: [
              {
                accountId: giver,
                reason: "reply",
                reach: mayWrite(acting) ? "now" : "send",
              },
            ],
            own: {
              [String(giver)]: NotifyState.payloadOf(
                NotifyState.facet(
                  "replied:" + String(replied.replyId),
                  "",
                  JSON.stringify({
                    byId: acting.actor.accountId,
                    text: elsewhere ? null : replied.text,
                    question: elsewhere ? null : replied.question,
                  }),
                ),
              ),
            },
          },
        },
        now,
      );
    return replied;
  });
}

export type { Answered, Naming };
export {
  assumerIn,
  beliefIn,
  after,
  answerFacet,
  answered,
  forgotten,
  givenIn,
  giverOf,
  late,
  rebuilt,
  mustBeDecided,
  reply,
  sameAnswer,
  targetOf,
  tell,
  toldOf,
};
