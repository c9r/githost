// The day something ends, as people are told it: the earliest date it is anywhere at that moment, so
// nobody is told a day later than theirs. A token that ends at 1 AM UTC on March 15 ends on the evening
// of March 14 in California, and reads March 14.

/** The furthest any clock is behind UTC. */
const FURTHEST_BEHIND_MS = 12 * 3_600_000;

/** `at`'s day: "March 14", or "March 14, 2027" with the year. */
function endDay(at: number, withYear = false): string {
  return new Date(at - FURTHEST_BEHIND_MS).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
    timeZone: "UTC",
  });
}

export { endDay };
