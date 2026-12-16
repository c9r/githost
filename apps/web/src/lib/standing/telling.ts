// Telling an agent what you know about a guess of its, from wherever the guess is shown. The form posts
// to the guess's own page (@githost/lib/assumption), which keeps the sentence and comes back here with
// `told` in the address: which guess it was, so this page shows the sentence where it was written. The
// mark statuses carry is moments behind that commit, so until it's there the sentence is read from the
// file itself, never from the address.
//
// Bounds, in subrequests: readTold 1, and only just after someone sent one; underGuesses at most `most`,
// that one included.
import { frontOf, frontValue } from "@githost/lib/front-matter";
import { ApiError } from "../api.ts";
import {
  answerPath,
  assumptionPath,
  type BeliefRef,
} from "@githost/lib/assumption";
import type { Services } from "../services/request";
import type { Answered } from "./answered.ts";
import { readAnswers, type Answer, type Known } from "./answers.ts";
import type { NamedIssue } from "./standing.ts";
import { sameGuess } from "./told.ts";

export { backTo, sameGuess, shownFirst, toldIn } from "./told.ts";

/** Where a guess's form goes: whose guess, and where the answer is kept. */
export interface Telling {
  /** The agent hears it as a message: its name, as the button says it. */
  readonly ref: BeliefRef;
  /** The repository the answer is kept in, whose issue the status named; null where it named none, and the person chooses. */
  readonly repo: string | null;
}

/** The sentence just sent to `ref`, when `told` names it and its file is there; else null. */
export async function readTold(
  s: Services,
  told: BeliefRef | null,
  guess: {
    readonly ref: BeliefRef;
    readonly text: string;
    readonly repo: string;
    readonly issue: NamedIssue | null;
  },
): Promise<Answer | null> {
  if (told === null || !sameGuess(told, guess.ref)) return null;
  const path = answerPath(
    guess.ref,
    guess.text,
    guess.issue !== null && "path" in guess.issue
      ? guess.issue.path
      : undefined,
  );
  const file = await (
    await s.code()
  )
    .blob(guess.repo, { path })
    .catch((e: unknown) => {
      if (e instanceof ApiError && e.status < 500) return null;
      throw e;
    });
  const words =
    typeof file?.content === "string"
      ? frontValue(frontOf(file.content)?.lines ?? [], "decided")
      : undefined;
  return typeof words !== "string"
    ? null
    : {
        at: Date.now(),
        by: null,
        byViewer: true,
        href: assumptionPath(guess.repo, guess.ref),
        words,
      };
}

/** A guess a page lists. */
export interface Guess {
  readonly ref: BeliefRef;
  readonly text: string;
  readonly issue: NamedIssue | null;
  readonly answered: Answered | null;
}

/** What's under a guess: its answer, or the form that sends one; neither where there's nowhere to keep one. */
export interface Under {
  readonly answer: Answer | null;
  /** The viewer answered it from this page just now. */
  readonly sent: boolean;
  readonly telling: Telling | null;
}

/**
 * What's under each of `guesses`. `keptIn` names the repository an answer about an issue is kept in,
 * undefined where the viewer can't put one there. Where the status names no issue, they choose.
 * At most `most` calls (1 at least when a sentence was just sent): that sentence, then the words of the newest answers, one for each
 * repository asked; past them an answer says who gave it and when.
 */
export async function underGuesses(
  s: Services,
  told: BeliefRef | null,
  guesses: readonly Guess[],
  keptIn: (issue: NamedIssue) => string | undefined,
  known: Known,
  most: number,
): Promise<(g: Guess) => Under> {
  const placeOf = (g: Guess): string | undefined =>
    g.issue === null ? undefined : keptIn(g.issue);
  // Its mark follows the answer by a moment, so just after one is sent it's read from its file.
  const just =
    told === null
      ? undefined
      : guesses.find((g) => g.answered === null && sameGuess(g.ref, told));
  const repo = just === undefined ? undefined : placeOf(just);
  const sends = just !== undefined && repo !== undefined;
  const [said, answerBy] = await Promise.all([
    sends ? readTold(s, told, { ...just, repo }) : null,
    readAnswers(
      s,
      guesses.flatMap((g) =>
        g.answered === null ? [] : [{ agent: g.ref.agent, mark: g.answered }],
      ),
      known,
      sends ? Math.max(0, most - 1) : most,
    ),
  ]);
  return (g) => {
    const isTold = told !== null && sameGuess(g.ref, told);
    const at = placeOf(g);
    const answer =
      g.answered !== null
        ? answerBy({ agent: g.ref.agent, mark: g.answered })
        : isTold
          ? said
          : null;
    return {
      answer,
      sent: isTold && answer?.byViewer === true,
      telling:
        answer !== null || (g.issue !== null && at === undefined)
          ? null
          : { ref: g.ref, repo: at ?? null },
    };
  };
}
