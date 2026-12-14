// Due dates (src/repo/record.ts dueOf, pastDue): a date is an ISO calendar date, and an open issue
// past it is past due by the host's clock.
import { describe, expect, it } from "vitest";
import { dueOf, pastDue } from "../src/repo/record";

describe("dueOf", () => {
  it("reads an ISO calendar date, a list as its first item", () => {
    expect([dueOf("2026-12-20"), dueOf(["2026-01-02", "x"])]).toEqual([
      "2026-12-20",
      "2026-01-02",
    ]);
  });
  it("reads anything else as no date", () => {
    for (const v of ["someday", "2026-02-30", "2026-1-2", "", 20261220, null])
      expect(dueOf(v), String(v)).toBe(null);
  });
});

describe("pastDue", () => {
  it("is open with a date before today", () => {
    expect([
      pastDue("2000-01-01", true),
      pastDue("2000-01-01", false),
      pastDue("2999-01-01", true),
      pastDue(null, true),
    ]).toEqual([true, false, false, false]);
  });
});
