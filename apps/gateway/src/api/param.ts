// A route's path and query parameters, read where the route needs them. A leaf module (no imports), so
// any route table can use it without joining the import cycle through api/v3.

/** A path parameter its route's pattern names: matchRoute sets every one it matched, so a missing one is a routing bug. */
export function param(
  c: { params: Record<string, string | undefined> },
  name: string,
): string {
  const v = c.params[name];
  if (v === undefined) throw new Error(`route has no :${name} parameter`);
  return v;
}

/** A query parameter; absent and empty mean the same, so both are undefined. */
export function queryParam(q: URLSearchParams, k: string): string | undefined {
  const v = q.get(k);
  return v === null || v === "" ? undefined : v;
}
