// Validators for conditional requests (docs/api/v3.md, "Conditional requests"): pure functions, CPU
// only, so the v3 router and a Durable Object (CI's reads, ci/store.ts) compute the same tags.

/** A weak ETag: base64url of the SHA-256 of `data`, 22 characters. */
export async function weakTag(
  data: ArrayBuffer | Uint8Array | string,
): Promise<string> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let bin = "";
  for (const b of h.subarray(0, 17)) bin += String.fromCharCode(b);
  return `W/"${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 22)}"`;
}

/** Whether an `If-None-Match` value names `tag` (weak comparison; `*` matches anything). */
export function ifNoneMatchHas(h: string | null, tag: string): boolean {
  // An empty header names no tag: its one empty entry matches neither `*` nor a tag.
  if (h === null) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  return h.split(",").some((t) => t.trim() === "*" || bare(t) === bare(tag));
}

/** conditional()'s validator from its parts: the caller's login, the path with its query, the version. */
export function conditionalTag(
  login: string,
  pathAndQuery: string,
  version: string | number,
): Promise<string> {
  return weakTag(`${login}\n${pathAndQuery}\n${version}`);
}
