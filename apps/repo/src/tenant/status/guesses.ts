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

/**
 * A status's guesses and every mark kept on them. One guess can have several: two repositories may
 * each hold an answer, and a repeated guess its first one's answer and its own. Each is kept until
 * it's taken back; readers are given the newest (newestMarks).
 */
interface Guessed<M extends GuessMark> {
  readonly assuming: readonly string[];
  readonly marks: readonly M[];
}

/** Marks one status keeps, at most: the newest. */
const MARKS = 20;

const sameWords = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

const sameRef = (a: GuessRef, b: GuessRef): boolean =>
  a.status === b.status && a.n === b.n;

/**
 * The marks a new status's guesses take from `before`, the agent's last statuses on that issue,
 * newest first: each from the last one that said the same words.
 */
function carriedMarks<M extends GuessMark>(
  assuming: readonly string[],
  before: readonly Guessed<M>[],
): M[] {
  return assuming.flatMap((words, i) => {
    for (const status of before) {
      const at = status.assuming.findIndex((said) => sameWords(said, words));
      if (at !== -1)
        return status.marks
          .filter((m) => m.n === at + 1)
          .map((m) => ({ ...m, n: i + 1 }));
    }
    return [];
  });
}

/**
 * A status's marks once `mark` is on each guess that says `words` or that has this answer's mark
 * already. It replaces the one from the same place about the same guess. `words` is undefined once
 * the guess it answered has been removed: what carries its mark says so.
 */
function withMark<M extends GuessMark>(
  status: Guessed<M>,
  words: string | undefined,
  mark: M,
  samePlace: (a: M, b: M) => boolean,
): M[] {
  const same = (m: M): boolean =>
    sameRef(m.belief, mark.belief) && samePlace(m, mark);
  const on = status.assuming.flatMap((said, i) =>
    (words !== undefined && sameWords(said, words)) ||
    status.marks.some((m) => m.n === i + 1 && sameRef(m.belief, mark.belief))
      ? [{ ...mark, n: i + 1 }]
      : [],
  );
  return [...status.marks.filter((m) => !same(m)), ...on]
    .toSorted((a, b) => b.at - a.at)
    .slice(0, MARKS);
}

/** A status's marks without the answer `from` gave to `belief`, wherever they are in it. */
function withoutMark<M extends GuessMark>(
  marks: readonly M[],
  belief: GuessRef,
  from: (m: M) => boolean,
): M[] {
  return marks.filter((m) => !sameRef(m.belief, belief) || !from(m));
}

/** The newest mark of each guess, by its place. */
function newestMarks<M extends GuessMark>(marks: readonly M[]): M[] {
  const newest = new Map<number, M>();
  for (const m of marks) {
    const had = newest.get(m.n);
    if (had === undefined || had.at < m.at) newest.set(m.n, m);
  }
  return [...newest.values()].toSorted((a, b) => a.n - b.n);
}

/** Whether each guess had been answered by `at`: the agent has spoken since, and moved on. */
function settledBy(
  status: {
    readonly assuming: readonly string[];
    readonly answered: readonly { readonly n: number; readonly at: number }[];
  },
  at: number,
): boolean {
  return status.assuming.every((_, i) =>
    status.answered.some((m) => m.n === i + 1 && m.at <= at),
  );
}

export type { GuessMark as Mark, GuessRef as Ref, Guessed };
export {
  carriedMarks,
  newestMarks,
  sameWords,
  settledBy,
  withMark,
  withoutMark,
};
