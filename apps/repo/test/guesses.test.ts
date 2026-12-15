// Which of a status's guesses carry the mark of an answer: by their words, on the statuses around it,
// and until the agent has spoken since.
import { describe, expect, it } from "vitest";
import * as Guesses from "../src/tenant/status/guesses.ts";

const mark = (n: number, at: number, status = 1): Guesses.Mark => ({
  n,
  belief: { status, n },
  at,
});

describe("guesses: the mark of an answer", () => {
  it("is carried to the same words, whatever their case or place, and to no others", () => {
    const before = {
      assuming: ["Nobody calls v1.", "A year is enough."],
      answered: [mark(2, 5)],
    };
    expect(
      Guesses.carriedMarks(
        ["a YEAR is enough.", "Nobody calls v1.", "A year is plenty."],
        before,
      ),
    ).toEqual([{ ...mark(2, 5), n: 1 }]);
    expect(Guesses.carriedMarks(["A year is enough."], undefined)).toEqual([]);
  });

  it("goes on each guess with its words, and replaces only an older one", () => {
    const status = {
      assuming: ["One", "Two", "One"],
      answered: [mark(2, 3), { ...mark(1, 9, 2), n: 3 }],
    };
    expect(Guesses.withMark(status, "one", mark(1, 5))).toEqual([
      mark(1, 5),
      mark(2, 3),
      { ...mark(1, 9, 2), n: 3 },
    ]);
    expect(Guesses.withMark(status, "Two", mark(2, 4))).toContainEqual(
      mark(2, 4),
    );
  });

  it("settles a status once every guess was answered by then", () => {
    const assuming = ["One", "Two"];
    const half = { assuming, answered: [mark(1, 5)] };
    const both = { assuming, answered: [mark(1, 5), mark(2, 7)] };
    expect(Guesses.settledBy(half, 99)).toBe(false);
    expect(Guesses.settledBy(both, 6)).toBe(false);
    expect(Guesses.settledBy(both, 7)).toBe(true);
  });
});
