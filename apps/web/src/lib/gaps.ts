// The gaps: what a ported page reads that no target client answers yet, so the page renders it as
// absent. Each entry says what's missing, what the page shows meanwhile, and whose read closes it.
// Beside PENDING_PAGES (pending-pages.ts), this list may only shrink, and both are empty before
// the switch (platform-lead, 2026-12-14). test/gaps.test.ts holds it to the source: every gap
// named here is used through gap(), every gap() names one here, and none is added past the
// ceiling the test keeps.
//
// A page whose gaps are all closed goes to design-head for review.

export const GAPS = {
  // The parity record (tests/parity/): main's checks not yet all located in the system. Each is
  // listed while its area is incomplete, and apps/web/test/gaps.test.ts holds it to the record.
  // Every area's record is complete.
} as const satisfies Record<
  string,
  { missing: string; meanwhile: string; closes: string }
>;

export type GapId = keyof typeof GAPS;

/** What a page shows for gap `id` until it closes: `absent`, named so the test can find each use. */
export function gap<T>(_id: GapId, absent: T): T {
  return absent;
}
