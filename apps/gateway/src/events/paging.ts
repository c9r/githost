// Cursor paging for the delivery log and the inbox (GitHub pages deliveries by `cursor`).

/** `per_page` (≤ 100, default `def`). */
export function perPage(url: URL, def = 30): number {
  const n = Number(url.searchParams.get("per_page") ?? def);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 100) : def;
}

/** A `Link: rel="next"` header with `key=value` set. */
export function linkNext(
  url: URL,
  key: string,
  value: string,
): Record<string, string> {
  const next = new URL(url);
  next.searchParams.set(key, value);
  return { link: `<${next.href}>; rel="next"` };
}
