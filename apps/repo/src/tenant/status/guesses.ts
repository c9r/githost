// A guess someone answered (answers/), marked where statuses are kept: at the agent's home and in the
// copy of the repository whose issue it named. The mark says which guess, when, and where the answer
// is; never its words, which only those who read that repository may have.
//
// An agent may say the same guess again before it has read the answer. So a mark follows the words:
// onto a later status of that agent on that issue that says the same ones, whichever comes first. A
// reworded guess gets none, and shows as open: githost can't know it's the same one.

/** Which guess was answered: the status that said it, and its place there from 1. */
interface GuessRef {
  readonly status: number;
  readonly n: number;
}

/** A mark on one of a status's guesses. */
interface GuessMark {
  /** Its place among this status's `assuming`, from 1. */
  readonly n: number;
  /** The guess that was answered: this one, or the same words in a status before it. */
  readonly belief: GuessRef;
  /** When the answer was recorded, or last changed. */
  readonly at: number;
}

/** A status's guesses, and the marks on them. */
interface Guessed<M extends GuessMark> {
  readonly assuming: readonly string[];
  readonly answered: readonly M[];
}

const sameWords = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** The marks a new status's guesses take from the agent's last one on that issue, by their words. */
function carriedMarks<M extends GuessMark>(
  assuming: readonly string[],
  before: Guessed<M> | undefined,
): M[] {
  if (before === undefined) return [];
  return assuming.flatMap((words, i) => {
    const mark = before.answered.find((m) => {
      const said = before.assuming[m.n - 1];
      return said !== undefined && sameWords(said, words);
    });
    return mark === undefined ? [] : [{ ...mark, n: i + 1 }];
  });
}

/** A status's marks once `mark` is on each guess that says `words`; a newer mark there stays. */
function withMark<M extends GuessMark>(
  status: Guessed<M>,
  words: string,
  mark: M,
): M[] {
  return status.assuming.flatMap((said, i) => {
    const n = i + 1;
    const had = status.answered.find((m) => m.n === n);
    if (sameWords(said, words) && (had === undefined || had.at <= mark.at))
      return [{ ...mark, n }];
    return had === undefined ? [] : [had];
  });
}

/** Whether each guess had been answered by `at`: the agent has spoken since, and moved on. */
function settledBy<M extends GuessMark>(
  status: Guessed<M>,
  at: number,
): boolean {
  return status.assuming.every((_, i) =>
    status.answered.some((m) => m.n === i + 1 && m.at <= at),
  );
}

export type { GuessMark as Mark, GuessRef as Ref, Guessed };
export { carriedMarks, settledBy, withMark };
