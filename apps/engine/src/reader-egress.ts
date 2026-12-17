// What a reader's Container may ask of its egress (design/engine-reads.md §8): reads of packs and
// their indexes, and nothing else, whatever its token says. Its token still names the repository and
// its grants the other prefixes (egress.ts), as for any engine's call. Pure, for the tests.

/** Whether a reader's Container may make this request through its egress. */
export function readerMay(method: string, pathname: string): boolean {
  return (
    method === "GET" &&
    pathname.startsWith("/internal/packs/") &&
    !pathname.includes("/uploads")
  );
}
