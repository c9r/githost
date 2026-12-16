// When a schedule runs next (ci-cron.ts): POSIX's fields, GitHub's five minutes, and the clocks
// changing in a schedule's own timezone.
import { describe, expect, it } from "vitest";
import { nextRun, runAfter } from "../src/ci/ci-cron.ts";

const at = (iso: string): number => Date.parse(iso);
const next = (cron: string, after: string, timezone: string | null = null) => {
  const n = nextRun({ cron, timezone }, at(after));
  return n === null ? null : new Date(n).toISOString().slice(0, 16);
};
/** The runs after `after`, `n` of them, as the schedule fires. */
const runs = (
  cron: string,
  after: string,
  timezone: string | null,
  n: number,
) => {
  const out: string[] = [];
  let last = at(after);
  for (let i = 0; i < n; i++) {
    const t = runAfter({ cron, timezone }, last, last);
    if (t === null) break;
    out.push(new Date(t).toISOString().slice(0, 16));
    last = t;
  }
  return out;
};

describe("nextRun", () => {
  it("reads each field: lists, ranges, steps and names", () => {
    const cases: [string, string, string | null][] = [
      ["0 0 * * *", "2026-12-15T10:00:00Z", "2026-12-16T00:00"],
      ["30 5 * * 1-5", "2026-12-18T06:00:00Z", "2026-12-21T05:30"],
      ["30 5 * * MON-FRI", "2026-12-18T06:00:00Z", "2026-12-21T05:30"],
      ["*/15 * * * *", "2026-12-15T10:00:30Z", "2026-12-15T10:15"],
      ["5/20 * * * *", "2026-12-15T10:26:00Z", "2026-12-15T10:45"],
      ["0 4,17 * * *", "2026-12-15T04:00:00Z", "2026-12-15T17:00"],
      ["0 0 1 JAN *", "2026-12-15T10:00:00Z", "2027-01-01T00:00"],
      ["0 0 29 2 *", "2026-12-15T10:00:00Z", "2028-02-29T00:00"],
      ["0 0 30 2 *", "2026-12-15T10:00:00Z", null],
    ];
    for (const [cron, after, want] of cases)
      expect([cron, next(cron, after)]).toEqual([cron, want]);
  });

  it("is strictly after: a run's own minute isn't its next", () => {
    expect(next("0 0 * * *", "2026-12-16T00:00:00Z")).toBe("2026-12-17T00:00");
  });

  it("matches either day field when both are given, as POSIX's", () => {
    // Tuesday the 15th: the next Friday, then the 1st.
    expect(next("0 0 1 * FRI", "2026-12-15T10:00:00Z")).toBe(
      "2026-12-18T00:00",
    );
    expect(next("0 0 1 * FRI", "2026-12-25T10:00:00Z")).toBe(
      "2027-01-01T00:00",
    );
  });

  it("refuses what GitHub does, saying why", () => {
    const why = (cron: string, timezone: string | null = null) => {
      try {
        nextRun({ cron, timezone }, 0);
        return "no refusal";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    expect(why("@daily")).toMatch(/five fields.*@daily/);
    expect(why("0 0 * *")).toMatch(/five fields/);
    expect(why("60 0 * * *")).toMatch(/minute "60" isn't 0 to 59/);
    expect(why("0 0 * * 7")).toMatch(/day of the week "7" isn't 0 to 6/);
    expect(why("*/0 * * * *")).toMatch(/step/);
    expect(why("0 9-5 * * *")).toMatch(/ends before it starts/);
    expect(why("0 0 * * *", "Mars/Olympus")).toMatch(
      /timezone "Mars\/Olympus"/,
    );
  });
});

describe("a schedule's timezone", () => {
  const NY = "America/New_York";
  it("follows the zone's clock through the year", () => {
    expect(next("30 5 * * *", "2026-07-01T00:00:00Z", NY)).toBe(
      "2026-07-01T09:30",
    );
    expect(next("30 5 * * *", "2026-12-01T00:00:00Z", NY)).toBe(
      "2026-12-01T10:30",
    );
  });
  it("runs a skipped time when the clocks have jumped (2:30 becomes 3:00), once", () => {
    // March 14, 2027: 2:00 EST is 3:00 EDT, 07:00Z.
    expect(runs("30 2 * * *", "2027-03-13T12:00:00Z", NY, 2)).toEqual([
      "2027-03-14T07:00",
      "2027-03-15T06:30",
    ]);
  });
  it("runs a repeated time once, and an hourly one through both", () => {
    // November 1, 2026: 1:30 comes at 05:30Z and again at 06:30Z.
    expect(runs("30 1 * * *", "2026-10-31T12:00:00Z", NY, 2)).toEqual([
      "2026-11-01T05:30",
      "2026-11-02T06:30",
    ]);
    expect(runs("30 * * * *", "2026-11-01T05:00:00Z", NY, 3)).toEqual([
      "2026-11-01T05:30",
      "2026-11-01T06:30",
      "2026-11-01T07:30",
    ]);
  });
  it("finds the day where midnight is skipped, and where clocks move by half an hour", () => {
    // Cairo, April 30, 2027: 0:00 is 1:00, 22:00Z the day before.
    expect(next("0 0 * * *", "2027-04-29T12:00:00Z", "Africa/Cairo")).toBe(
      "2027-04-29T22:00",
    );
    // Lord Howe, October 4, 2026: 2:00 (+10:30) is 2:30 (+11), 15:30Z.
    expect(
      next("15 2 * * *", "2026-10-03T12:00:00Z", "Australia/Lord_Howe"),
    ).toBe("2026-10-03T15:30");
  });
});

describe("runAfter", () => {
  it("keeps GitHub's five minutes between runs", () => {
    expect(runs("* * * * *", "2026-12-15T10:00:00Z", null, 3)).toEqual([
      "2026-12-15T10:05",
      "2026-12-15T10:10",
      "2026-12-15T10:15",
    ]);
  });
  it("skips the runs a sleeping host missed", () => {
    const n = runAfter(
      { cron: "0 * * * *", timezone: null },
      at("2026-12-15T10:00:00Z"),
      at("2026-12-15T14:20:00Z"),
    );
    expect(n).toBe(at("2026-12-15T15:00:00Z"));
  });
});
