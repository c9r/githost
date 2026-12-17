// What a reader's Container may ask of its egress (design/engine-reads.md §8): reads of packs and
// their indexes, and the parts of the flights it builds (program clone-via-r2.md), nothing else,
// whatever its token says. Its token still names the repository and
// its grants the other prefixes (egress.ts), as for any engine's call. Pure, for the tests.

/** Whether a reader's Container may make this request through its egress. */
export function readerMay(method: string, pathname: string): boolean {
  return (
    (method === "GET" &&
      pathname.startsWith("/internal/packs/") &&
      !pathname.includes("/uploads")) ||
    // The parts of the flights it builds (crates/engine flight.rs): written nowhere a repository
    // lists, and only under the token's own repository (egress.ts flightEgress); a part past one
    // request's body is a multipart upload, started and completed by POST.
    ((method === "PUT" || method === "DELETE" || method === "POST") &&
      pathname.startsWith("/internal/flights/"))
  );
}
