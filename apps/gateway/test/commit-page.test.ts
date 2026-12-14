// A page of a push's commits for their references (src/pulls/consumer.ts commitPage).
import { describe, expect, it } from "vitest";
import {
  COMMIT_PAGE_CHARS,
  commitPage,
  MAX_MESSAGE_CHARS,
  MAX_PUSH_COMMITS,
} from "../src/pulls/consumer";

const c = (i: number, chars = 10) => ({
  oid: `c${i}`,
  message: "x".repeat(chars),
});

describe("commitPage", () => {
  it("a short log is one page, and the last", () => {
    const log = Array.from({ length: 5 }, (_, i) => c(i));
    expect(commitPage(log)).toEqual({ page: log, more: false });
  });

  it("a full log goes on to the next page", () => {
    const log = Array.from({ length: MAX_PUSH_COMMITS }, (_, i) => c(i));
    expect(commitPage(log)).toEqual({ page: log, more: true });
  });

  it("long messages end the page early, but it always takes one", () => {
    const big = Array.from({ length: 10 }, (_, i) =>
      c(i, MAX_MESSAGE_CHARS * 2),
    );
    const { page, more } = commitPage(big);
    expect(page.length).toBe(COMMIT_PAGE_CHARS / MAX_MESSAGE_CHARS);
    expect(more).toBe(true);
    expect(commitPage([c(0, COMMIT_PAGE_CHARS * 2)]).page.length).toBe(1);
  });
});
