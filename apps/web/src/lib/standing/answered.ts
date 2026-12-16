// Which of a status's guesses someone answered, as repo marks them: where the answer is and when, never
// its words (./answers.ts reads those).

/** A guess someone answered, as a status carries it. */
export interface Answered {
  /** Its place among the status's assumptions, from 1. */
  readonly n: number;
  /** The guess they answered: this one, or the same words in an earlier status. */
  readonly belief: { readonly status: number; readonly n: number };
  readonly at: number;
  /** The repository holding the answer; null where this reader isn't told. */
  readonly repoId: number | null;
  /** The decision file there, and who answered; null where this reader isn't told. */
  readonly path: string | null;
  readonly byId: number | null;
}

/** The answer to the `index`th assumption (from 0), the newest where there's more than one. */
export const answerTo = (
  answered: readonly Answered[],
  index: number,
): Answered | undefined =>
  answered
    .filter((a) => a.n === index + 1)
    .reduce<Answered | undefined>(
      (a, b) => (a === undefined || b.at > a.at ? b : a),
      undefined,
    );
