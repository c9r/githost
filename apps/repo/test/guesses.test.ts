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
  const anywhere = (): boolean => true;

  it("is carried to the same words, whatever their case or place, and to no others", () => {
    const before = [
      { assuming: ["Nobody calls v1."], marks: [] },
      {
        assuming: ["Nobody calls v1.", "A year is enough."],
        marks: [mark(1, 4), mark(2, 5)],
      },
    ];
    expect(
      Guesses.carriedMarks(
        ["a YEAR is enough.", "Nobody calls v1.", "A year is plenty."],
        before,
      ),
      // The year from the status before last; v1 as the last one that said it stood, which had none.
    ).toEqual([{ ...mark(2, 5), n: 1 }]);
    expect(Guesses.carriedMarks(["A year is enough."], [])).toEqual([]);
  });

  it("goes on each guess with its words, and replaces only its own answer's", () => {
    const repeated = { ...mark(1, 9, 2), n: 3 };
    const status = {
      assuming: ["One", "Two", "One"],
      marks: [mark(1, 4), mark(2, 3), repeated],
    };
    const marks = Guesses.withMark(status, "one", mark(1, 5), anywhere);
    expect(marks).toEqual([
      repeated,
      mark(1, 5),
      { ...mark(1, 5), n: 3 },
      mark(2, 3),
    ]);
    // A reader is given the newest of each guess.
    expect(Guesses.newestMarks(marks)).toEqual([
      mark(1, 5),
      mark(2, 3),
      repeated,
    ]);
  });

  it("keeps another place's answer to the same guess, and one's going leaves the other", () => {
    interface Placed extends Guesses.Mark {
      readonly from: string;
    }
    const here: Placed = { ...mark(1, 5), from: "here" };
    const there: Placed = { ...mark(1, 7), from: "there" };
    const both = Guesses.withMark<Placed>(
      { assuming: ["One"], marks: [here] },
      "One",
      there,
      (a, b) => a.from === b.from,
    );
    expect(both).toEqual([there, here]);
    expect(
      Guesses.withoutMark(both, { status: 1, n: 1 }, (m) => m.from === "there"),
    ).toEqual([here]);
  });

  it("follows the marks it left once the words it answered are gone", () => {
    const status = { assuming: ["One"], marks: [mark(1, 5)] };
    expect(Guesses.withMark(status, undefined, mark(1, 8), anywhere)).toEqual([
      mark(1, 8),
    ]);
    expect(
      Guesses.withMark(
        { ...status, marks: [] },
        undefined,
        mark(1, 8),
        anywhere,
      ),
    ).toEqual([]);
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
