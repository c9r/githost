// Possible duplicates by title (issues-similar.ts): which titles are alike, and in what order.
import { describe, expect, it } from "vitest";
import { closest } from "../src/issues/issues-similar.ts";

const among = (...titles: string[]) =>
  titles.map((title, i) => ({ number: i + 1, title }));
const numbers = (title: string, items: ReturnType<typeof among>, limit = 5) =>
  closest(title, items, limit).map((i) => i.number);

describe("closest", () => {
  it("ranks by the rarer shared words, then the newest", () => {
    const items = among(
      "The page for billing",
      "The page for teams",
      "The login page flickers",
      "The page for keys",
    );
    expect(numbers("The login page is slow", items)).toEqual([3, 4, 2, 1]);
  });

  it("takes two shared words, or every word of the shorter title, and no less", () => {
    const items = among("Login", "Login fails on Safari", "Safari crashes");
    expect(numbers("Login fails", items)).toEqual([2, 1]);
    expect(numbers("Keyboard shortcuts", items)).toEqual([]);
  });

  it("reads case, accents and punctuation as the same words", () => {
    expect(numbers("RÉSUMÉ upload!", among("resume: Upload fails"))).toEqual([
      1,
    ]);
  });

  it("answers nothing for a title with no word of three letters, and at most the limit", () => {
    expect(numbers("a b -", among("a b"))).toEqual([]);
    expect(numbers("Login", among("Login", "Login", "Login"), 2)).toEqual([
      3, 2,
    ]);
  });
});
